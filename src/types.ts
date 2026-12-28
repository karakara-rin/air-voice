export type SttProvider = "groq" | "open_ai";
export type LlmProvider = "groq" | "open_ai" | "gemini";
export type ToneMode = "chat" | "email" | "memo" | "raw";
export type TriggerMode = "toggle" | "push_to_talk";

export interface CustomPrompts {
  chat: string;
  email: string;
  memo: string;
}

export interface AppSettings {
  stt_provider: SttProvider;
  stt_model: string;
  llm_provider: LlmProvider;
  llm_model: string;
  tone_mode: ToneMode;
  hotkey: string;
  trigger_mode: TriggerMode;
  auto_paste: boolean;
  restore_clipboard: boolean;
  show_overlay: boolean;
  vad_enabled: boolean;
  input_device?: string | null;
  language: string;
  custom_prompts: CustomPrompts;
}

export interface ApiKeyStatus {
  groq: boolean;
  openai: boolean;
  gemini: boolean;
  using_plaintext_fallback?: boolean;
}

export interface DictionaryEntry {
  id: string;
  word: string;
  reading?: string | null;
  note?: string | null;
}

export interface HistoryItem {
  id: string;
  created_at: string;
  raw_text: string;
  formatted_text: string;
  mode: ToneMode;
  stt_ms: number;
  format_ms: number;
}

export interface BootstrapState {
  settings: AppSettings;
  key_status: ApiKeyStatus;
  dictionary: DictionaryEntry[];
  history: HistoryItem[];
  status: string;
}

export interface PipelineEvent {
  status: "idle" | "recording" | "transcribing" | "formatting" | "done" | "error" | "cancelled";
  mode: ToneMode;
  message?: string | null;
}

export const TONE_LABELS: Record<ToneMode, string> = {
  chat: "チャット",
  email: "メール",
  memo: "議事録・メモ",
  raw: "整形なし",
};

export const STT_MODELS: Record<SttProvider, { label: string; value: string }[]> = {
  groq: [
    { label: "whisper-large-v3-turbo（最速・推奨）", value: "whisper-large-v3-turbo" },
    { label: "whisper-large-v3（高精度）", value: "whisper-large-v3" },
  ],
  open_ai: [
    { label: "gpt-transcribe（最新・高精度・低コスト）", value: "gpt-transcribe" },
    { label: "whisper-1（レガシー互換）", value: "whisper-1" },
  ],
};

export const LLM_MODELS: Record<LlmProvider, { label: string; value: string }[]> = {
  groq: [
    { label: "openai/gpt-oss-120b（標準・推奨）", value: "openai/gpt-oss-120b" },
    { label: "openai/gpt-oss-20b（超高速）", value: "openai/gpt-oss-20b" },
  ],
  open_ai: [
    { label: "gpt-6-luna（超高速・低コスト）", value: "gpt-6-luna" },
    { label: "gpt-6.1-terra（高品質・自然な文章）", value: "gpt-6.1-terra" },
  ],
  gemini: [
    { label: "gemini-helium（最新・標準・無料枠対応）", value: "gemini-helium" },
    { label: "gemini-3.5-flash-lite（超高速・無料枠対応）", value: "gemini-3.5-flash-lite" },
  ],
};
