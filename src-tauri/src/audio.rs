use anyhow::{anyhow, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use hound::{SampleFormat, WavSpec, WavWriter};
use std::io::Cursor;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const TARGET_SAMPLE_RATE: u32 = 16_000;
const MAX_RECORDING_SECONDS: usize = 600; // 10 minutes max buffer
const LIVE_SNAPSHOT_MAX_SECONDS: usize = 15;
const VAD_FRAME_MS: usize = 20;
const VAD_RMS_THRESHOLD: f32 = 0.004;
const VAD_MIN_SPEECH_FRAMES: usize = 4; // >= 80ms of speech
const VAD_PADDING_MS: usize = 220;

pub struct RecordingResult {
    pub wav_bytes: Vec<u8>,
    pub has_speech: bool,
}

struct RecordingSession {
    stop_tx: mpsc::Sender<Option<bool>>,
    done_rx: mpsc::Receiver<Result<RecordingResult>>,
    samples: Arc<Mutex<Vec<f32>>>,
    sample_rate: u32,
}

#[derive(Default)]
pub struct AudioRecorder {
    session: Mutex<Option<RecordingSession>>,
}

pub fn list_input_devices() -> Vec<String> {
    let host = cpal::default_host();
    let Ok(devices) = host.input_devices() else {
        return Vec::new();
    };
    devices
        .filter_map(|d| d.name().ok())
        .collect()
}

impl AudioRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_recording(&self) -> bool {
        self.session
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub fn start<F>(&self, device_name: Option<String>, on_level: F) -> Result<()>
    where
        F: Fn(f32) + Send + 'static,
    {
        let mut guard = self
            .session
            .lock()
            .map_err(|_| anyhow!("Audio recorder lock poisoned"))?;
        if guard.is_some() {
            return Err(anyhow!("Already recording"));
        }

        let (stop_tx, stop_rx) = mpsc::channel::<Option<bool>>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(Arc<Mutex<Vec<f32>>>, u32)>>();
        let (done_tx, done_rx) = mpsc::channel::<Result<RecordingResult>>();

        thread::spawn(move || {
            let res = run_capture_loop(device_name, stop_rx, ready_tx, Box::new(on_level));
            let _ = done_tx.send(res);
        });

        let (samples, sample_rate) = ready_rx
            .recv()
            .context("Audio capture thread terminated unexpectedly")??;

        *guard = Some(RecordingSession {
            stop_tx,
            done_rx,
            samples,
            sample_rate,
        });
        Ok(())
    }

    /// Returns a WAV snapshot of recent audio for live transcription preview while recording,
    /// along with the total captured sample count at snapshot time.
    /// Returns `None` if not enough new audio or no speech is present yet.
    pub fn snapshot_wav(&self, last_sample_count: usize) -> Option<(Vec<u8>, usize)> {
        let (samples_arc, sample_rate) = {
            let guard = self.session.lock().ok()?;
            let session = guard.as_ref()?;
            (Arc::clone(&session.samples), session.sample_rate)
        };

        let min_new_samples = (sample_rate as usize / 2).max(1); // at least 0.5s new audio
        let max_window_samples = (sample_rate as usize).saturating_mul(LIVE_SNAPSHOT_MAX_SECONDS);

        let (window, total_len) = {
            let buf = samples_arc.lock().ok()?;
            let total_len = buf.len();
            if total_len < min_new_samples || total_len < last_sample_count + min_new_samples {
                return None;
            }
            let start = total_len.saturating_sub(max_window_samples);
            (buf[start..].to_vec(), total_len)
        };

        let resampled = resample_linear(&window, sample_rate, TARGET_SAMPLE_RATE);
        let (trimmed, has_speech) = trim_silence_vad(&resampled, TARGET_SAMPLE_RATE);
        if !has_speech || trimmed.len() < (TARGET_SAMPLE_RATE as usize / 4) {
            return None;
        }

        let wav_bytes = encode_wav_i16(&trimmed, TARGET_SAMPLE_RATE).ok()?;
        Some((wav_bytes, total_len))
    }

    pub fn stop(&self, vad_enabled: bool) -> Result<RecordingResult> {
        let session = {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| anyhow!("Audio recorder lock poisoned"))?;
            guard
                .take()
                .ok_or_else(|| anyhow!("Not currently recording"))?
        };

        let _ = session.stop_tx.send(Some(vad_enabled));
        session
            .done_rx
            .recv()
            .context("Failed to receive recorded audio")?
    }

    pub fn cancel(&self) -> Result<()> {
        let session = {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| anyhow!("Audio recorder lock poisoned"))?;
            guard.take()
        };

        if let Some(session) = session {
            let _ = session.stop_tx.send(None);
            let _ = session.done_rx.recv();
        }
        Ok(())
    }
}

