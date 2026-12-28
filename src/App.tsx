import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  AudioLines,
  BookText,
  Check,
  Copy,
  Cpu,
  History,
  Keyboard,
  KeyRound,
  MessageSquareText,
  Mic,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  ApiKeyStatus,
  AppSettings,
  BootstrapState,
  DictionaryEntry,
  HistoryItem,
  LLM_MODELS,
  LlmProvider,
  PipelineEvent,
  STT_MODELS,
  SttProvider,
  TONE_LABELS,
  ToneMode,
} from "./types";

type Tab = "history" | "dictionary" | "test" | "settings";

const INITIAL_WAVE = Array(14).fill(0.12);

const MODE_BADGE_STYLES: Record<ToneMode, string> = {
  chat: "bg-[#007AFF]/10 text-[#0066D6]",
  email: "bg-[#5856D6]/10 text-[#4341B8]",
  memo: "bg-[#FF9500]/12 text-[#B25000]",
  raw: "bg-black/[0.06] text-[#52525B]",
};

function formatTimer(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return hhmm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

export default function App() {
  const [tab, setTab] = useState<Tab>("history");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [keyStatus, setKeyStatus] = useState<ApiKeyStatus>({
    groq: false,
    openai: false,
    gemini: false,
  });
  const [dictionary, setDictionary] = useState<DictionaryEntry[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [status, setStatus] = useState<PipelineEvent["status"]>("idle");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  // Live audio visualizer, transcript & timer
  const [waveBars, setWaveBars] = useState<number[]>(INITIAL_WAVE);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveText, setLiveText] = useState("");
  const [inputDevices, setInputDevices] = useState<string[]>([]);

  // Quick Groq key input for onboarding
  const [quickGroqKey, setQuickGroqKey] = useState("");

  // Settings form API key inputs (leave blank to keep existing)
  const [groqInput, setGroqInput] = useState("");
  const [openaiInput, setOpenaiInput] = useState("");
  const [geminiInput, setGeminiInput] = useState("");
  const [toast, setToast] = useState<string | null>(null);

  // Dictionary state
  const [newWord, setNewWord] = useState("");
  const [newReading, setNewReading] = useState("");
  const [newNote, setNewNote] = useState("");
  const [dictQuery, setDictQuery] = useState("");

  // History UI helpers
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyModeFilter, setHistoryModeFilter] = useState<ToneMode | "all">("all");
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [expandedRaw, setExpandedRaw] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reformattingId, setReformattingId] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2600);
  }, []);

  const refreshInputDevices = useCallback(async () => {
    try {
      const devices = await invoke<string[]>("list_input_devices");
      setInputDevices(devices);
    } catch {
      // ignore if unavailable
    }
  }, []);

  const loadBootstrap = useCallback(async (retries = 10) => {
    setBootstrapError(null);
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const data = await invoke<BootstrapState>("get_bootstrap_state");
        setSettings(data.settings);
        setKeyStatus(data.key_status);
        setDictionary(data.dictionary);
        setHistory(data.history);
        setStatus((data.status as PipelineEvent["status"]) || "idle");
        void refreshInputDevices();
        return;
      } catch (err) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        console.error("Bootstrap error:", err);
        setBootstrapError(String(err));
      }
    }
  }, [refreshInputDevices]);

  useEffect(() => {
    loadBootstrap();
    const unlistenReady = listen("bootstrap-ready", () => {
      loadBootstrap();
    });
    const unlistenStatus = listen<PipelineEvent>("pipeline-status", (e) => {
      setStatus(e.payload.status);
      setStatusMessage(e.payload.message ?? null);
      if (e.payload.status !== "recording") {
        setWaveBars(INITIAL_WAVE);
      }
      if (e.payload.status === "idle" || e.payload.status === "cancelled" || e.payload.status === "error") {
        setLiveText("");
      }
    });
    const unlistenLevel = listen<number>("audio-level", (e) => {
      const level = Math.max(0.12, Math.min(1, e.payload));
      setWaveBars((prev) => [...prev.slice(1), level]);
    });
    const unlistenTranscript = listen<string>("live-transcript", (e) => {
      setLiveText(e.payload ?? "");
    });
    const unlistenHistory = listen("history-updated", () => {
      loadBootstrap();
    });
    return () => {
      unlistenReady.then((fn) => fn());
      unlistenStatus.then((fn) => fn());
      unlistenLevel.then((fn) => fn());
      unlistenTranscript.then((fn) => fn());
      unlistenHistory.then((fn) => fn());
    };
  }, [loadBootstrap]);

  // Recording elapsed timer
  useEffect(() => {
    if (status !== "recording") {
      setElapsedSec(0);
      return;
    }
    setElapsedSec(0);
    const id = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [status]);

  const handleCancelPipeline = useCallback(async () => {
    try {
      await invoke("cancel_pipeline");
      showToast("音声入力をキャンセルしました");
    } catch (err) {
      showToast(`キャンセルエラー: ${String(err)}`);
    }
  }, [showToast]);

  // Escape key cancels active recording or processing when window is focused
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        (status === "recording" || status === "transcribing" || status === "formatting")
      ) {
        e.preventDefault();
        handleCancelPipeline();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [status, handleCancelPipeline]);

  const updateSettings = async (next: AppSettings, toastMsg?: string) => {
    setSettings(next);
    try {
      await invoke("save_settings", { newSettings: next });
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      showToast(`設定保存エラー: ${String(err)}`);
    }
  };

  const handleToneChange = (mode: ToneMode) => {
    if (!settings) return;
    updateSettings({ ...settings, tone_mode: mode });
  };

  const handleQuickGroqSave = async () => {
    if (!quickGroqKey.trim()) return;
    try {
      const nextStatus = await invoke<ApiKeyStatus>("save_api_keys", {
        patch: { groq: quickGroqKey.trim() },
      });
      setKeyStatus(nextStatus);
      setQuickGroqKey("");
      showToast("Groq APIキーを保存しました。すぐ使えます！");
    } catch (err) {
      showToast(`保存エラー: ${String(err)}`);
    }
  };

  const handleSaveKeys = async () => {
    const patch: Record<string, string> = {};
    if (groqInput.trim()) patch.groq = groqInput.trim();
    if (openaiInput.trim()) patch.openai = openaiInput.trim();
    if (geminiInput.trim()) patch.gemini = geminiInput.trim();
    if (Object.keys(patch).length === 0) {
      showToast("変更するキーが入力されていません");
      return;
    }
    try {
      const nextStatus = await invoke<ApiKeyStatus>("save_api_keys", { patch });
      setKeyStatus(nextStatus);
      setGroqInput("");
      setOpenaiInput("");
      setGeminiInput("");
      showToast("APIキーをOS資格情報ストアに保存しました");
    } catch (err) {
      showToast(`キー保存エラー: ${String(err)}`);
    }
  };

  const handleClearKey = async (provider: "groq" | "openai" | "gemini") => {
    try {
      const nextStatus = await invoke<ApiKeyStatus>("save_api_keys", {
        patch: { [provider]: "" },
      });
      setKeyStatus(nextStatus);
      showToast(`${provider.toUpperCase()} キーを削除しました`);
    } catch (err) {
      showToast(`削除エラー: ${String(err)}`);
    }
  };

  const handleAddDictionary = async () => {
    if (!newWord.trim()) return;
    const next: DictionaryEntry[] = [
      {
        id: `${Date.now()}`,
        word: newWord.trim(),
        reading: newReading.trim() || null,
        note: newNote.trim() || null,
      },
      ...dictionary,
    ];
    setDictionary(next);
    setNewWord("");
    setNewReading("");
    setNewNote("");
    await invoke("save_dictionary", { entries: next });
    showToast("辞書に追加しました");
  };

  const handleDeleteDictionary = async (id: string) => {
    const next = dictionary.filter((d) => d.id !== id);
    setDictionary(next);
    await invoke("save_dictionary", { entries: next });
  };

  const handleToggleRecord = async () => {
    try {
      await invoke("toggle_recording");
    } catch (err) {
      showToast(`録音エラー: ${String(err)}`);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    await invoke("copy_to_clipboard", { text });
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const handleReformat = async (id: string, mode: ToneMode) => {
    setReformattingId(id);
    try {
      await invoke("reformat_history_item", { id, mode });
      await loadBootstrap();
      showToast(`「${TONE_LABELS[mode]}」で再整形しました`);
    } catch (err) {
      showToast(`再整形エラー: ${String(err)}`);
    } finally {
      setReformattingId(null);
    }
  };

  const handleDeleteHistoryItem = async (id: string) => {
    try {
      await invoke("delete_history_item", { id });
      setHistory((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      showToast(`削除エラー: ${String(err)}`);
    }
  };

  const handleClearHistory = async () => {
    await invoke("clear_history");
    setHistory([]);
    setConfirmClearAll(false);
    showToast("履歴をすべて削除しました");
  };

  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    return history.filter((item) => {
      if (historyModeFilter !== "all" && item.mode !== historyModeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        item.formatted_text.toLowerCase().includes(q) ||
        item.raw_text.toLowerCase().includes(q)
      );
    });
  }, [history, historyQuery, historyModeFilter]);

  const filteredDictionary = useMemo(() => {
    const q = dictQuery.trim().toLowerCase();
    if (!q) return dictionary;
    return dictionary.filter(
      (entry) =>
        entry.word.toLowerCase().includes(q) ||
        (entry.reading ?? "").toLowerCase().includes(q) ||
        (entry.note ?? "").toLowerCase().includes(q)
    );
  }, [dictionary, dictQuery]);

  if (!settings) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-[#F5F5F7] text-[#6E6E73] text-[13px] px-6 text-center">
        {bootstrapError ? (
          <div className="rounded-2xl bg-white border border-black/[0.08] p-6 max-w-md shadow-sm space-y-3">
            <p className="text-[#FF3B30] font-semibold">起動処理に失敗しました</p>
            <p className="text-[12px] text-[#6E6E73] break-all">{bootstrapError}</p>
            <button
              onClick={() => loadBootstrap()}
              className="px-4 py-1.5 rounded-lg bg-[#007AFF] hover:bg-[#0066D6] text-white text-[12px] font-medium transition-colors cursor-pointer"
            >
              再試行
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-[#6E6E73]">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>読み込み中...</span>
          </div>
        )}
      </div>
    );
  }

  const missingRequiredKey =
    (settings.stt_provider === "groq" && !keyStatus.groq) ||
    (settings.stt_provider === "open_ai" && !keyStatus.openai) ||
    (settings.tone_mode !== "raw" &&
      ((settings.llm_provider === "groq" && !keyStatus.groq) ||
        (settings.llm_provider === "open_ai" && !keyStatus.openai) ||
        (settings.llm_provider === "gemini" && !keyStatus.gemini)));

  const isRecording = status === "recording";
  const isBusy = status === "transcribing" || status === "formatting";

  return (
    <div className="min-h-screen md:h-screen md:overflow-hidden bg-[#F5F5F7] text-[#1D1D1F] flex flex-col md:flex-row">
      {/* Toast (macOS HUD style) */}
      {toast && (
        <div className="animate-toast-in fixed bottom-4 left-4 right-4 sm:left-auto sm:bottom-5 sm:right-5 z-50 max-w-sm sm:max-w-md mx-auto sm:mx-0 text-center sm:text-left bg-[#1C1C1E]/95 backdrop-blur-xl text-white text-[12px] font-medium px-3.5 py-2 rounded-xl shadow-[0_10px_28px_rgba(0,0,0,0.2)] border border-white/10">
          {toast}
        </div>
      )}

      {/* Desktop Left Sidebar */}
      <aside className="hidden md:flex md:w-56 lg:w-60 shrink-0 flex-col justify-between border-r border-black/[0.07] bg-white/75 backdrop-blur-xl h-full overflow-y-auto overscroll-none p-3.5 select-none">
        <div className="space-y-5">
          {/* Brand & Status */}
          <div className="flex items-center gap-2.5 px-1.5 pt-1">
            <div className="w-8 h-8 rounded-[9px] bg-gradient-to-br from-[#1D1D1F] to-[#3A3A3C] flex items-center justify-center text-white shadow-[0_2px_6px_rgba(0,0,0,0.16)] shrink-0">
              <AudioLines className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-[14.5px] font-semibold tracking-tight text-[#1D1D1F] truncate">
                Air Voice
              </h1>
              <span
                className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 mt-0.5 rounded-full text-[10px] font-medium whitespace-nowrap ${
                  isRecording
                    ? "bg-[#FF3B30]/12 text-[#D70015]"
                    : isBusy
                      ? "bg-[#007AFF]/10 text-[#0066D6]"
                      : status === "cancelled"
                        ? "bg-black/[0.06] text-[#6E6E73]"
                        : status === "error"
                          ? "bg-[#FF3B30]/10 text-[#FF3B30]"
                          : "bg-[#34C759]/12 text-[#248A3D]"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isRecording
                      ? "bg-[#FF3B30] animate-pulse"
                      : isBusy
                        ? "bg-[#007AFF] animate-pulse"
                        : status === "cancelled"
                          ? "bg-[#86868B]"
                          : status === "error"
                            ? "bg-[#FF3B30]"
                            : "bg-[#34C759]"
                  }`}
                />
                {isRecording
                  ? "録音中"
                  : status === "transcribing"
                    ? "文字起こし中"
                    : status === "formatting"
                      ? "整形中"
                      : status === "cancelled"
                        ? "キャンセル"
                        : status === "error"
                          ? "エラー"
                          : "待機中"}
              </span>
            </div>
          </div>

          {/* Sidebar Navigation */}
          <nav className="space-y-1">
            <button
              onClick={() => setTab("history")}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[10px] text-[13px] font-medium cursor-pointer transition-all ${
                tab === "history"
                  ? "bg-[#007AFF]/10 text-[#0066D6]"
                  : "text-[#52525B] hover:bg-black/[0.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <History className="w-4 h-4 shrink-0" />
                履歴
              </span>
              {history.length > 0 && (
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-md tabular-nums ${
                    tab === "history"
                      ? "bg-[#007AFF]/15 text-[#0066D6]"
                      : "bg-black/[0.05] text-[#86868B]"
                  }`}
                >
                  {history.length}
                </span>
              )}
            </button>

            <button
              onClick={() => setTab("dictionary")}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[10px] text-[13px] font-medium cursor-pointer transition-all ${
                tab === "dictionary"
                  ? "bg-[#007AFF]/10 text-[#0066D6]"
                  : "text-[#52525B] hover:bg-black/[0.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <BookText className="w-4 h-4 shrink-0" />
                辞書
              </span>
              {dictionary.length > 0 && (
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-md tabular-nums ${
                    tab === "dictionary"
                      ? "bg-[#007AFF]/15 text-[#0066D6]"
                      : "bg-black/[0.05] text-[#86868B]"
                  }`}
                >
                  {dictionary.length}
                </span>
              )}
            </button>

            <button
              onClick={() => setTab("test")}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[10px] text-[13px] font-medium cursor-pointer transition-all ${
                tab === "test"
                  ? "bg-[#007AFF]/10 text-[#0066D6]"
                  : "text-[#52525B] hover:bg-black/[0.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Mic className="w-4 h-4 shrink-0" />
                テスト録音
              </span>
            </button>

            <button
              onClick={() => setTab("settings")}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[10px] text-[13px] font-medium cursor-pointer transition-all ${
                tab === "settings"
                  ? "bg-[#007AFF]/10 text-[#0066D6]"
                  : "text-[#52525B] hover:bg-black/[0.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Settings className="w-4 h-4 shrink-0" />
                設定
              </span>
            </button>
          </nav>
        </div>

        {/* Sidebar Footer */}
        <div className="space-y-2.5 pt-3 border-t border-black/[0.06]">
          <div className="rounded-xl bg-[#F5F5F7] border border-black/[0.05] px-3 py-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-[#6E6E73]">
              <span>ショートカット</span>
              <span>{settings.trigger_mode === "toggle" ? "トグル" : "長押し"}</span>
            </div>
            <kbd className="block w-full text-center px-2 py-1 rounded-md bg-white border border-black/[0.08] text-[#1D1D1F] font-mono text-[11px] font-medium truncate">
              {settings.hotkey}
            </kbd>
          </div>
        </div>
      </aside>

      {/* Mobile / Narrow Window Top Navigation Bar */}
      <header className="md:hidden sticky top-0 z-30 border-b border-black/[0.07] bg-white/80 backdrop-blur-xl">
        <div className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-[9px] bg-gradient-to-br from-[#1D1D1F] to-[#3A3A3C] flex items-center justify-center text-white shadow-[0_2px_6px_rgba(0,0,0,0.16)] shrink-0">
              <AudioLines className="w-4 h-4" />
            </div>
            <div className="flex items-center gap-2">
              <h1 className="text-[15px] font-semibold tracking-tight text-[#1D1D1F] whitespace-nowrap">
                Air Voice
              </h1>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium whitespace-nowrap ${
                  isRecording
                    ? "bg-[#FF3B30]/12 text-[#D70015]"
                    : isBusy
                      ? "bg-[#007AFF]/10 text-[#0066D6]"
                      : status === "cancelled"
                        ? "bg-black/[0.06] text-[#6E6E73]"
                        : status === "error"
                          ? "bg-[#FF3B30]/10 text-[#FF3B30]"
                          : "bg-[#34C759]/12 text-[#248A3D]"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isRecording
                      ? "bg-[#FF3B30] animate-pulse"
                      : isBusy
                        ? "bg-[#007AFF] animate-pulse"
                        : status === "cancelled"
                          ? "bg-[#86868B]"
                          : status === "error"
                            ? "bg-[#FF3B30]"
                            : "bg-[#34C759]"
                  }`}
                />
                {isRecording
                  ? "録音中"
                  : status === "transcribing"
                    ? "文字起こし中"
                    : status === "formatting"
                      ? "整形中"
                      : status === "cancelled"
                        ? "キャンセル"
                        : status === "error"
                          ? "エラー"
                          : "待機中"}
              </span>
            </div>
          </div>

          <nav className="flex w-full items-center bg-black/[0.05] p-[3px] rounded-[10px]">
            <button
              onClick={() => setTab("history")}
              className={`flex-1 flex items-center justify-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-[7px] text-[11.5px] sm:text-[12px] font-medium whitespace-nowrap cursor-pointer transition-all ${
                tab === "history"
                  ? "bg-white text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              <History className="w-3.5 h-3.5 shrink-0" />
              履歴
              {history.length > 0 && (
                <span className="text-[10.5px] text-[#86868B] tabular-nums">
                  {history.length}
                </span>
              )}
            </button>
            <button
              onClick={() => setTab("dictionary")}
              className={`flex-1 flex items-center justify-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-[7px] text-[11.5px] sm:text-[12px] font-medium whitespace-nowrap cursor-pointer transition-all ${
                tab === "dictionary"
                  ? "bg-white text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              <BookText className="w-3.5 h-3.5 shrink-0" />
              辞書
              {dictionary.length > 0 && (
                <span className="text-[10.5px] text-[#86868B] tabular-nums">
                  {dictionary.length}
                </span>
              )}
            </button>
            <button
              onClick={() => setTab("test")}
              className={`flex-1 flex items-center justify-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-[7px] text-[11.5px] sm:text-[12px] font-medium whitespace-nowrap cursor-pointer transition-all ${
                tab === "test"
                  ? "bg-white text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              <Mic className="w-3.5 h-3.5 shrink-0" />
              テスト録音
            </button>
            <button
              onClick={() => setTab("settings")}
              className={`flex-1 flex items-center justify-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-[7px] text-[11.5px] sm:text-[12px] font-medium whitespace-nowrap cursor-pointer transition-all ${
                tab === "settings"
                  ? "bg-white text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              <Settings className="w-3.5 h-3.5 shrink-0" />
              設定
            </button>
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 min-w-0 md:h-full md:overflow-y-auto md:overscroll-none">
        <div className="max-w-3xl mx-auto px-3.5 sm:px-6 py-4 sm:py-6 space-y-4 sm:space-y-5">
        {/* TAB: TEST RECORDING (Voice Control Studio Card) */}
        {tab === "test" && (
        <section className="rounded-2xl border border-black/[0.07] bg-white shadow-[0_2px_10px_rgba(0,0,0,0.03)] p-3.5 sm:p-4 space-y-3.5">
          {/* Mode Selector & Hotkey Row */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
            <div className="grid grid-cols-4 sm:inline-flex w-full sm:w-auto items-center bg-[#F5F5F7] p-[3px] rounded-[10px] border border-black/[0.04]">
              {(Object.keys(TONE_LABELS) as ToneMode[]).map((mode) => (
                <button
                  key={mode}
                  onClick={() => handleToneChange(mode)}
                  className={`px-2 sm:px-3 py-1 rounded-[7px] text-[11.5px] sm:text-[12px] font-medium whitespace-nowrap text-center transition-all cursor-pointer ${
                    settings.tone_mode === mode
                      ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                      : "text-[#6E6E73] hover:text-[#1D1D1F]"
                  }`}
                >
                  {TONE_LABELS[mode]}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 text-[11px] text-[#6E6E73]">
              <kbd className="px-2 py-0.5 rounded-md bg-[#F5F5F7] border border-black/[0.08] text-[#1D1D1F] font-mono text-[10.5px] font-medium">
                {settings.hotkey}
              </kbd>
              <span>{settings.trigger_mode === "toggle" ? "トグル" : "押しっぱなし"}</span>
            </div>
          </div>

          {/* Live Transcript Preview (above input stage bar) */}
          {(isRecording || isBusy) && (
            <div className="rounded-xl bg-[#F8F8FA] border border-black/[0.06] px-3.5 py-2.5 min-h-[42px] flex items-center">
              {liveText.trim().length > 0 ? (
                <p className="text-[13px] text-[#1D1D1F] leading-relaxed break-words whitespace-pre-wrap">
                  {liveText}
                </p>
              ) : (
                <p className="text-[12px] text-[#86868B]">
                  {isRecording ? "音声を認識中（話しかけるとここに文字が表示されます）..." : "文字起こし結果を取得中..."}
                </p>
              )}
            </div>
          )}

          {/* Live Stage Bar */}
          <div
            className={`rounded-xl px-3 sm:px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 transition-colors ${
              isRecording
                ? "bg-[#FFF5F5] border border-[#FF3B30]/20"
                : isBusy
                  ? "bg-[#F0F7FF] border border-[#007AFF]/20"
                  : status === "error" && statusMessage
                    ? "bg-[#FFF5F5] border border-[#FF3B30]/20"
                    : "bg-[#F8F8FA] border border-black/[0.05]"
            }`}
          >
            {isRecording ? (
              <>
                <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                  <div className="relative flex items-center justify-center w-3 h-3 shrink-0">
                    <span className="absolute inset-0 rounded-full bg-[#FF3B30] animate-pulse-ring" />
                    <span className="relative w-2.5 h-2.5 rounded-full bg-[#FF3B30]" />
                  </div>
                  <span className="text-[12.5px] font-semibold text-[#D70015] tabular-nums shrink-0">
                    {formatTimer(elapsedSec)}
                  </span>
                  <div className="flex items-center gap-[3px] h-5 px-1 overflow-hidden">
                    {waveBars.map((v, idx) => (
                      <span
                        key={idx}
                        style={{ height: `${Math.max(18, Math.round(v * 100))}%` }}
                        className="w-[3px] rounded-full bg-[#FF3B30]/85 transition-all duration-75"
                      />
                    ))}
                  </div>
                  <span className="text-[11.5px] text-[#6E6E73] hidden sm:inline whitespace-nowrap">
                    話しかけてください
                  </span>
                </div>

                <div className="flex items-center justify-end gap-2 w-full sm:w-auto sm:ml-auto shrink-0">
                  <button
                    onClick={handleCancelPipeline}
                    title="録音を破棄して中止 (Esc)"
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white hover:bg-black/[0.04] border border-black/[0.1] text-[#6E6E73] hover:text-[#1D1D1F] text-[12px] font-medium transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    破棄
                  </button>
                  <button
                    onClick={handleToggleRecord}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#FF3B30] hover:bg-[#E0352B] text-white text-[12px] font-medium shadow-xs transition-colors cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    完了して入力
                  </button>
                </div>
              </>
            ) : isBusy ? (
              <>
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <RefreshCw className="w-4 h-4 text-[#007AFF] animate-spin shrink-0" />
                  <div className="flex-1 max-w-xs space-y-1 min-w-0">
                    <div className="text-[12px] font-medium text-[#0066D6]">
                      {status === "transcribing"
                        ? "音声を文字起こし中..."
                        : "日本語を整形中..."}
                    </div>
                    <div className="h-1 w-full rounded-full bg-[#007AFF]/15 overflow-hidden">
                      <div className="h-full w-2/5 rounded-full bg-[#007AFF] animate-shimmer-slide" />
                    </div>
                  </div>
                </div>
                <button
                  onClick={handleCancelPipeline}
                  title="処理を中断してキャンセル (Esc)"
                  className="flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg bg-white hover:bg-black/[0.04] border border-black/[0.1] text-[#6E6E73] hover:text-[#FF3B30] text-[12px] font-medium transition-colors cursor-pointer w-full sm:w-auto sm:ml-auto shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                  中断
                </button>
              </>
            ) : (
              <>
                <div className="flex items-start sm:items-center gap-2 min-w-0 flex-1">
                  {status === "error" && statusMessage ? (
                    <>
                      <AlertCircle className="w-4 h-4 text-[#FF3B30] shrink-0 mt-0.5 sm:mt-0" />
                      <span
                        className="text-[12px] text-[#D70015] break-words sm:truncate"
                        title={statusMessage}
                      >
                        {statusMessage}
                      </span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5 text-[#86868B] shrink-0 mt-0.5 sm:mt-0" />
                      <span className="text-[12px] text-[#6E6E73] leading-relaxed sm:truncate">
                        どのアプリからでも{" "}
                        <span className="font-medium text-[#1D1D1F]">{settings.hotkey}</span>{" "}
                        で音声入力（録音中・処理中は Esc で中止可）
                      </span>
                    </>
                  )}
                </div>

                <button
                  onClick={handleToggleRecord}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#007AFF] hover:bg-[#0066D6] text-white text-[12px] font-medium shadow-[0_1px_2px_rgba(0,122,255,0.25)] transition-colors cursor-pointer shrink-0 w-full sm:w-auto sm:ml-auto"
                >
                  <Mic className="w-3.5 h-3.5" />
                  テスト録音
                </button>
              </>
            )}
          </div>
        </section>
        )}

        {/* Quick 1-Key Onboarding Banner */}
        {missingRequiredKey && (
          <div className="rounded-2xl border border-[#007AFF]/20 bg-white p-3.5 sm:p-4 shadow-[0_2px_10px_rgba(0,0,0,0.03)] space-y-3">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-xl bg-[#007AFF]/10 flex items-center justify-center text-[#007AFF] shrink-0 mt-0.5">
                <KeyRound className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">
                  Groq API キーを設定して始める
                </h2>
                <p className="text-[12px] text-[#6E6E73] mt-0.5 leading-relaxed">
                  キーを入力すると文字起こしと日本語整形がすぐ使えます。OpenAI / Gemini は「設定」から切り替えられます。
                </p>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="password"
                value={quickGroqKey}
                onChange={(e) => setQuickGroqKey(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleQuickGroqSave()}
                placeholder="gsk_..."
                className="flex-1 min-w-0 bg-[#F5F5F7] border border-black/[0.1] rounded-lg px-3 py-1.5 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
              />
              <button
                onClick={handleQuickGroqSave}
                className="px-4 py-1.5 rounded-lg bg-[#007AFF] hover:bg-[#0066D6] text-white font-medium text-[12px] transition-colors cursor-pointer shrink-0 w-full sm:w-auto"
              >
                保存して開始
              </button>
            </div>
          </div>
        )}

        {/* TAB 1: HISTORY */}
        {tab === "history" && (
          <section className="space-y-3.5">
            {history.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="relative w-full sm:flex-1 sm:min-w-[180px]">
                  <Search className="w-3.5 h-3.5 text-[#86868B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                    placeholder="履歴を検索..."
                    className="w-full bg-white border border-black/[0.08] rounded-xl pl-8 pr-3 py-1.5 text-[12.5px] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/15"
                  />
                </div>

                <div className="flex items-center gap-1 bg-black/[0.04] p-[3px] rounded-xl max-w-full overflow-x-auto">
                  {(["all", "chat", "email", "memo", "raw"] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => setHistoryModeFilter(m)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium whitespace-nowrap transition-all cursor-pointer shrink-0 ${
                        historyModeFilter === m
                          ? "bg-white text-[#1D1D1F] shadow-xs"
                          : "text-[#6E6E73] hover:text-[#1D1D1F]"
                      }`}
                    >
                      {m === "all" ? "すべて" : TONE_LABELS[m]}
                    </button>
                  ))}
                </div>

                {confirmClearAll ? (
                  <div className="flex items-center gap-1.5 ml-auto sm:ml-0">
                    <button
                      onClick={handleClearHistory}
                      className="px-2.5 py-1 rounded-lg bg-[#FF3B30] hover:bg-[#E0352B] text-white text-[11px] font-medium cursor-pointer whitespace-nowrap"
                    >
                      本当に全削除
                    </button>
                    <button
                      onClick={() => setConfirmClearAll(false)}
                      className="px-2 py-1 rounded-lg bg-black/[0.06] text-[#6E6E73] text-[11px] cursor-pointer whitespace-nowrap"
                    >
                      戻る
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmClearAll(true)}
                    className="text-[11.5px] text-[#6E6E73] hover:text-[#FF3B30] flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-black/[0.04] transition-colors cursor-pointer ml-auto sm:ml-0 whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    全削除
                  </button>
                )}
              </div>
            )}

            {history.length === 0 ? (
              <div className="rounded-2xl border border-black/[0.07] bg-white px-5 sm:px-6 py-12 sm:py-14 text-center space-y-3 shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                <div className="w-11 h-11 rounded-2xl bg-[#F5F5F7] border border-black/[0.05] flex items-center justify-center mx-auto text-[#6E6E73]">
                  <Mic className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <p className="text-[14px] font-semibold text-[#1D1D1F]">
                    まだ音声入力の履歴がありません
                  </p>
                  <p className="text-[12.5px] text-[#6E6E73] leading-relaxed max-w-md mx-auto">
                    任意のアプリで{" "}
                    <kbd className="px-1.5 py-[1px] rounded-md bg-[#F5F5F7] border border-black/[0.08] text-[#1D1D1F] font-mono text-[11px]">
                      {settings.hotkey}
                    </kbd>{" "}
                    を押して話すと、自動で文字起こし・整形・貼り付けされます。
                  </p>
                </div>
              </div>
            ) : filteredHistory.length === 0 ? (
              <div className="rounded-2xl border border-black/[0.07] bg-white py-10 text-center text-[12.5px] text-[#6E6E73]">
                条件に一致する履歴が見つかりません
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredHistory.map((item) => (
                  <article
                    key={item.id}
                    className="group rounded-2xl border border-black/[0.07] bg-white p-3.5 sm:p-4 shadow-[0_1px_3px_rgba(0,0,0,0.02)] hover:shadow-[0_4px_14px_rgba(0,0,0,0.05)] transition-shadow space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6E6E73]">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                        <span
                          className={`px-2 py-0.5 rounded-md font-medium whitespace-nowrap ${MODE_BADGE_STYLES[item.mode]}`}
                        >
                          {TONE_LABELS[item.mode]}
                        </span>
                        {item.created_at && (
                          <span className="text-[#86868B] tabular-nums whitespace-nowrap">
                            {formatTimestamp(item.created_at)}
                          </span>
                        )}
                        <span className="text-[#AEAEB2]">·</span>
                        <span className="tabular-nums text-[#86868B] whitespace-nowrap">
                          STT {item.stt_ms}ms / 整形 {item.format_ms}ms
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                        <button
                          onClick={() =>
                            setExpandedRaw((p) => ({ ...p, [item.id]: !p[item.id] }))
                          }
                          className="px-2 py-1 rounded-md text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-black/[0.04] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {expandedRaw[item.id] ? "原文を隠す" : "原文"}
                        </button>
                        <button
                          onClick={() => handleCopy(item.id, item.formatted_text)}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#F5F5F7] hover:bg-black/[0.08] text-[#1D1D1F] font-medium transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {copiedId === item.id ? (
                            <>
                              <Check className="w-3 h-3 text-[#34C759]" />
                              コピー済み
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" />
                              コピー
                            </>
                          )}
                        </button>
                        <button
                          onClick={() => handleDeleteHistoryItem(item.id)}
                          title="この履歴を削除"
                          className="p-1.5 rounded-lg text-[#AEAEB2] hover:text-[#FF3B30] hover:bg-[#FF3B30]/10 transition-colors cursor-pointer opacity-70 group-hover:opacity-100"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <p className="text-[14px] text-[#1D1D1F] whitespace-pre-wrap break-words leading-[1.7]">
                      {item.formatted_text}
                    </p>

                    {expandedRaw[item.id] && (
                      <div className="rounded-xl bg-[#F8F8FA] border border-black/[0.05] p-3 text-[12px] text-[#6E6E73] leading-relaxed break-words">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-[#86868B] block mb-1">
                          STT 原文
                        </span>
                        {item.raw_text}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="text-[11px] text-[#86868B] mr-0.5">再整形:</span>
                      {(["chat", "email", "memo"] as ToneMode[]).map((m) => (
                        <button
                          key={m}
                          disabled={reformattingId === item.id}
                          onClick={() => handleReformat(item.id, m)}
                          className="text-[11px] px-2.5 py-0.5 rounded-md bg-[#F5F5F7] hover:bg-[#007AFF]/10 text-[#6E6E73] hover:text-[#007AFF] font-medium transition-colors cursor-pointer disabled:opacity-50"
                        >
                          {TONE_LABELS[m]}
                        </button>
                      ))}
                      {reformattingId === item.id && (
                        <RefreshCw className="w-3 h-3 text-[#007AFF] animate-spin ml-1" />
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {/* TAB 2: DICTIONARY */}
        {tab === "dictionary" && (
          <section className="space-y-5">
            <div className="rounded-2xl border border-black/[0.07] bg-white p-3.5 sm:p-4 shadow-[0_1px_4px_rgba(0,0,0,0.02)] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">単語を追加</h2>
                <span className="text-[11px] text-[#86868B]">
                  Whisper と LLM 整形の両方に反映
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                <input
                  value={newWord}
                  onChange={(e) => setNewWord(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAddDictionary()}
                  placeholder="表記（例: Tauri / GroupKFold）"
                  className="min-w-0 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
                />
                <input
                  value={newReading}
                  onChange={(e) => setNewReading(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAddDictionary()}
                  placeholder="読み・誤認識例（例: タウリ）"
                  className="min-w-0 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
                />
                <div className="flex gap-2 sm:col-span-2 md:col-span-1">
                  <input
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && handleAddDictionary()}
                    placeholder="補足（任意）"
                    className="flex-1 min-w-0 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
                  />
                  <button
                    onClick={handleAddDictionary}
                    className="px-3.5 py-1.5 rounded-lg bg-[#007AFF] hover:bg-[#0066D6] text-white font-medium text-[12px] flex items-center gap-1 transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    追加
                  </button>
                </div>
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">
                  登録済み
                  <span className="ml-1.5 font-normal text-[#6E6E73] tabular-nums">
                    {dictionary.length}
                  </span>
                </h2>
                {dictionary.length > 0 && (
                  <div className="relative w-full sm:w-56">
                    <Search className="w-3.5 h-3.5 text-[#86868B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      value={dictQuery}
                      onChange={(e) => setDictQuery(e.target.value)}
                      placeholder="辞書を検索..."
                      className="w-full bg-white border border-black/[0.08] rounded-lg pl-8 pr-2.5 py-1 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none focus:border-[#007AFF]"
                    />
                  </div>
                )}
              </div>

              {dictionary.length === 0 ? (
                <div className="rounded-2xl border border-black/[0.07] bg-white px-4 py-12 text-center shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                  <p className="text-[13px] font-medium text-[#1D1D1F]">辞書はまだ空です</p>
                  <p className="text-[12px] text-[#6E6E73] mt-1">
                    よく使う技術用語・人名・サービス名を追加すると認識精度が上がります。
                  </p>
                </div>
              ) : filteredDictionary.length === 0 ? (
                <div className="rounded-2xl border border-black/[0.07] bg-white py-10 text-center text-[12.5px] text-[#6E6E73]">
                  一致する単語が見つかりません
                </div>
              ) : (
                <div className="rounded-2xl border border-black/[0.07] bg-white divide-y divide-black/[0.05] shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                  {filteredDictionary.map((entry) => (
                    <div
                      key={entry.id}
                      className="group flex items-center justify-between gap-2 px-3.5 sm:px-4 py-3 hover:bg-[#F8F8FA] transition-colors first:rounded-t-2xl last:rounded-b-2xl"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[13px] min-w-0 flex-1">
                        <span className="font-semibold text-[#1D1D1F] break-words">
                          {entry.word}
                        </span>
                        {entry.reading && (
                          <span className="px-2 py-0.5 rounded-md bg-[#F5F5F7] text-[#6E6E73] text-[11.5px] break-words">
                            {entry.reading}
                          </span>
                        )}
                        {entry.note && (
                          <span className="text-[#86868B] text-[12px] break-words">
                            {entry.note}
                          </span>
                        )}
                      </div>
                      <button
                        onClick={() => handleDeleteDictionary(entry.id)}
                        title="削除"
                        className="p-1.5 rounded-lg text-[#AEAEB2] hover:text-[#FF3B30] hover:bg-[#FF3B30]/10 transition-colors cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 3: SETTINGS */}
        {tab === "settings" && (
          <section className="space-y-6 pb-8">
            {/* API Keys */}
            <div className="space-y-2">
              <div className="flex items-center gap-2 px-1">
                <KeyRound className="w-3.5 h-3.5 text-[#6E6E73]" />
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">API キー（BYOK）</h2>
              </div>
              <div className="rounded-2xl border border-black/[0.07] bg-white divide-y divide-black/[0.05] shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                {(
                  [
                    {
                      id: "groq",
                      label: "Groq API Key",
                      placeholder: "gsk_...",
                      value: groqInput,
                      setValue: setGroqInput,
                      active: keyStatus.groq,
                    },
                    {
                      id: "openai",
                      label: "OpenAI API Key",
                      placeholder: "sk-...",
                      value: openaiInput,
                      setValue: setOpenaiInput,
                      active: keyStatus.openai,
                    },
                    {
                      id: "gemini",
                      label: "Gemini API Key",
                      placeholder: "AIza...",
                      value: geminiInput,
                      setValue: setGeminiInput,
                      active: keyStatus.gemini,
                    },
                  ] as const
                ).map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3.5 sm:px-4 py-3"
                  >
                    <div className="flex items-center gap-2 sm:w-44 shrink-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          item.active ? "bg-[#34C759]" : "bg-black/[0.15]"
                        }`}
                      />
                      <span className="text-[13px] font-medium text-[#1D1D1F]">
                        {item.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-1 sm:max-w-sm min-w-0">
                      <input
                        type="password"
                        value={item.value}
                        onChange={(e) => item.setValue(e.target.value)}
                        placeholder={item.active ? "変更する場合のみ入力" : item.placeholder}
                        className="flex-1 min-w-0 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-2.5 py-1.5 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
                      />
                      {item.active && (
                        <button
                          onClick={() => handleClearKey(item.id)}
                          className="text-[12px] text-[#FF3B30] hover:bg-[#FF3B30]/10 px-2 py-1 rounded-lg transition-colors cursor-pointer shrink-0"
                        >
                          削除
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-3.5 sm:px-4 py-3 bg-[#F8F8FA] rounded-b-2xl">
                  <span className="text-[11px] text-[#86868B]">
                    OS の資格情報ストアに安全に保存されます
                  </span>
                  <button
                    onClick={handleSaveKeys}
                    className="px-4 py-1.5 rounded-lg bg-[#007AFF] hover:bg-[#0066D6] text-white font-medium text-[12px] transition-colors cursor-pointer w-full sm:w-auto shrink-0"
                  >
                    APIキーを保存
                  </button>
                </div>
              </div>
              {keyStatus.using_plaintext_fallback && (
                <p className="text-[11px] text-[#B25000] bg-[#FF9500]/10 border border-[#FF9500]/25 rounded-xl px-3.5 py-2.5">
                  注意: OS の資格情報ストアを利用できないため、ローカル設定ディレクトリ内の制限付きファイル（0600）に保存されています。
                </p>
              )}
            </div>

            {/* Providers & Models */}
            <div className="space-y-2">
              <div className="flex items-center gap-2 px-1">
                <Cpu className="w-3.5 h-3.5 text-[#6E6E73]" />
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">
                  音声認識・整形モデル
                </h2>
              </div>
              <div className="rounded-2xl border border-black/[0.07] bg-white divide-y divide-black/[0.05] shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <div className="min-w-0">
                    <label className="text-[13px] font-medium text-[#1D1D1F] block">
                      STT（音声認識）プロバイダ
                    </label>
                    <span className="text-[11px] text-[#86868B]">
                      高速・低遅延なら Groq Whisper がおすすめです
                    </span>
                  </div>
                  <select
                    value={settings.stt_provider}
                    onChange={(e) => {
                      const p = e.target.value as SttProvider;
                      updateSettings(
                        { ...settings, stt_provider: p, stt_model: STT_MODELS[p][0].value },
                        "STTプロバイダを更新しました"
                      );
                    }}
                    className="w-full sm:w-auto bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] text-[#1D1D1F] focus:bg-white focus:outline-none focus:border-[#007AFF] shrink-0"
                  >
                    <option value="groq">Groq Whisper（最速・低価格）</option>
                    <option value="open_ai">OpenAI Whisper</option>
                  </select>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <label className="text-[13px] font-medium text-[#1D1D1F]">STT モデル</label>
                  <select
                    value={settings.stt_model}
                    onChange={(e) =>
                      updateSettings(
                        { ...settings, stt_model: e.target.value },
                        "STTモデルを更新しました"
                      )
                    }
                    className="w-full sm:w-auto bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] text-[#1D1D1F] focus:bg-white focus:outline-none focus:border-[#007AFF] shrink-0"
                  >
                    {STT_MODELS[settings.stt_provider].map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <div className="min-w-0">
                    <label className="text-[13px] font-medium text-[#1D1D1F] block">
                      LLM（日本語整形）プロバイダ
                    </label>
                    <span className="text-[11px] text-[#86868B]">
                      フィラー除去・句読点・文体変換に使用します
                    </span>
                  </div>
                  <select
                    value={settings.llm_provider}
                    onChange={(e) => {
                      const p = e.target.value as LlmProvider;
                      updateSettings(
                        { ...settings, llm_provider: p, llm_model: LLM_MODELS[p][0].value },
                        "LLMプロバイダを更新しました"
                      );
                    }}
                    className="w-full sm:w-auto bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] text-[#1D1D1F] focus:bg-white focus:outline-none focus:border-[#007AFF] shrink-0"
                  >
                    <option value="groq">Groq（Llama 3.3）</option>
                    <option value="open_ai">OpenAI（GPT-4o mini / 4.1 mini）</option>
                    <option value="gemini">Google Gemini（2.5 Flash）</option>
                  </select>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <label className="text-[13px] font-medium text-[#1D1D1F]">LLM モデル</label>
                  <select
                    value={settings.llm_model}
                    onChange={(e) =>
                      updateSettings(
                        { ...settings, llm_model: e.target.value },
                        "LLMモデルを更新しました"
                      )
                    }
                    className="w-full sm:w-auto bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] text-[#1D1D1F] focus:bg-white focus:outline-none focus:border-[#007AFF] shrink-0"
                  >
                    {LLM_MODELS[settings.llm_provider].map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* Hotkey & Behavior */}
            <div className="space-y-2">
              <div className="flex items-center gap-2 px-1">
                <Keyboard className="w-3.5 h-3.5 text-[#6E6E73]" />
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">
                  ショートカット・動作
                </h2>
              </div>
              <div className="rounded-2xl border border-black/[0.07] bg-white divide-y divide-black/[0.05] shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <div className="min-w-0">
                    <label className="text-[13px] font-medium text-[#1D1D1F] block">
                      マイク（入力デバイス）
                    </label>
                    <span className="text-[11px] text-[#86868B]">
                      音声エラーが出る場合は使用するマイクを明示的に選択してください
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 w-full sm:w-auto shrink-0">
                    <select
                      value={settings.input_device ?? ""}
                      onChange={(e) => {
                        const val = e.target.value || null;
                        updateSettings(
                          { ...settings, input_device: val },
                          "入力デバイスを更新しました"
                        );
                      }}
                      className="flex-1 sm:w-56 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] text-[#1D1D1F] focus:bg-white focus:outline-none focus:border-[#007AFF]"
                    >
                      <option value="">システム既定（自動）</option>
                      {inputDevices.map((dev) => (
                        <option key={dev} value={dev}>
                          {dev}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void refreshInputDevices()}
                      title="マイク一覧を再読み込み"
                      className="p-1.5 rounded-lg bg-[#F5F5F7] hover:bg-black/[0.08] border border-black/[0.08] text-[#6E6E73] hover:text-[#1D1D1F] transition-colors cursor-pointer shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <div className="min-w-0">
                    <label className="text-[13px] font-medium text-[#1D1D1F] block">
                      グローバルショートカット
                    </label>
                    <span className="text-[11px] text-[#86868B]">
                      例: Ctrl+Shift+Space / Alt+Space
                    </span>
                  </div>
                  <input
                    value={settings.hotkey}
                    onChange={(e) => setSettings({ ...settings, hotkey: e.target.value })}
                    onBlur={() => updateSettings(settings, "ショートカットを更新しました")}
                    placeholder="Ctrl+Shift+Space"
                    className="w-full sm:w-48 bg-[#F5F5F7] border border-black/[0.08] rounded-lg px-3 py-1.5 text-[12px] font-mono text-[#1D1D1F] text-left sm:text-right focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20 shrink-0"
                  />
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-4 py-3">
                  <label className="text-[13px] font-medium text-[#1D1D1F]">トリガー方式</label>
                  <div className="grid grid-cols-2 sm:inline-flex w-full sm:w-auto items-center bg-[#F5F5F7] p-[3px] rounded-xl border border-black/[0.04]">
                    {(
                      [
                        { value: "toggle", label: "トグル（押して開始/停止）" },
                        { value: "push_to_talk", label: "押しっぱなし" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        onClick={() =>
                          updateSettings(
                            { ...settings, trigger_mode: opt.value },
                            "トリガー方式を更新しました"
                          )
                        }
                        className={`px-2.5 sm:px-3 py-1 rounded-lg text-[11px] sm:text-[11.5px] font-medium text-center transition-all cursor-pointer ${
                          settings.trigger_mode === opt.value
                            ? "bg-white text-[#1D1D1F] shadow-xs"
                            : "text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {(
                  [
                    {
                      key: "auto_paste",
                      label: "カーソル位置へ自動貼り付け（Ctrl+V）",
                      desc: "整形完了後、アクティブなアプリに自動で貼り付けます",
                      checked: settings.auto_paste,
                    },
                    {
                      key: "restore_clipboard",
                      label: "貼り付け後に元のクリップボードを復元",
                      desc: "音声入力前のコピー内容を上書きせずに戻します",
                      checked: settings.restore_clipboard,
                    },
                    {
                      key: "show_overlay",
                      label: "録音ステータスをフローティング表示",
                      desc: "画面下部に波形・停止・キャンセルボタン付きHUDを表示します",
                      checked: settings.show_overlay,
                    },
                    {
                      key: "vad_enabled",
                      label: "無音カット（VAD）を有効にする",
                      desc: "前後の無音を除去し、無発話時はAPI送信をスキップします",
                      checked: settings.vad_enabled,
                    },
                  ] as const
                ).map((toggle) => (
                  <div
                    key={toggle.key}
                    className="flex items-center justify-between gap-3 sm:gap-4 px-3.5 sm:px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="text-[13px] font-medium text-[#1D1D1F] block">
                        {toggle.label}
                      </span>
                      <span className="text-[11px] text-[#86868B] block leading-relaxed">
                        {toggle.desc}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={toggle.checked}
                      onClick={() =>
                        updateSettings({ ...settings, [toggle.key]: !toggle.checked })
                      }
                      className={`relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                        toggle.checked ? "bg-[#34C759]" : "bg-black/[0.16]"
                      }`}
                    >
                      <span
                        className={`inline-block h-[18px] w-[18px] transform rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.22)] transition-transform ${
                          toggle.checked ? "translate-x-[18px]" : "translate-x-[2px]"
                        }`}
                      />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Custom Prompts */}
            <div className="space-y-2">
              <div className="flex items-center gap-2 px-1">
                <MessageSquareText className="w-3.5 h-3.5 text-[#6E6E73]" />
                <h2 className="text-[13px] font-semibold text-[#1D1D1F]">
                  文体プロンプトのカスタマイズ
                </h2>
              </div>
              <div className="rounded-2xl border border-black/[0.07] bg-white divide-y divide-black/[0.05] shadow-[0_1px_4px_rgba(0,0,0,0.02)]">
                {(["chat", "email", "memo"] as const).map((m) => (
                  <div key={m} className="p-3.5 sm:p-4 space-y-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${MODE_BADGE_STYLES[m]}`}
                      >
                        {TONE_LABELS[m]}
                      </span>
                      <span className="text-[11.5px] text-[#86868B]">モード指示</span>
                    </div>
                    <textarea
                      rows={2}
                      value={settings.custom_prompts[m]}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          custom_prompts: { ...settings.custom_prompts, [m]: e.target.value },
                        })
                      }
                      onBlur={() => updateSettings(settings, "プロンプトを保存しました")}
                      className="w-full bg-[#F5F5F7] border border-black/[0.08] rounded-xl px-3 py-2 text-[12px] text-[#1D1D1F] leading-relaxed focus:bg-white focus:outline-none focus:border-[#007AFF] focus:ring-2 focus:ring-[#007AFF]/20"
                    />
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}
        </div>
      </main>
    </div>
  );
}