fn pick_input_device(host: &cpal::Host, preferred_name: Option<&str>) -> Option<cpal::Device> {
    if let Some(name) = preferred_name.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(mut devices) = host.input_devices() {
            if let Some(found) = devices.find(|d| d.name().ok().as_deref() == Some(name)) {
                return Some(found);
            }
        }
    }
    if let Some(default_dev) = host.default_input_device() {
        return Some(default_dev);
    }
    host.input_devices().ok().and_then(|mut devs| devs.next())
}

fn build_stream_for_config(
    device: &cpal::Device,
    supported_config: cpal::SupportedStreamConfig,
    channels: usize,
    max_samples: usize,
    samples: &Arc<Mutex<Vec<f32>>>,
    level_state: &Arc<Mutex<(Instant, Box<dyn Fn(f32) + Send>)>>,
    stream_error: &Arc<Mutex<Option<String>>>,
) -> std::result::Result<cpal::Stream, String> {
    let err_slot = Arc::clone(stream_error);
    let err_fn = move |err: cpal::StreamError| {
        eprintln!("Audio stream error: {err}");
        if let Ok(mut slot) = err_slot.lock() {
            if slot.is_none() {
                *slot = Some(err.to_string());
            }
        }
    };

    let sample_format = supported_config.sample_format();
    let config: cpal::StreamConfig = supported_config.into();
    let samples_clone = Arc::clone(samples);
    let ls = Arc::clone(level_state);

    let res = match sample_format {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &config,
            move |data: &[f32], _| {
                push_mono_and_emit(data, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::F64 => device.build_input_stream(
            &config,
            move |data: &[f64], _| {
                let converted: Vec<f32> = data.iter().map(|&s| s as f32).collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &config,
            move |data: &[i16], _| {
                let converted: Vec<f32> =
                    data.iter().map(|&s| s as f32 / i16::MAX as f32).collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U16 => device.build_input_stream(
            &config,
            move |data: &[u16], _| {
                let converted: Vec<f32> = data
                    .iter()
                    .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                    .collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::I32 => device.build_input_stream(
            &config,
            move |data: &[i32], _| {
                let converted: Vec<f32> =
                    data.iter().map(|&s| (s as f64 / i32::MAX as f64) as f32).collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U32 => device.build_input_stream(
            &config,
            move |data: &[u32], _| {
                let converted: Vec<f32> = data
                    .iter()
                    .map(|&s| ((s as f64 / u32::MAX as f64) * 2.0 - 1.0) as f32)
                    .collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::I8 => device.build_input_stream(
            &config,
            move |data: &[i8], _| {
                let converted: Vec<f32> =
                    data.iter().map(|&s| s as f32 / i8::MAX as f32).collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U8 => device.build_input_stream(
            &config,
            move |data: &[u8], _| {
                let converted: Vec<f32> = data
                    .iter()
                    .map(|&s| (s as f32 / u8::MAX as f32) * 2.0 - 1.0)
                    .collect();
                push_mono_and_emit(&converted, channels, max_samples, &samples_clone, &ls);
            },
            err_fn,
            None,
        ),
        fmt => return Err(format!("Unsupported sample format: {fmt:?}")),
    };

    res.map_err(|e| e.to_string())
}

fn select_fallback_configs(device: &cpal::Device) -> Vec<cpal::SupportedStreamConfig> {
    let Ok(ranges) = device.supported_input_configs() else {
        return Vec::new();
    };
    let mut candidates: Vec<(i32, cpal::SupportedStreamConfig)> = Vec::new();
    for range in ranges {
        let rate = if range.min_sample_rate().0 <= 16_000 && range.max_sample_rate().0 >= 16_000 {
            16_000
        } else if range.min_sample_rate().0 <= 48_000 && range.max_sample_rate().0 >= 48_000 {
            48_000
        } else if range.min_sample_rate().0 <= 44_100 && range.max_sample_rate().0 >= 44_100 {
            44_100
        } else {
            range.max_sample_rate().0
        };
        let fmt_score = match range.sample_format() {
            cpal::SampleFormat::F32 => 0,
            cpal::SampleFormat::I16 => 1,
            cpal::SampleFormat::I32 => 2,
            _ => 3,
        };
        let ch_score = if range.channels() <= 2 { 0 } else { 10 };
        let cfg = range.with_sample_rate(cpal::SampleRate(rate));
        candidates.push((fmt_score + ch_score, cfg));
    }
    candidates.sort_by_key(|(score, _)| *score);
    candidates.into_iter().map(|(_, cfg)| cfg).collect()
}

fn run_capture_loop(
    device_name: Option<String>,
    stop_rx: mpsc::Receiver<Option<bool>>,
    ready_tx: mpsc::Sender<Result<(Arc<Mutex<Vec<f32>>>, u32)>>,
    on_level: Box<dyn Fn(f32) + Send>,
) -> Result<RecordingResult> {
    let host = cpal::default_host();
    let device = match pick_input_device(&host, device_name.as_deref()) {
        Some(d) => d,
        None => {
            let err = anyhow!("マイクデバイスが見つかりません");
            let _ = ready_tx.send(Err(anyhow!("{err}")));
            return Err(err);
        }
    };

    let mut configs_to_try: Vec<cpal::SupportedStreamConfig> = Vec::new();
    if let Ok(default_cfg) = device.default_input_config() {
        configs_to_try.push(default_cfg);
    }
    configs_to_try.extend(select_fallback_configs(&device));

    if configs_to_try.is_empty() {
        let err = anyhow!("マイクの入力設定を取得できませんでした");
        let _ = ready_tx.send(Err(anyhow!("{err}")));
        return Err(err);
    }

    let level_state = Arc::new(Mutex::new((Instant::now(), on_level)));
    let stream_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let mut active_stream: Option<(cpal::Stream, Arc<Mutex<Vec<f32>>>, u32)> = None;
    let mut last_err = String::new();

    for cfg in configs_to_try {
        let sample_rate = cfg.sample_rate().0;
        let channels = cfg.channels() as usize;
        let max_samples = (sample_rate as usize).saturating_mul(MAX_RECORDING_SECONDS);
        let samples: Arc<Mutex<Vec<f32>>> =
            Arc::new(Mutex::new(Vec::with_capacity(sample_rate as usize * 10)));

        match build_stream_for_config(
            &device,
            cfg,
            channels,
            max_samples,
            &samples,
            &level_state,
            &stream_error,
        ) {
            Ok(stream) => {
                if let Err(e) = stream.play() {
                    last_err = format!("録音の開始に失敗しました: {e}");
                    continue;
                }
                active_stream = Some((stream, samples, sample_rate));
                break;
            }
            Err(e) => {
                last_err = format!("マイクストリームの作成に失敗しました: {e}");
            }
        }
    }

    let Some((stream, samples, sample_rate)) = active_stream else {
        let msg = if last_err.is_empty() {
            "マイクストリームの作成に失敗しました".to_string()
        } else {
            last_err
        };
        let _ = ready_tx.send(Err(anyhow!("{msg}")));
        return Err(anyhow!("{msg}"));
    };

    let _ = ready_tx.send(Ok((Arc::clone(&samples), sample_rate)));
    let stop_cmd = stop_rx.recv().unwrap_or(None);
    drop(stream);

    let Some(vad_enabled) = stop_cmd else {
        return Ok(RecordingResult {
            wav_bytes: Vec::new(),
            has_speech: false,
        });
    };

    let recorded = samples
        .lock()
        .map_err(|_| anyhow!("Sample buffer lock poisoned"))?
        .clone();

    if recorded.is_empty() {
        if let Ok(slot) = stream_error.lock() {
            if let Some(err_msg) = slot.as_ref() {
                return Err(anyhow!("音声入力エラー: {err_msg}"));
            }
        }
        return Ok(RecordingResult {
            wav_bytes: Vec::new(),
            has_speech: false,
        });
    }

    let resampled = resample_linear(&recorded, sample_rate, TARGET_SAMPLE_RATE);

    if vad_enabled {
        let (trimmed, has_speech) = trim_silence_vad(&resampled, TARGET_SAMPLE_RATE);
        if !has_speech {
            return Ok(RecordingResult {
                wav_bytes: Vec::new(),
                has_speech: false,
            });
        }
        let wav_bytes = encode_wav_i16(&trimmed, TARGET_SAMPLE_RATE)?;
        Ok(RecordingResult {
            wav_bytes,
            has_speech: true,
        })
    } else {
        let wav_bytes = encode_wav_i16(&resampled, TARGET_SAMPLE_RATE)?;
        Ok(RecordingResult {
            wav_bytes,
            has_speech: true,
        })
    }
}

fn push_mono_and_emit(
    data: &[f32],
    channels: usize,
    max_samples: usize,
    target: &Arc<Mutex<Vec<f32>>>,
    level_state: &Arc<Mutex<(Instant, Box<dyn Fn(f32) + Send>)>>,
) {
    let mut sum_sq = 0.0f32;
    let mut count = 0usize;

    if let Ok(mut buf) = target.lock() {
        let remaining = max_samples.saturating_sub(buf.len());
        if remaining > 0 {
            if channels <= 1 {
                let take = data.len().min(remaining);
                buf.extend_from_slice(&data[..take]);
                for &s in &data[..take] {
                    sum_sq += s * s;
                }
                count = take;
            } else {
                for frame in data.chunks(channels).take(remaining) {
                    let sum: f32 = frame.iter().copied().sum();
                    let mono = sum / frame.len() as f32;
                    buf.push(mono);
                    sum_sq += mono * mono;
                    count += 1;
                }
            }
        }
    }

    if count > 0 {
        if let Ok(mut state) = level_state.lock() {
            if state.0.elapsed() >= Duration::from_millis(33) {
                state.0 = Instant::now();
                let rms = (sum_sq / count as f32).sqrt();
                // Perceptual scaling so normal speech spans ~0.2..1.0
                let normalized = (rms * 10.0).sqrt().clamp(0.0, 1.0);
                (state.1)(normalized);
            }
        }
    }
}

/// Trims leading and trailing silence using frame-level RMS VAD.
/// Returns `(trimmed_samples, has_speech)`.
pub fn trim_silence_vad(samples: &[f32], sample_rate: u32) -> (Vec<f32>, bool) {
    let frame_len = ((sample_rate as usize) * VAD_FRAME_MS / 1000).max(1);
    if samples.len() < frame_len {
        return (Vec::new(), false);
    }

    let mut active_frames = 0usize;
    let mut first_active: Option<usize> = None;
    let mut last_active: Option<usize> = None;

    for (idx, chunk) in samples.chunks(frame_len).enumerate() {
        let sum_sq: f32 = chunk.iter().map(|&s| s * s).sum();
        let rms = (sum_sq / chunk.len() as f32).sqrt();
        if rms >= VAD_RMS_THRESHOLD {
            active_frames += 1;
            if first_active.is_none() {
                first_active = Some(idx);
            }
            last_active = Some(idx);
        }
    }

    if active_frames < VAD_MIN_SPEECH_FRAMES {
        return (Vec::new(), false);
    }

    let pad_frames = (VAD_PADDING_MS / VAD_FRAME_MS).max(1);
    let total_frames = samples.len().div_ceil(frame_len);
    let start_frame = first_active.unwrap_or(0).saturating_sub(pad_frames);
    let end_frame = (last_active.unwrap_or(0) + pad_frames + 1).min(total_frames);

    let start_sample = (start_frame * frame_len).min(samples.len());
    let end_sample = (end_frame * frame_len).min(samples.len());

    (samples[start_sample..end_sample].to_vec(), true)
}

fn resample_linear(input: &[f32], from_rate: u32, to_rate: u32) -> Vec<f32> {
    if from_rate == to_rate || input.is_empty() {
        return input.to_vec();
    }
    let ratio = from_rate as f64 / to_rate as f64;
    let out_len = ((input.len() as f64) / ratio).ceil() as usize;
    let mut output = Vec::with_capacity(out_len);

    for i in 0..out_len {
        let src_pos = i as f64 * ratio;
        let idx = src_pos.floor() as usize;
        let frac = (src_pos - idx as f64) as f32;
        let s0 = input.get(idx).copied().unwrap_or(0.0);
        let s1 = input.get(idx + 1).copied().unwrap_or(s0);
        output.push(s0 + (s1 - s0) * frac);
    }
    output
}

fn encode_wav_i16(samples: &[f32], sample_rate: u32) -> Result<Vec<u8>> {
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut cursor = Cursor::new(Vec::with_capacity(samples.len() * 2 + 44));
    {
        let mut writer = WavWriter::new(&mut cursor, spec)?;
        for &s in samples {
            let clamped = s.clamp(-1.0, 1.0);
            let val = (clamped * i16::MAX as f32) as i16;
            writer.write_sample(val)?;
        }
        writer.finalize()?;
    }
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_vad_detects_pure_silence() {
        let silence = vec![0.001f32; 16_000]; // 1 second of near-silence
        let (trimmed, has_speech) = trim_silence_vad(&silence, 16_000);
        assert!(!has_speech);
        assert!(trimmed.is_empty());
    }

    #[test]
    fn test_vad_trims_leading_and_trailing_silence() {
        let mut samples = vec![0.0f32; 16_000]; // 1s leading silence
        samples.extend(vec![0.15f32; 8_000]); // 0.5s speech
        samples.extend(vec![0.0f32; 16_000]); // 1s trailing silence

        let (trimmed, has_speech) = trim_silence_vad(&samples, 16_000);
        assert!(has_speech);
        // Should keep 0.5s speech + ~0.22s padding on each side (< 1.2s total vs 2.5s original)
        assert!(trimmed.len() > 8_000);
        assert!(trimmed.len() < 18_000);
    }
}
