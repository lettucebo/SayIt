import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
// "errors.apiKeyMissing" removed — now uses i18n key
import { HOTKEY_ERROR_CODES } from "@/types/events";
import { PhysicalPosition } from "@tauri-apps/api/dpi";

const {
  mockListen,
  mockEmit,
  mockInvoke,
  mockEnhanceText,
  mockGetCurrentWindow,
  mockHudShow,
  mockHudHide,
  mockHudSetIgnoreCursorEvents,
  mockSetPosition,
  mockWebviewWindowGetByLabel,
  mockMainWindowShow,
  mockMainWindowSetFocus,
  mockLoadSettings,
  mockSettingsState,
  mockVocabularyState,
  mockReplacementState,
  mockAddTranscription,
  mockUpdateTranscriptionOnRetrySuccess,
  mockAddApiUsage,
  mockCaptureError,
  listenerCallbackMap,
  unlistenFunctionList,
} = vi.hoisted(() => {
  type EventCallback = (event: { payload: unknown }) => void;
  const listenerCallbackMap = new Map<string, EventCallback>();
  const unlistenFunctionList: Array<ReturnType<typeof vi.fn>> = [];

  const mockListen = vi.fn(
    async (eventName: string, callback: EventCallback) => {
      listenerCallbackMap.set(eventName, callback);
      const unlisten = vi.fn();
      unlistenFunctionList.push(unlisten);
      return unlisten;
    },
  );
  const mockMainWindowShow = vi.fn().mockResolvedValue(undefined);
  const mockMainWindowSetFocus = vi.fn().mockResolvedValue(undefined);
  const mockSetPosition = vi.fn().mockResolvedValue(undefined);
  const mockHudShow = vi.fn().mockResolvedValue(undefined);
  const mockHudHide = vi.fn().mockResolvedValue(undefined);
  const mockHudSetIgnoreCursorEvents = vi.fn().mockResolvedValue(undefined);
  const mockWebviewWindowGetByLabel = vi.fn(async (label: string) => {
    if (label !== "main-window") return null;
    return {
      show: mockMainWindowShow,
      setFocus: mockMainWindowSetFocus,
    };
  });

  return {
    mockListen,
    mockEmit: vi.fn().mockResolvedValue(undefined),
    mockInvoke: vi.fn(async (cmd: string) => {
      switch (cmd) {
        case "start_recording":
          return undefined;
        case "stop_recording":
          return {
            recordingDurationMs: 2500,
            peakEnergyLevel: 0.3,
            rmsEnergyLevel: 0.1,
          };
        case "transcribe_audio":
          return {
            rawText: "測試轉錄",
            sentAudioDurationMs: 2500,
            transcriptionDurationMs: 320,
            noSpeechProbability: 0.01,
            peakEnergyLevel: 0,
            rmsEnergyLevel: 0,
            promptTokens: null,
            completionTokens: null,
            totalTokens: null,
          };
        case "get_hud_target_position":
          return { monitorKey: "test", x: 100, y: 0 };
        default:
          return undefined;
      }
    }),
    mockEnhanceText: vi
      .fn()
      .mockResolvedValue({ text: "AI 整理後的書面語文字", usage: null }),
    mockGetCurrentWindow: vi.fn(() => ({
      show: mockHudShow,
      hide: mockHudHide,
      setIgnoreCursorEvents: mockHudSetIgnoreCursorEvents,
      setPosition: mockSetPosition,
    })),
    mockHudShow,
    mockHudHide,
    mockHudSetIgnoreCursorEvents,
    mockMainWindowShow,
    mockMainWindowSetFocus,
    mockSetPosition,
    mockWebviewWindowGetByLabel,
    mockLoadSettings: vi.fn().mockResolvedValue(undefined),
    mockSettingsState: {
      apiKey: "test-api-key-123",
      aiPrompt: "自訂 prompt 內容",
      triggerMode: "hold" as string,
      isEnhancementThresholdEnabled: true,
      enhancementThresholdCharCount: 10,
      selectedLlmModelId: "qwen/qwen3.6-27b",
      selectedWhisperModelId: "whisper-large-v3",
      whisperProviderId: "groq" as string,
      isMuteOnRecordingEnabled: false,
      isSoundEffectsEnabled: true,
      isSmartDictionaryEnabled: false,
      contextInjectionEnabled: false,
      isCopyTranscriptionToClipboardEnabled: true,
      whisperLanguageCode: "zh" as string | null,
      selectedTranscriptionLocale: "auto" as string,
      selectedLocale: "en" as string,
      promptMode: "active" as string,
    },
    mockVocabularyState: {
      termList: [] as Array<{
        id: string;
        term: string;
        weight: number;
        source: string;
        createdAt: string;
      }>,
      getTopTermListByWeight: vi.fn().mockResolvedValue([]),
      batchIncrementWeights: vi.fn().mockResolvedValue(undefined),
    },
    mockReplacementState: {
      rules: [] as Array<{
        id: string;
        patterns: string[];
        replacement: string;
        isRegex: boolean;
        timing: "beforeAI" | "afterAI" | "both";
        enabled: boolean;
      }>,
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
    },
    mockAddTranscription: vi.fn().mockResolvedValue(undefined),
    mockUpdateTranscriptionOnRetrySuccess: vi.fn().mockResolvedValue(undefined),
    mockAddApiUsage: vi.fn().mockResolvedValue(undefined),
    mockCaptureError: vi.fn(),
    listenerCallbackMap,
    unlistenFunctionList,
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: mockListen,
  emit: mockEmit,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: mockGetCurrentWindow,
  Window: {
    getByLabel: mockWebviewWindowGetByLabel,
  },
}));

vi.mock("../../src/lib/enhancer", () => {
  class EnhancerApiError extends Error {
    constructor(
      public statusCode: number,
      statusText: string,
      public body: string,
      public provider = "groq",
      public model = "qwen/qwen3.8-27b",
      public rateLimit = { kind: "tpm", retryAfterMs: 1500, remainingTokens: 100 },
      public retried = false,
    ) {
      super(`Enhancement API error: ${statusCode} ${statusText}`);
      this.name = "EnhancerApiError";
    }
  }
  class EnhancerEmptyOutputError extends Error {
    readonly code = "ENHANCEMENT_EMPTY_OUTPUT";
    constructor(public readonly finishReason?: string) {
      super("Reasoning model produced no final answer");
    }
  }
  return {
    enhanceText: mockEnhanceText,
    enhanceWithAnomalyGuard: async (
      rawText: string,
      apiKey: string,
      options?: unknown,
    ) => {
      const r = await mockEnhanceText(rawText, apiKey, options);
      return { text: r.text, usage: r.usage ?? null, wasAnomalous: false };
    },
    buildSystemPrompt: (basePrompt: string) => basePrompt,
    combineChatUsage: (
      first: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      } | null,
      second: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      } | null,
    ) => first ?? second,
    EnhancerApiError,
    EnhancerEmptyOutputError,
    getEnhancementErrorUsage: () => null,
  };
});

vi.mock("../../src/i18n", () => ({
  default: {
    global: {
      locale: { value: "zh-TW" },
      t: (key: string) => key,
    },
  },
}));

vi.mock("../../src/lib/apiPricing", () => ({
  calculateWhisperCostCeiling: vi.fn(() => 0.000308),
  calculateChatCostCeiling: vi.fn(() => 0.000118),
}));

vi.mock("../../src/lib/vocabularyAnalyzer", () => ({
  analyzeCorrections: vi.fn().mockResolvedValue({
    suggestedTermList: [],
    usage: null,
  }),
}));

vi.mock("../../src/lib/sentry", () => ({
  captureError: mockCaptureError,
}));

vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => ({
    loadSettings: mockLoadSettings,
    getApiKey: () => mockSettingsState.apiKey,
    getLlmApiKey: () => mockSettingsState.apiKey,
    getLlmRequestConfig: () =>
      Promise.resolve({
        apiKey: mockSettingsState.apiKey,
        provider: "groq",
        modelId: mockSettingsState.selectedLlmModelId,
      }),
    getWhisperRequestConfig: () =>
      Promise.resolve({
        apiKey: mockSettingsState.apiKey,
        provider: mockSettingsState.whisperProviderId,
        modelId: mockSettingsState.selectedWhisperModelId,
      }),
    getEffectiveChatModel: () => mockSettingsState.selectedLlmModelId,
    get whisperProviderId() {
      return mockSettingsState.whisperProviderId;
    },
    hasWhisperConfig: true,
    getAiPrompt: () => mockSettingsState.aiPrompt,
    getAiPromptForEnhancement: () => "runtime-script-policy-prompt",
    get promptMode() {
      return mockSettingsState.promptMode;
    },
    set promptMode(value: string) {
      mockSettingsState.promptMode = value;
    },
    savePromptMode: vi.fn().mockResolvedValue(undefined),
    refreshApiKey: vi.fn().mockResolvedValue(undefined),
    refreshTranscriptionApiKey: vi.fn().mockResolvedValue(undefined),
    refreshLlmApiKey: vi.fn().mockResolvedValue(undefined),
    hasLlmApiKey: true,
    refreshEnhancementThreshold: vi.fn().mockResolvedValue(undefined),
    triggerMode: mockSettingsState.triggerMode,
    get isEnhancementThresholdEnabled() {
      return mockSettingsState.isEnhancementThresholdEnabled;
    },
    get enhancementThresholdCharCount() {
      return mockSettingsState.enhancementThresholdCharCount;
    },
    get selectedLlmModelId() {
      return mockSettingsState.selectedLlmModelId;
    },
    get selectedWhisperModelId() {
      return mockSettingsState.selectedWhisperModelId;
    },
    get selectedTranscriptionLocale() {
      return mockSettingsState.selectedTranscriptionLocale;
    },
    get selectedLocale() {
      return mockSettingsState.selectedLocale;
    },
    get isMuteOnRecordingEnabled() {
      return mockSettingsState.isMuteOnRecordingEnabled;
    },
    get isSoundEffectsEnabled() {
      return mockSettingsState.isSoundEffectsEnabled;
    },
    get isSmartDictionaryEnabled() {
      return mockSettingsState.isSmartDictionaryEnabled;
    },
    get contextInjectionEnabled() {
      return mockSettingsState.contextInjectionEnabled;
    },
    get isCopyTranscriptionToClipboardEnabled() {
      return mockSettingsState.isCopyTranscriptionToClipboardEnabled;
    },
    getWhisperLanguageCode: () => mockSettingsState.whisperLanguageCode,
    selectedAudioInputDeviceName: "",
  }),
}));

vi.mock("../../src/stores/useReplacementStore", () => ({
  useReplacementStore: () => ({
    rules: mockReplacementState.rules,
    ensureLoaded: mockReplacementState.ensureLoaded,
  }),
}));

vi.mock("../../src/stores/useVocabularyStore", () => ({
  useVocabularyStore: () => ({
    termList: mockVocabularyState.termList,
    getTopTermListByWeight: mockVocabularyState.getTopTermListByWeight,
    batchIncrementWeights: mockVocabularyState.batchIncrementWeights,
  }),
}));

vi.mock("../../src/stores/useHistoryStore", () => ({
  useHistoryStore: () => ({
    addTranscription: mockAddTranscription,
    updateTranscriptionOnRetrySuccess: mockUpdateTranscriptionOnRetrySuccess,
    addApiUsage: mockAddApiUsage,
  }),
}));

import { useVoiceFlowStore } from "../../src/stores/useVoiceFlowStore";

function triggerHotkeyEvent(eventName: string, payload: unknown = undefined) {
  const callback = listenerCallbackMap.get(eventName);
  if (!callback) {
    throw new Error(`找不到事件監聽器: ${eventName}`);
  }
  callback({ payload });
}

function pendingRecordingStarts() {
  return mockInvoke.mock.calls.filter((call) => call[0] === "start_recording");
}

function createDeferredPromise<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolvePromise, rejectPromise };
}

const DEFAULT_TRANSCRIBE_RESULT = {
  rawText: "測試轉錄",
  sentAudioDurationMs: 2500,
  transcriptionDurationMs: 320,
  noSpeechProbability: 0.01,
  peakEnergyLevel: 0,
  rmsEnergyLevel: 0,
  promptTokens: null,
  completionTokens: null,
  totalTokens: null,
};

async function normalizeTranscriptionResult(result: unknown) {
  const resolved =
    result instanceof Promise ? await result : (result as object | null);
  if (!resolved || typeof resolved !== "object") return resolved;
  return { ...DEFAULT_TRANSCRIBE_RESULT, ...resolved };
}

function createMockInvokeHandler(options?: {
  transcribeResult?: unknown;
  transcribeError?: Error;
  retranscribeResult?: unknown;
  retranscribeError?: Error;
  stopRecordingResult?: {
    recordingDurationMs: number;
  };
}): any {
  return async (cmd: string) => {
    switch (cmd) {
      case "start_recording":
        return undefined;
      case "stop_recording":
        return (
          options?.stopRecordingResult ?? {
            recordingDurationMs: 2500,
            peakEnergyLevel: 0.3,
            rmsEnergyLevel: 0.1,
          }
        );
      case "save_recording_file":
        return "/mock/recordings/test.wav";
      case "transcribe_audio":
        if (options?.transcribeError) throw options.transcribeError;
        if (options?.transcribeResult !== undefined) {
          return normalizeTranscriptionResult(options.transcribeResult);
        }
        return DEFAULT_TRANSCRIBE_RESULT;
      case "retranscribe_from_file":
        if (options?.retranscribeError) throw options.retranscribeError;
        if (options?.retranscribeResult !== undefined) {
          return normalizeTranscriptionResult(options.retranscribeResult);
        }
        return DEFAULT_TRANSCRIBE_RESULT;
      case "get_hud_target_position":
        return { monitorKey: "test", x: 100, y: 0 };
      case "get_permission_status":
        return {
          accessibility: "granted",
          inputMonitoring: "granted",
          microphone: "granted",
          monitorsReady: true,
        };
      default:
        return undefined;
    }
  };
}

describe("useVoiceFlowStore", () => {
  let performanceNowCounter = 0;

  // 每個測試結束後清掉 store 的計時器。store 的 error / success / cancelled 轉場會排
  // 1~6 秒的 autoHideTimer，觸發後又會排 400ms 的 collapseHideTimer 去呼叫 hideHud()。
  // 測試若不清，這些回呼會在「後面的測試正在跑」時才於真實時鐘上觸發，而 mockInvoke
  // 是全檔共用的，那次遲到的 set_hud_visibility 就被算進別的測試。
  //
  // 實測：插入探針等待 1.6 秒，未清理時收到 5 次外來呼叫；「hide→show 循環 3 次」
  // 斷言剛好 3 次 hide，機器一慢就變 4 次，即 CI 偶發的 `expected 4 to be 3`。
  // store 本來就有 cleanup() 會清掉全部計時器，這裡只是把它接上測試生命週期。
  afterEach(() => {
    useVoiceFlowStore().cleanup();
  });

  beforeEach(() => {
    performanceNowCounter = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      performanceNowCounter += 500;
      return performanceNowCounter;
    });
    setActivePinia(createPinia());
    listenerCallbackMap.clear();
    unlistenFunctionList.length = 0;
    mockListen.mockClear();
    mockEmit.mockClear().mockResolvedValue(undefined);
    mockInvoke.mockClear().mockImplementation(createMockInvokeHandler());
    mockEnhanceText
      .mockClear()
      .mockResolvedValue({ text: "AI 整理後的書面語文字", usage: null });
    mockLoadSettings.mockClear().mockResolvedValue(undefined);
    mockSettingsState.apiKey = "test-api-key-123";
    mockSettingsState.aiPrompt = "自訂 prompt 內容";
    mockSettingsState.triggerMode = "hold";
    mockSettingsState.isEnhancementThresholdEnabled = true;
    mockSettingsState.enhancementThresholdCharCount = 10;
    mockSettingsState.selectedLlmModelId = "qwen/qwen3.6-27b";
    mockSettingsState.selectedWhisperModelId = "whisper-large-v3";
    mockSettingsState.whisperProviderId = "groq";
    mockSettingsState.isMuteOnRecordingEnabled = false;
    mockSettingsState.isSoundEffectsEnabled = true;
    mockSettingsState.isSmartDictionaryEnabled = false;
    mockSettingsState.contextInjectionEnabled = false;
    mockSettingsState.whisperLanguageCode = "zh";
    mockSettingsState.selectedTranscriptionLocale = "auto";
    mockSettingsState.selectedLocale = "en";
    mockSettingsState.promptMode = "active";
    mockVocabularyState.termList = [];
    mockVocabularyState.getTopTermListByWeight
      .mockClear()
      .mockResolvedValue([]);
    mockVocabularyState.batchIncrementWeights
      .mockClear()
      .mockResolvedValue(undefined);
    mockReplacementState.rules = [];
    mockReplacementState.ensureLoaded.mockClear().mockResolvedValue(undefined);
    mockAddTranscription.mockClear().mockResolvedValue(undefined);
    mockUpdateTranscriptionOnRetrySuccess
      .mockClear()
      .mockResolvedValue(undefined);
    mockAddApiUsage.mockClear().mockResolvedValue(undefined);
    mockCaptureError.mockClear();
    mockGetCurrentWindow.mockClear();
    mockHudShow.mockClear().mockResolvedValue(undefined);
    mockHudHide.mockClear().mockResolvedValue(undefined);
    mockHudSetIgnoreCursorEvents.mockClear().mockResolvedValue(undefined);
    mockSetPosition.mockClear();
    mockWebviewWindowGetByLabel.mockClear();
    mockMainWindowShow.mockClear().mockResolvedValue(undefined);
    mockMainWindowSetFocus.mockClear().mockResolvedValue(undefined);
  });

  it("[P0] initialize 應載入設定並註冊所有熱鍵事件", async () => {
    const store = useVoiceFlowStore();

    await store.initialize();

    expect(mockLoadSettings).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith(
      "hotkey:pressed",
      expect.any(Function),
    );
    expect(mockListen).toHaveBeenCalledWith(
      "hotkey:released",
      expect.any(Function),
    );
    expect(mockListen).toHaveBeenCalledWith(
      "hotkey:toggled",
      expect.any(Function),
    );
    expect(mockListen).toHaveBeenCalledWith(
      "hotkey:error",
      expect.any(Function),
    );
    expect(mockListen).not.toHaveBeenCalledWith(
      "cancel:requested",
      expect.any(Function),
    );
  });

  it("[P0] transitionTo 應處理 HUD 顯示與 success/error 自動收合", async () => {
    vi.useFakeTimers();
    const store = useVoiceFlowStore();

    store.transitionTo("recording", "voiceFlow.recording");
    expect(store.status).toBe("recording");
    expect(store.message).toBe("voiceFlow.recording");

    store.transitionTo("success", "voiceFlow.pasteSuccess");
    expect(store.status).toBe("success");
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(store.status).toBe("idle");

    store.transitionTo("error", "網路異常");
    expect(store.status).toBe("error");
    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(store.status).toBe("idle");

    vi.useRealTimers();
  });

  it("[P0] HOTKEY_PRESSED 只會在未錄音時啟動錄音並廣播 recording", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:pressed");
    await Promise.resolve();

    const startRecordingCallCount = mockInvoke.mock.calls.filter(
      (call) => call[0] === "start_recording",
    ).length;
    expect(startRecordingCallCount).toBe(1);
    expect(store.status).toBe("recording");
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "recording",
      message: "voiceFlow.recording",
    });
  });

  it("[P0] Windows 麥克風遭拒時應把啟動錯誤替換為權限提示", async () => {
    const userAgentSpy = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla Windows");
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_recording") throw new Error("microphone busy");
      if (cmd === "get_permission_status") {
        return {
          accessibility: "notApplicable",
          inputMonitoring: "notApplicable",
          microphone: "denied",
          monitorsReady: true,
        };
      }
      return baseHandler(cmd);
    });

    try {
      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });
      expect(store.message).toBe("permissionHealth.windowsMicrophone");
      expect(mockInvoke).toHaveBeenCalledWith("get_permission_status");
    } finally {
      userAgentSpy.mockRestore();
    }
  });

  it.each([
    ["空轉錄", "" , 0.3, 0.1],
    ["幻覺攔截", "沒有收到聲音", 0, 0],
  ])(
    "[P0] %s 分支在麥克風遭拒時也應替換為權限提示",
    async (_label, rawText, peakEnergyLevel, rmsEnergyLevel) => {
      const userAgentSpy = vi
        .spyOn(navigator, "userAgent", "get")
        .mockReturnValue("Mozilla Windows");
      const baseHandler = createMockInvokeHandler({
        transcribeResult: {
          rawText,
          transcriptionDurationMs: 320,
          noSpeechProbability: 0.99,
        },
      });
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "stop_recording") {
          return {
            recordingDurationMs: 2500,
            peakEnergyLevel,
            rmsEnergyLevel,
          };
        }
        if (cmd === "get_permission_status") {
          return {
            accessibility: "notApplicable",
            inputMonitoring: "notApplicable",
            microphone: "denied",
            monitorsReady: true,
          };
        }
        return baseHandler(cmd);
      });

      try {
        const store = useVoiceFlowStore();
        await store.initialize();
        triggerHotkeyEvent("hotkey:pressed");
        await vi.waitFor(() => expect(store.status).toBe("recording"));
        triggerHotkeyEvent("hotkey:released");
        await vi.waitFor(() => expect(store.status).toBe("error"));
        expect(store.message).toBe("permissionHealth.windowsMicrophone");
      } finally {
        userAgentSpy.mockRestore();
      }
    },
  );

  it("[P0] ESC 在 start_recording 尚未回傳時應清理新啟動的錄音且拒絕重入", async () => {
    const startDeferred = createDeferredPromise<void>();
    const stopDeferred = createDeferredPromise<void>();
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_recording") return startDeferred.promise;
      if (cmd === "stop_recording") return stopDeferred.promise;
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.filter((call) => call[0] === "start_recording"),
      ).toHaveLength(1);
    });

    triggerHotkeyEvent("escape:pressed");
    expect(store.status).toBe("cancelled");
    startDeferred.resolvePromise();
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("stop_recording");
    });

    triggerHotkeyEvent("hotkey:pressed");
    await Promise.resolve();
    expect(
      mockInvoke.mock.calls.filter((call) => call[0] === "start_recording"),
    ).toHaveLength(1);

    stopDeferred.resolvePromise();
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("restore_system_audio");
    });
  });

  it("[P0] pending start cleanup 拒絕後仍不得佇列第二次錄音或出現未處理錯誤", async () => {
    const startDeferred = createDeferredPromise<void>();
    const stopDeferred = createDeferredPromise<void>();
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_recording") return startDeferred.promise;
      if (cmd === "stop_recording") return stopDeferred.promise;
      if (cmd === "restore_system_audio") throw new Error("restore failed");
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(pendingRecordingStarts()).toHaveLength(1));
    triggerHotkeyEvent("escape:pressed");
    startDeferred.resolvePromise();
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("stop_recording"),
    );

    triggerHotkeyEvent("hotkey:pressed");
    expect(pendingRecordingStarts()).toHaveLength(1);
    stopDeferred.rejectPromise(new Error("stop failed"));
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("restore_system_audio"),
    );
  });

  it("[P0] 雙擊切模式讓啟動過期時仍會釋放麥克風並拒絕清理期間的新啟動", async () => {
    const startDeferred = createDeferredPromise<void>();
    const stopDeferred = createDeferredPromise<void>();
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_recording") return startDeferred.promise;
      if (cmd === "stop_recording") return stopDeferred.promise;
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(pendingRecordingStarts()).toHaveLength(1));

    triggerHotkeyEvent("hotkey:mode-toggle");
    triggerHotkeyEvent("hotkey:pressed");
    expect(pendingRecordingStarts()).toHaveLength(1);

    startDeferred.resolvePromise();
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("stop_recording"),
    );
    triggerHotkeyEvent("hotkey:pressed");
    expect(pendingRecordingStarts()).toHaveLength(1);

    stopDeferred.resolvePromise();
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("restore_system_audio"),
    );
  });

  it("[P0] 舊轉錄回傳不得覆寫已中止後的新錄音世代", async () => {
    const staleTranscription = createDeferredPromise<unknown>();
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "transcribe_audio") return staleTranscription.promise;
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "transcribe_audio",
        expect.any(Object),
      ),
    );

    triggerHotkeyEvent("escape:pressed");
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    staleTranscription.resolvePromise({
      rawText: "",
      transcriptionDurationMs: 250,
      noSpeechProbability: 1,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.status).toBe("recording");
    expect(
      mockInvoke.mock.calls.filter(
        (call) => call[0] === "get_permission_status",
      ),
    ).toHaveLength(0);
  });

  it("[P1] start_correction_monitor 拒絕時只記錄 warn 並不回報 Sentry", async () => {
    mockSettingsState.isSmartDictionaryEnabled = true;
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_correction_monitor") {
        throw new Error("tap is not ready");
      }
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_correction_monitor", {
        sessionId: expect.any(String),
        sessionSequence: expect.any(Number),
      });
    });
    expect(
      mockCaptureError.mock.calls.filter(
        (call) =>
          call[1] &&
          (call[1] as { step?: string }).step === "correction-detection",
      ),
    ).toHaveLength(0);
  });

  it("[P0] 過期修正監控 listener 回傳後應立刻解除", async () => {
    mockSettingsState.isSmartDictionaryEnabled = true;
    const store = useVoiceFlowStore();
    await store.initialize();

    const staleListener = createDeferredPromise<() => void>();
    const staleUnlisten = vi.fn();
    mockListen.mockImplementation(
      async (eventName: string, callback: (event: { payload: unknown }) => void) => {
        if (eventName === "correction-monitor:result") {
          listenerCallbackMap.set(eventName, callback);
          return staleListener.promise;
        }
        const unlisten = vi.fn();
        listenerCallbackMap.set(eventName, callback);
        unlistenFunctionList.push(unlisten);
        return unlisten;
      },
    );

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() =>
      expect(mockListen).toHaveBeenCalledWith(
        "correction-monitor:result",
        expect.any(Function),
      ),
    );

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    staleListener.resolvePromise(staleUnlisten);
    await vi.waitFor(() => expect(staleUnlisten).toHaveBeenCalledTimes(1));
  });

  it("[P1] Windows physical space 應以 PhysicalPosition 定位 HUD（DPI-safe，RC1）", async () => {
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_hud_target_position") {
        return { monitorKey: "win-mixed-dpi", x: 1280, y: 0, space: "physical" };
      }
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockSetPosition).toHaveBeenCalled();
    });

    const lastArg = mockSetPosition.mock.calls.at(-1)?.[0];
    expect(lastArg).toBeInstanceOf(PhysicalPosition);
    expect(lastArg).toMatchObject({ x: 1280, y: 0 });
  });

  it("[P0] HOTKEY_RELEASED 應完成 錄音→轉錄→貼上→success 並廣播事件", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
        text: "測試轉錄",
        restoreClipboard: false,
      });
    });

    expect(mockInvoke).toHaveBeenCalledWith("stop_recording");
    expect(mockInvoke).toHaveBeenCalledWith("transcribe_audio", {
      apiKey: "test-api-key-123",
      vocabularyTermList: null,
      modelId: "whisper-large-v3",
      language: "zh",
      provider: "groq",
      endpoint: null,
      deployment: null,
      apiVersion: null,
      authMode: null,
      candidateLocales: null,
      transcribeStyle: null,
    });
    expect(store.status).toBe("success");
    expect(store.message).toBe("voiceFlow.pasteSuccess");
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "success",
      message: "voiceFlow.pasteSuccess",
    });
  });

  it("[P0] 貼上已成功但流程已過期時仍保存歷史與音訊用量", async () => {
    const pasteDeferred = createDeferredPromise<void>();
    const baseHandler = createMockInvokeHandler();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "paste_text") return pasteDeferred.promise;
      return baseHandler(cmd);
    });

    const store = useVoiceFlowStore();
    await store.initialize();
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
        text: "測試轉錄",
        restoreClipboard: false,
      }),
    );

    triggerHotkeyEvent("escape:pressed");
    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => expect(store.status).toBe("recording"));
    pasteDeferred.resolvePromise();

    await vi.waitFor(() => {
      expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      expect(mockAddApiUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          apiType: "whisper",
          audioDurationMs: 2500,
        }),
      );
    });
    expect(store.status).toBe("recording");
    expect(
      mockInvoke.mock.calls.filter(
        (call) => call[0] === "start_quality_monitor",
      ),
    ).toHaveLength(0);
  });

  describe("ESC 攔截啟用旗標同步（set_hotkey_capture_active）", () => {
    it("[P1] 進入進行中狀態應通知 hook 啟用 ESC 攔截", async () => {
      vi.useFakeTimers();
      const store = useVoiceFlowStore();
      mockInvoke.mockClear();

      const activeStates = [
        "recording",
        "transcribing",
        "enhancing",
        "editing",
      ] as const;
      for (const s of activeStates) {
        store.transitionTo(s);
      }
      await Promise.resolve();

      const captureCalls = mockInvoke.mock.calls.filter(
        (call) => call[0] === "set_hotkey_capture_active",
      );
      expect(captureCalls.length).toBe(activeStates.length);
      expect(
        captureCalls.every(
          (call) => (call[1] as { active: boolean }).active === true,
        ),
      ).toBe(true);

      vi.useRealTimers();
    });

    it("[P1] 進入終態應通知 hook 停用 ESC 攔截", async () => {
      vi.useFakeTimers();
      const store = useVoiceFlowStore();
      mockInvoke.mockClear();

      const terminalStates = ["idle", "success", "error", "cancelled"] as const;
      for (const s of terminalStates) {
        store.transitionTo(s);
      }
      await Promise.resolve();

      const captureCalls = mockInvoke.mock.calls.filter(
        (call) => call[0] === "set_hotkey_capture_active",
      );
      expect(captureCalls.length).toBe(terminalStates.length);
      expect(
        captureCalls.every(
          (call) => (call[1] as { active: boolean }).active === false,
        ),
      ).toBe(true);

      vi.useRealTimers();
    });
  });

  describe("選取偵測三態（#24/#25 編輯模式判定）", () => {
    function withSelectionState(
      state: { kind: string; text: string | null },
      clipboardText: string | null = null,
    ) {
      const base = createMockInvokeHandler();
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "read_selection_state") return state;
        if (cmd === "read_selected_text") return clipboardText;
        return base(cmd, args);
      });
    }

    it("[P0] AX 回報 selection 應直接進編輯模式、不呼叫剪貼簿擷取", async () => {
      withSelectionState({ kind: "selection", text: "選取的文字" });
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(store.isEditMode).toBe(true);
      });

      expect(mockInvoke).not.toHaveBeenCalledWith("read_selected_text");
    });

    it("[P0] edit mode 不套用 final 簡轉繁", async () => {
      mockSettingsState.selectedLocale = "zh-TW";
      withSelectionState({ kind: "selection", text: "請改寫這段文字" });
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "read_selection_state") {
          return { kind: "selection", text: "請改寫這段文字" };
        }
        return createMockInvokeHandler({
          transcribeResult: {
            rawText: "翻譯成簡體中文",
            sentAudioDurationMs: 1400,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
            promptTokens: 41,
            completionTokens: 3,
            totalTokens: 44,
          },
        })(cmd, args);
      });
      mockEnhanceText.mockResolvedValueOnce({
        text: "请把会议改到星期五",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(store.isEditMode).toBe(true);
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "请把会议改到星期五",
          restoreClipboard: false,
        });
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.isEditMode).toBe(true);
      expect(saved.processedText).toBe("请把会议改到星期五");
      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledTimes(1);
      });
      expect(mockAddApiUsage.mock.calls[0][0]).toMatchObject({
        apiType: "whisper",
        audioDurationMs: 1400,
        promptTokens: 41,
        completionTokens: 3,
        totalTokens: 44,
      });
    });

    it("[P0] AX 回報 noSelection 應走一般聽寫、全程不模擬 Cmd+C", async () => {
      withSelectionState({ kind: "noSelection", text: null });
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "測試轉錄",
          restoreClipboard: false,
        });
      });

      expect(store.isEditMode).toBe(false);
      expect(mockInvoke).not.toHaveBeenCalledWith("read_selected_text");
    });

    it("[P1] 慢速 AX 在後備排程後才回 noSelection：不得被剪貼簿整行複製誤判成編輯模式（#24 race）", async () => {
      const axDeferred = createDeferredPromise<{
        kind: string;
        text: string | null;
      }>();
      const base = createMockInvokeHandler();
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "read_selection_state") return axDeferred.promise;
        // 編輯器「無選取時 Cmd+C 複製整行」→ 後備會撈回整行文字（bug 觸發源）
        if (cmd === "read_selected_text") return "整行被複製的內容";
        return base(cmd, args);
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      // 停止：AX 尚未落地 → stop 流程保守排程剪貼簿後備
      triggerHotkeyEvent("hotkey:released");
      // stop_recording 在後備排程之後才被呼叫：等它出現即代表後備已排程好，
      // 此時才讓 AX 落地權威 noSelection —— 精準命中「後備已排程 → AX 才回」的競態
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("stop_recording");
      });
      axDeferred.resolvePromise({ kind: "noSelection", text: null });

      // 一般聽寫結果應貼上，且全程不呼叫剪貼簿後備、不進編輯模式
      // （AX 權威否定壓過「整行複製」）
      await vi.waitFor(
        () => {
          expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
            text: "測試轉錄",
            restoreClipboard: false,
          });
        },
        { timeout: 3000 },
      );
      expect(store.isEditMode).toBe(false);
      expect(mockInvoke).not.toHaveBeenCalledWith("read_selected_text");
    });

    it("[P0] AX 回報 unavailable 應在停止錄音後走剪貼簿後備並進編輯模式", async () => {
      withSelectionState({ kind: "unavailable", text: null }, "後備選取的文字");
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      // 錄音開始階段不可有任何按鍵模擬（#25：按鍵還壓著）
      expect(mockInvoke).not.toHaveBeenCalledWith("read_selected_text");

      triggerHotkeyEvent("hotkey:released");
      // 後備有 250ms 等按鍵放開的延遲；轉錄先完成時模式判定必須等它
      await vi.waitFor(
        () => {
          expect(mockEnhanceText).toHaveBeenCalledWith(
            "後備選取的文字",
            expect.anything(),
            expect.anything(),
          );
        },
        { timeout: 3000 },
      );
      expect(mockInvoke).toHaveBeenCalledWith("read_selected_text");
    });
  });

  describe("簡→繁轉換整合（#39 · a2 端到端）", () => {
    const SIMPLIFIED = "请把会议改到星期五并通知所有人";
    const TRADITIONAL = "請把會議改到星期五並通知所有人";

    it("[P1] 轉譯語言為 zh-TW：Whisper 簡體輸出應在流程中轉繁體後再送 AI 整理", async () => {
      mockSettingsState.selectedTranscriptionLocale = "zh-TW";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: SIMPLIFIED,
            transcriptionDurationMs: 320,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      // 轉換發生在 enhance 之前：enhancer 應收到繁體版本（>10 字走 AI 整理）
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledWith(
          TRADITIONAL,
          expect.anything(),
          expect.anything(),
        );
      });
    });

    it("[P1] 轉譯語言非 zh-TW（zh-CN）：不轉換，簡體原樣送 AI 整理", async () => {
      mockSettingsState.selectedTranscriptionLocale = "zh-CN";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: SIMPLIFIED,
            transcriptionDurationMs: 320,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledWith(
          SIMPLIFIED,
          expect.anything(),
          expect.anything(),
        );
      });
    });
  });

  it("[P0] stop_recording 回報短時長時應顯示「錄音時間太短」並跳過轉錄", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        stopRecordingResult: { recordingDurationMs: 150 },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("voiceFlow.recordingTooShort");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "transcribe_audio",
      expect.anything(),
    );
  });

  it("[P0] API Key 缺失時應進入 error 且不執行轉錄", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    mockSettingsState.apiKey = "";
    triggerHotkeyEvent("hotkey:released");

    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("errors.apiKeyMissing");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "transcribe_audio",
      expect.anything(),
    );
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "error",
      message: "errors.apiKeyMissing",
    });
  });

  it("[P0] 空白轉錄結果時應回報「未偵測到語音」", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "",
          sentAudioDurationMs: 0,
          transcriptionDurationMs: 280,
          noSpeechProbability: 1.0,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("voiceFlow.noSpeechDetected");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "paste_text",
      expect.anything(),
    );
  });

  it("[P1] 空轉錄偵測使用 Whisper 原始結果，不被 beforeAI 規則繞過", async () => {
    mockReplacementState.rules = [
      {
        id: "before-empty",
        patterns: ["^\\s*$"],
        replacement: "被規則補出的文字",
        isRegex: true,
        timing: "beforeAI",
        enabled: true,
      },
    ];
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "   ",
          transcriptionDurationMs: 280,
          noSpeechProbability: 1.0,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("voiceFlow.noSpeechDetected");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "paste_text",
      expect.anything(),
    );
  });

  it("[P0] 高 noSpeechProbability 但有文字時應正常貼上（不攔截幻聽）", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "谢谢大家",
          transcriptionDurationMs: 280,
          noSpeechProbability: 0.95,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("paste_text", expect.anything());
    });

    expect(store.status).toBe("success");
  });

  it("[P0] 已知幻覺短語有文字時應正常貼上（讓使用者自行判斷）", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "谢谢大家",
          transcriptionDurationMs: 280,
          noSpeechProbability: 0.5,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("paste_text", expect.anything());
    });

    expect(store.status).toBe("success");
  });

  it("[P0] 正常語音應正常貼上", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "你好",
          transcriptionDurationMs: 280,
          noSpeechProbability: 0.05,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
        text: "你好",
        restoreClipboard: false,
      });
    });

    expect(store.status).toBe("success");
  });

  it("[P1] 純空白字串應視為空轉錄，觸發「未偵測到語音」", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: {
          rawText: "   ",
          transcriptionDurationMs: 280,
          noSpeechProbability: 0.8,
        },
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("voiceFlow.noSpeechDetected");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "paste_text",
      expect.anything(),
    );
  });

  it("[P0] 轉錄失敗時應回報中文錯誤訊息", async () => {
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeError: new Error("Transcription API error (500)"),
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    await vi.waitFor(() => {
      expect(store.status).toBe("error");
    });

    expect(store.message).toBe("errors.transcription.serviceUnavailable");
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "error",
      message: "errors.transcription.serviceUnavailable",
    });
  });

  it("[P0] 轉錄中再次觸發 HOTKEY_PRESSED 應被忽略（race condition 防護）", async () => {
    const deferredTranscription = createDeferredPromise<{
      rawText: string;
      transcriptionDurationMs: number;
      noSpeechProbability: number;
    }>();
    mockInvoke.mockImplementation(
      createMockInvokeHandler({
        transcribeResult: deferredTranscription.promise,
      }),
    );

    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:pressed");
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:released");
    triggerHotkeyEvent("hotkey:pressed");
    await Promise.resolve();

    const startRecordingCallCount = mockInvoke.mock.calls.filter(
      (call) => call[0] === "start_recording",
    ).length;
    expect(startRecordingCallCount).toBe(1);

    deferredTranscription.resolvePromise({
      rawText: "完成轉錄",
      transcriptionDurationMs: 100,
      noSpeechProbability: 0.01,
    });

    await vi.waitFor(() => {
      expect(store.status).toBe("success");
    });
  });

  it("[P1] HOTKEY_TOGGLED 應依 action 分別觸發 start 與 stop", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:toggled", { mode: "toggle", action: "start" });
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    triggerHotkeyEvent("hotkey:toggled", { mode: "toggle", action: "stop" });
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("stop_recording");
    });
  });

  it("[P0] HOTKEY_ERROR 應轉為 error 狀態並顯示中文 HUD 訊息", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:error", {
      error: "ACCESSIBILITY_DENIED",
      message: "CGEventTap creation failed",
    });

    expect(store.status).toBe("error");
    expect(store.message).toBe("errors.hotkey.default");
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "error",
      message: "errors.hotkey.default",
    });
  });

  it("[P0] HOTKEY_ERROR 為 accessibility_permission 時應開啟 main-window 並顯示權限訊息", async () => {
    const store = useVoiceFlowStore();
    await store.initialize();

    triggerHotkeyEvent("hotkey:error", {
      error: HOTKEY_ERROR_CODES.ACCESSIBILITY_PERMISSION,
      message: "CGEventTap creation failed. Grant Accessibility permission.",
    });
    await vi.waitFor(() => {
      expect(mockMainWindowSetFocus).toHaveBeenCalledTimes(1);
    });

    expect(mockWebviewWindowGetByLabel).toHaveBeenCalledWith("main-window");
    expect(mockMainWindowShow).toHaveBeenCalledTimes(1);
    expect(store.status).toBe("error");
    expect(store.message).toBe("errors.hotkey.accessibilityPermission");
  });

  it("[P1] success auto-hide 應廣播 idle 事件", async () => {
    vi.useFakeTimers();
    const store = useVoiceFlowStore();

    store.transitionTo("success", "voiceFlow.pasteSuccess");
    mockEmit.mockClear();

    vi.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(store.status).toBe("idle");
    expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
      status: "idle",
      message: "",
    });

    vi.useRealTimers();
  });

  it("[P0] cleanup 應清除 timer 並解除所有事件監聽", async () => {
    vi.useFakeTimers();
    const store = useVoiceFlowStore();
    await store.initialize();

    store.transitionTo("success", "voiceFlow.pasteSuccess");
    store.cleanup();
    vi.advanceTimersByTime(1000);

    expect(store.status).toBe("success");
    unlistenFunctionList.forEach((unlisten) => {
      expect(unlisten).toHaveBeenCalledTimes(1);
    });
    vi.useRealTimers();
  });

  // ==========================================================================
  // AI 文字整理 (Story 2.1)
  // ==========================================================================

  describe("AI 文字整理", () => {
    it("[P0] >= 10 字應走 AI 整理流程：recording → transcribing → enhancing → success", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後的書面語文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後的書面語文字",
          restoreClipboard: false,
        });
      });

      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.objectContaining({
          systemPrompt: "runtime-script-policy-prompt",
        }),
      );
      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccess");

      expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
        status: "enhancing",
        message: "voiceFlow.enhancing",
      });
      expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
        status: "success",
        message: "voiceFlow.pasteSuccess",
      });
    });

    it("[P0] 情境注入關閉時不應讀取游標文字或前景 App", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockSettingsState.contextInjectionEnabled = false;
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalled();
      });

      expect(mockInvoke).not.toHaveBeenCalledWith("read_focused_text_field");
      expect(mockInvoke).not.toHaveBeenCalledWith("get_foreground_app_name");
      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.not.objectContaining({
          contextText: expect.any(String),
          appName: expect.any(String),
        }),
      );
    });

    it("[P0] 情境注入開啟時應讀取游標文字與前景 App 並傳給 enhancer", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockSettingsState.contextInjectionEnabled = true;
      const baseHandler = createMockInvokeHandler({
        transcribeResult: {
          rawText: longText,
          transcriptionDurationMs: 400,
          noSpeechProbability: 0.01,
        },
      });
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "read_focused_text_field") return "Kubernetes Deployment";
        if (cmd === "get_foreground_app_name") return "Code";
        return baseHandler(cmd);
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledWith(
          longText,
          "test-api-key-123",
          expect.objectContaining({
            contextText: "Kubernetes Deployment",
            appName: "Code",
          }),
        );
      });
    });

    it("[P1] 情境讀取失敗時應靜默降級並仍送出 enhancer", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockSettingsState.contextInjectionEnabled = true;
      const baseHandler = createMockInvokeHandler({
        transcribeResult: {
          rawText: longText,
          transcriptionDurationMs: 400,
          noSpeechProbability: 0.01,
        },
      });
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "read_focused_text_field") throw new Error("AX timeout");
        if (cmd === "get_foreground_app_name") throw new Error("no window");
        return baseHandler(cmd);
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledWith(
          longText,
          "test-api-key-123",
          expect.not.objectContaining({
            contextText: expect.any(String),
            appName: expect.any(String),
          }),
        );
      });
      expect(store.status).toBe("success");
    });

    it("[P1] main AI 成功路徑套用 afterAI 並回寫 processedText", async () => {
      mockReplacementState.rules = [
        {
          id: "after-main-ai",
          patterns: ["整理後的書面語文字"],
          replacement: "整理後的最終文字",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後的書面語文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後的最終文字",
          restoreClipboard: false,
        });
      });
      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalled();
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.processedText).toBe("整理後的最終文字");
    });

    it.each([
      ["zh-TW", "請把會議改到星期五"],
      ["zh-CN", "请把会议改到星期五"],
      ["en", "请把会议改到星期五"],
      ["ja", "请把会议改到星期五"],
      ["ko", "请把会议改到星期五"],
    ])(
      "[P0] main AI 成功路徑 final output 只在有效語言 %s 為 zh-TW 時簡轉繁",
      async (locale, expectedText) => {
        mockSettingsState.selectedLocale = locale;
        const longText = "這是一段超過十個字的測試轉錄文字內容";
        mockInvoke.mockImplementation(
          createMockInvokeHandler({
            transcribeResult: {
              rawText: longText,
              transcriptionDurationMs: 400,
              noSpeechProbability: 0.01,
            },
          }),
        );
        mockEnhanceText.mockResolvedValueOnce({
          text: "请把会议改到星期五",
          usage: null,
        });

        const store = useVoiceFlowStore();
        await store.initialize();
        triggerHotkeyEvent("hotkey:pressed");
        await vi.waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
            deviceName: "",
          });
        });
        triggerHotkeyEvent("hotkey:released");

        await vi.waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
            text: expectedText,
            restoreClipboard: false,
          });
        });
        const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
        expect(saved.processedText).toBe(expectedText);
      },
    );

    it("[P0] afterAI 先匹配簡體 source pattern，且 replacement 結果不被 final 簡轉繁覆寫", async () => {
      mockSettingsState.selectedLocale = "zh-TW";
      mockReplacementState.rules = [
        {
          id: "after-main-ai-simplified",
          patterns: ["会议"],
          replacement: "请保持简体",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "请把会议改到星期五",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "請把请保持简体改到星期五",
          restoreClipboard: false,
        });
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.processedText).toBe("請把请保持简体改到星期五");
    });

    it("[P0] custom prompt mode 不套用 final 簡轉繁", async () => {
      mockSettingsState.selectedLocale = "zh-TW";
      mockSettingsState.promptMode = "custom";
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "请把会议改到星期五",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "请把会议改到星期五",
          restoreClipboard: false,
        });
      });
    });

    it("[P0] main AI 成功路徑以送出請求當下的 custom promptMode 決定 final conversion", async () => {
      mockSettingsState.selectedLocale = "zh-TW";
      mockSettingsState.promptMode = "custom";
      const enhanceDeferred = createDeferredPromise<{
        text: string;
        usage: null;
      }>();
      mockEnhanceText.mockReturnValueOnce(enhanceDeferred.promise);
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalled();
      });

      mockSettingsState.promptMode = "active";
      enhanceDeferred.resolvePromise({
        text: "请把会议改到星期五",
        usage: null,
      });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "请把会议改到星期五",
          restoreClipboard: false,
        });
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.processedText).toBe("请把会议改到星期五");
    });

    it("[P0] < 10 字應跳過 AI 整理，直接貼上原始文字", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文字",
          restoreClipboard: false,
        });
      });

      expect(mockEnhanceText).not.toHaveBeenCalled();
      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccess");

      const enhancingCalls = mockEmit.mock.calls.filter(
        (call: unknown[]) =>
          call[0] === "voice-flow:state-changed" &&
          (call[1] as { status: string }).status === "enhancing",
      );
      expect(enhancingCalls).toHaveLength(0);
    });

    it("[P1] main skip-AI 路徑套用 afterAI 並維持 rawText/charCount 一致", async () => {
      mockReplacementState.rules = [
        {
          id: "after-main-skip",
          patterns: ["短文字"],
          replacement: "短文",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文",
          restoreClipboard: false,
        });
      });
      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalled();
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.rawText).toBe("短文");
      expect(saved.charCount).toBe("短文".length);
    });

    it("[P0] AI 整理 timeout 應 fallback 貼原始文字並顯示「已貼上（未整理）」", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理逾時"));

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: longText,
          restoreClipboard: false,
        });
      });

      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccessUnenhanced");
    });

    it("[P0] AI 整理 API 錯誤應 fallback 貼原始文字並顯示「已貼上（未整理）」", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理失敗：500"));

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });

      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: longText,
          restoreClipboard: false,
        });
      });

      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccessUnenhanced");
      expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
        status: "success",
        message: "voiceFlow.pasteSuccessUnenhanced",
      });
    });

    it("[P0] Groq 429 fallback retains raw text, reports rate-limit feedback and a total deadline", async () => {
      const rawText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(createMockInvokeHandler({
        transcribeResult: { rawText, transcriptionDurationMs: 400, noSpeechProbability: 0.01 },
      }));
      const { EnhancerApiError } = await import("../../src/lib/enhancer");
      mockEnhanceText.mockRejectedValueOnce(new EnhancerApiError(429, "Too Many Requests", ""));
      const store = useVoiceFlowStore();
      await store.initialize();
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("start_recording", { deviceName: "" }));
      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
        "paste_text", { text: rawText, restoreClipboard: false },
      ));
      expect(store.status).toBe("error");
      expect(store.message).toBe("voiceFlow.pasteSuccessRateLimited");
      expect(mockEmit).toHaveBeenCalledWith("voice-flow:state-changed", {
        status: "error",
        message: "voiceFlow.pasteSuccessRateLimited",
      });
      expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 6000);
      expect(mockEnhanceText).toHaveBeenCalledWith(
        rawText,
        expect.any(String),
        expect.objectContaining({ deadlineAtMs: expect.any(Number) }),
      );
    });

    it("[P0] output length fallback pastes raw text and shows the output-limit warning for six seconds", async () => {
      const rawText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(createMockInvokeHandler({
        transcribeResult: { rawText, transcriptionDurationMs: 400, noSpeechProbability: 0.01 },
      }));
      const { EnhancerEmptyOutputError } = await import("../../src/lib/enhancer");
      mockEnhanceText.mockRejectedValueOnce(new EnhancerEmptyOutputError("length"));
      const store = useVoiceFlowStore();
      await store.initialize();
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("start_recording", { deviceName: "" }));
      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
        "paste_text", { text: rawText, restoreClipboard: false },
      ));
      expect(store.status).toBe("error");
      expect(store.message).toBe("voiceFlow.pasteSuccessOutputLimited");
      expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 6000);
    });

    it("[P1] unrelated empty output keeps the existing success message", async () => {
      const rawText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(createMockInvokeHandler({
        transcribeResult: { rawText, transcriptionDurationMs: 400, noSpeechProbability: 0.01 },
      }));
      const { EnhancerEmptyOutputError } = await import("../../src/lib/enhancer");
      mockEnhanceText.mockRejectedValueOnce(new EnhancerEmptyOutputError("content_filter"));
      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("start_recording", { deviceName: "" }));
      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
        "paste_text", { text: rawText, restoreClipboard: false },
      ));
      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccessNoOutput");
    });

    it("[P1] main fallback 路徑套用 afterAI 並維持 rawText/charCount 一致", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      const replaced = "這是一段超過十個字的測試轉錄最終內容";
      mockReplacementState.rules = [
        {
          id: "after-main-fallback",
          patterns: ["文字內容"],
          replacement: "最終內容",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理失敗：500"));

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: replaced,
          restoreClipboard: false,
        });
      });
      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalled();
      });
      const saved = mockAddTranscription.mock.calls.at(-1)?.[0];
      expect(saved.rawText).toBe(replaced);
      expect(saved.charCount).toBe(replaced.length);
    });

    it("[P0] 恰好 10 字應走 AI 整理流程", async () => {
      const exactTenChars = "一二三四五六七八九十";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: exactTenChars,
            transcriptionDurationMs: 300,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後十個字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後十個字",
          restoreClipboard: false,
        });
      });

      expect(mockEnhanceText).toHaveBeenCalledTimes(1);
    });

    it("[P0] 9 字應跳過 AI 整理", async () => {
      const nineChars = "一二三四五六七八九";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: nineChars,
            transcriptionDurationMs: 300,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: nineChars,
          restoreClipboard: false,
        });
      });

      expect(mockEnhanceText).not.toHaveBeenCalled();
    });

    it("[P0] 門檻停用時，短文字仍走 AI 整理", async () => {
      mockSettingsState.isEnhancementThresholdEnabled = false;
      const shortText = "這是短文字測試";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: shortText,
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "這是 AI 整理過的短文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "這是 AI 整理過的短文字",
          restoreClipboard: false,
        });
      });

      expect(mockEnhanceText).toHaveBeenCalledTimes(1);
    });

    // ========================================================================
    // Story 2.2: Prompt 自訂與上下文注入
    // ========================================================================

    it("[P0] AI 整理應傳遞 systemPrompt 參數", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledTimes(1);
      });

      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.objectContaining({
          systemPrompt: "runtime-script-policy-prompt",
        }),
      );
    });

    it("[P0] AI 整理應注入詞彙清單", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後文字",
        usage: null,
      });

      mockVocabularyState.termList = [
        {
          id: "1",
          term: "TypeScript",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
        {
          id: "2",
          term: "Vue.js",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
      ];
      mockVocabularyState.getTopTermListByWeight.mockResolvedValue([
        "TypeScript",
        "Vue.js",
      ]);

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledTimes(1);
      });

      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.objectContaining({
          vocabularyTermList: ["TypeScript", "Vue.js"],
        }),
      );
    });

    it("[P0] 空詞彙清單不應傳遞 vocabularyTermList (Story 2.2)", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後文字",
        usage: null,
      });

      mockVocabularyState.termList = [];

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledTimes(1);
      });

      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.objectContaining({
          vocabularyTermList: undefined,
        }),
      );
    });
  });

  // ==========================================================================
  // 詞彙注入 Whisper (Story 3.2)
  // ==========================================================================

  describe("詞彙注入 Whisper", () => {
    it("[P0] 有詞彙時應將詞彙清單傳入 transcribe_audio", async () => {
      mockVocabularyState.termList = [
        {
          id: "1",
          term: "TypeScript",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
        {
          id: "2",
          term: "Tauri",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
      ];
      mockVocabularyState.getTopTermListByWeight.mockResolvedValue([
        "TypeScript",
        "Tauri",
      ]);

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "transcribe_audio",
          expect.anything(),
        );
      });

      expect(mockVocabularyState.getTopTermListByWeight).toHaveBeenCalledWith(
        50,
      );
      expect(mockInvoke).toHaveBeenCalledWith("transcribe_audio", {
        apiKey: "test-api-key-123",
        vocabularyTermList: ["TypeScript", "Tauri"],
        modelId: "whisper-large-v3",
        language: "zh",
        provider: "groq",
        endpoint: null,
        deployment: null,
        apiVersion: null,
        authMode: null,
        candidateLocales: null,
        transcribeStyle: null,
      });
    });

    it("[P0] 空詞彙時應傳 null 給 transcribe_audio", async () => {
      mockVocabularyState.termList = [];

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "transcribe_audio",
          expect.anything(),
        );
      });

      expect(mockInvoke).toHaveBeenCalledWith("transcribe_audio", {
        apiKey: "test-api-key-123",
        vocabularyTermList: null,
        modelId: "whisper-large-v3",
        language: "zh",
        provider: "groq",
        endpoint: null,
        deployment: null,
        apiVersion: null,
        authMode: null,
        candidateLocales: null,
        transcribeStyle: null,
      });
    });

    it("[P0] 詞彙清單應同時傳給 transcriber 和 enhancer", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後文字",
        usage: null,
      });

      mockVocabularyState.termList = [
        {
          id: "1",
          term: "Pinia",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
        {
          id: "2",
          term: "Vitest",
          weight: 1,
          source: "manual",
          createdAt: "2026-01-01",
        },
      ];
      mockVocabularyState.getTopTermListByWeight.mockResolvedValue([
        "Pinia",
        "Vitest",
      ]);

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledTimes(1);
      });

      // transcriber 收到詞彙
      expect(mockInvoke).toHaveBeenCalledWith("transcribe_audio", {
        apiKey: "test-api-key-123",
        vocabularyTermList: ["Pinia", "Vitest"],
        modelId: "whisper-large-v3",
        language: "zh",
        provider: "groq",
        endpoint: null,
        deployment: null,
        apiVersion: null,
        authMode: null,
        candidateLocales: null,
        transcribeStyle: null,
      });

      // enhancer 也收到詞彙
      expect(mockEnhanceText).toHaveBeenCalledWith(
        longText,
        "test-api-key-123",
        expect.objectContaining({
          vocabularyTermList: ["Pinia", "Vitest"],
          modelId: "qwen/qwen3.6-27b",
        }),
      );
    });

    it.each([
      { modelId: "mai-transcribe-2.5", maxVocabularyTerms: 10_000 },
      { modelId: "mai-transcribe-2", maxVocabularyTerms: 200 },
    ])(
      "[P0] MAI $modelId 應以模型上限查詞並將整理詞彙截斷為 50",
      async ({ modelId, maxVocabularyTerms }) => {
        const longText = "這是一段足以觸發 AI 整理的完整轉錄文字";
        const terms = Array.from(
          { length: maxVocabularyTerms },
          (_, index) => `term-${index}`,
        );
        mockSettingsState.whisperProviderId = "mai";
        mockSettingsState.selectedWhisperModelId = modelId;
        mockVocabularyState.getTopTermListByWeight.mockResolvedValue(terms);
        mockInvoke.mockImplementation(
          createMockInvokeHandler({
            transcribeResult: {
              rawText: longText,
              transcriptionDurationMs: 400,
              noSpeechProbability: 0.01,
            },
          }),
        );

        const store = useVoiceFlowStore();
        await store.initialize();
        triggerHotkeyEvent("hotkey:pressed");
        await vi.waitFor(() => expect(store.status).toBe("recording"));
        triggerHotkeyEvent("hotkey:released");
        await vi.waitFor(() => expect(mockEnhanceText).toHaveBeenCalled());

        expect(
          mockVocabularyState.getTopTermListByWeight,
        ).toHaveBeenCalledWith(maxVocabularyTerms);
        expect(terms.length).toBeGreaterThan(50);
        expect(mockInvoke).toHaveBeenCalledWith(
          "transcribe_audio",
          expect.objectContaining({
            vocabularyTermList: terms,
            modelId,
            provider: "mai",
          }),
        );
        expect(mockEnhanceText).toHaveBeenCalledWith(
          longText,
          "test-api-key-123",
          expect.objectContaining({
            vocabularyTermList: terms.slice(0, 50),
          }),
        );
      },
    );
  });

  // ==========================================================================
  // 貼上後品質監控 (Story 2.3)
  // ==========================================================================

  describe("貼上後品質監控", () => {
    it("[P0] AI 整理成功貼上後應呼叫 start_quality_monitor", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後的書面語文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後的書面語文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_quality_monitor");
      });
    });

    it("[P0] AI 整理失敗 fallback 後仍應啟動品質監控", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理逾時"));

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: longText,
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_quality_monitor");
      });
    });

    it("[P0] 跳過 AI 直接貼上後應呼叫 start_quality_monitor", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_quality_monitor");
      });
    });

    it("[P0] 收到 quality-monitor:result 事件應更新 lastWasModified", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      expect(store.lastWasModified).toBeNull();

      triggerHotkeyEvent("quality-monitor:result", { wasModified: true });
      expect(store.lastWasModified).toBe(true);

      triggerHotkeyEvent("quality-monitor:result", { wasModified: false });
      expect(store.lastWasModified).toBe(false);
    });

    it("[P0] 開始錄音時應重置 lastWasModified 為 null", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      // 先模擬收到品質監控結果
      triggerHotkeyEvent("quality-monitor:result", { wasModified: true });
      expect(store.lastWasModified).toBe(true);

      // 開始新一輪錄音
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      expect(store.lastWasModified).toBeNull();
    });

    it("[P0] initialize 應註冊 quality-monitor:result 事件監聽", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      expect(mockListen).toHaveBeenCalledWith(
        "quality-monitor:result",
        expect.any(Function),
      );
    });

    it("[P0] 轉錄失敗時不應呼叫 start_quality_monitor", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeError: new Error("Transcription API error (500)"),
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });

      expect(mockInvoke).not.toHaveBeenCalledWith("start_quality_monitor");
    });
  });

  // ==========================================================================
  // 轉錄記錄自動儲存 (Story 4.1)
  // ==========================================================================

  describe("轉錄記錄自動儲存", () => {
    it("[P0] AI 整理成功路徑應呼叫 addTranscription（wasEnhanced=true, processedText 有值）", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後的書面語文字",
        usage: null,
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後的書面語文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      });

      const record = mockAddTranscription.mock.calls[0][0];
      expect(record.rawText).toBe(longText);
      expect(record.processedText).toBe("整理後的書面語文字");
      expect(record.wasEnhanced).toBe(true);
      expect(record.enhancementDurationMs).toBeGreaterThanOrEqual(0);
      expect(record.charCount).toBe(longText.length);
      expect(record.triggerMode).toBe("hold");
      expect(record.wasModified).toBeNull();
      expect(record.id).toBeTruthy();
      expect(record.timestamp).toBeGreaterThan(0);
    });

    it("[P0] AI 整理失敗路徑應呼叫 addTranscription（wasEnhanced=false, processedText=null, enhancementDurationMs 有值）", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理逾時"));

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: longText,
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      });

      const record = mockAddTranscription.mock.calls[0][0];
      expect(record.rawText).toBe(longText);
      expect(record.processedText).toBeNull();
      expect(record.wasEnhanced).toBe(false);
      expect(record.enhancementDurationMs).toBeGreaterThanOrEqual(0);
      expect(record.charCount).toBe(longText.length);
      expect(record.wasModified).toBeNull();
    });

    it("[P0] 跳過 AI 路徑應呼叫 addTranscription（wasEnhanced=false, processedText=null, enhancementDurationMs=null）", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      });

      const record = mockAddTranscription.mock.calls[0][0];
      expect(record.rawText).toBe("短文字");
      expect(record.processedText).toBeNull();
      expect(record.wasEnhanced).toBe(false);
      expect(record.enhancementDurationMs).toBeNull();
      expect(record.charCount).toBe("短文字".length);
      expect(record.wasModified).toBeNull();
    });

    it("[P0] AC2: 轉錄 API 失敗時應寫入 failed 記錄（有 audioFilePath）", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeError: new Error("Transcription API error (500)"),
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });

      // AC2: API 錯誤時仍寫入 failed 記錄（audioFilePath 非 null）
      expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      const record = mockAddTranscription.mock.calls[0][0];
      expect(record.status).toBe("failed");
      expect(record.audioFilePath).toBe("/mock/recordings/test.wav");
      expect(record.rawText).toBe("");
    });

    it("[P0] 空白轉錄結果應寫入 failed 記錄", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "",
            transcriptionDurationMs: 280,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });

      // AC2: 空轉錄仍寫入 failed 記錄
      expect(mockAddTranscription).toHaveBeenCalledTimes(1);
      const record = mockAddTranscription.mock.calls[0][0];
      expect(record.status).toBe("failed");
      expect(record.rawText).toBe("");
      expect(mockAddApiUsage).not.toHaveBeenCalled();
    });

    it("[P0] addTranscription 失敗不應影響主流程（fire-and-forget）", async () => {
      mockAddTranscription.mockRejectedValueOnce(
        new Error("SQLite write failed"),
      );
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文字",
          restoreClipboard: false,
        });
      });

      // 主流程仍然成功
      expect(store.status).toBe("success");
      expect(mockAddTranscription).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================================================
  // API Usage 記錄 (saveApiUsageRecordList)
  // ==========================================================================

  describe("API Usage 記錄", () => {
    it("[P0] Whisper 用量應使用送出時長、歷史保留原始錄音時長", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            sentAudioDurationMs: 1234.4,
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledTimes(1);
      });

      expect(mockAddTranscription.mock.calls[0][0].recordingDurationMs).toBe(
        2500,
      );
      expect(mockAddApiUsage.mock.calls[0][0]).toMatchObject({
        apiType: "whisper",
        audioDurationMs: 1234,
      });
    });

    it("[P0] 跳過 AI 路徑應只呼叫 addApiUsage 一次（Whisper）", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "短文字",
            transcriptionDurationMs: 200,
            noSpeechProbability: 0.01,
          },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "短文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledTimes(1);
      });

      const whisperRecord = mockAddApiUsage.mock.calls[0][0];
      expect(whisperRecord.apiType).toBe("whisper");
      expect(whisperRecord.model).toBe("whisper-large-v3");
      expect(whisperRecord.audioDurationMs).toBeGreaterThanOrEqual(0);
      expect(whisperRecord.estimatedCostCeiling).toBe(0.000308);
    });

    it("[P0] AI 整理成功應呼叫 addApiUsage 兩次（Whisper + Chat）", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "整理後的書面語文字",
        usage: {
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          promptTimeMs: 200,
          completionTimeMs: 300,
          totalTimeMs: 500,
        },
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "整理後的書面語文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledTimes(2);
      });

      const whisperRecord = mockAddApiUsage.mock.calls[0][0];
      expect(whisperRecord.apiType).toBe("whisper");

      const chatRecord = mockAddApiUsage.mock.calls[1][0];
      expect(chatRecord.apiType).toBe("chat");
      expect(chatRecord.model).toBe("qwen/qwen3.6-27b");
      expect(chatRecord.promptTokens).toBe(100);
      expect(chatRecord.completionTokens).toBe(50);
      expect(chatRecord.totalTokens).toBe(150);
      expect(chatRecord.estimatedCostCeiling).toBe(0.000118);
    });

    it("[P0] AI 整理失敗 fallback 應只呼叫 addApiUsage 一次（Whisper）", async () => {
      const longText = "這是一段超過十個字的測試轉錄文字內容";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: longText,
            transcriptionDurationMs: 400,
            noSpeechProbability: 0.01,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理逾時"));

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: longText,
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledTimes(1);
      });

      const whisperRecord = mockAddApiUsage.mock.calls[0][0];
      expect(whisperRecord.apiType).toBe("whisper");
    });
  });

  // ==========================================================================
  // 重送轉錄 (Story 4.5)
  // ==========================================================================

  describe("重送轉錄", () => {
    async function setupFailedTranscription(
      store: ReturnType<typeof useVoiceFlowStore>,
    ) {
      // 模擬空轉錄結果觸發失敗
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeResult: {
            rawText: "",
            transcriptionDurationMs: 280,
            noSpeechProbability: 0.95,
          },
        }),
      );

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });
    }

    it("[P0] 空轉錄失敗後 canRetry 應為 true", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);

      expect(store.canRetry).toBe(true);
    });

    it("[P0] 重送成功應呼叫 retranscribe_from_file、paste_text，並更新 DB", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);
      mockVocabularyState.getTopTermListByWeight.mockClear();
      mockReplacementState.rules = [
        {
          id: "after-retry-skip",
          patterns: ["重送成功的文字"],
          replacement: "重送成功的最終文字",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];

      // 重新設定 mock 讓重送成功
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText: "重送成功的文字",
            transcriptionDurationMs: 350,
            noSpeechProbability: 0.02,
          },
        }),
      );

      await store.handleRetryTranscription();

      expect(mockInvoke).toHaveBeenCalledWith(
        "retranscribe_from_file",
        expect.objectContaining({
          filePath: "/mock/recordings/test.wav",
          apiKey: "test-api-key-123",
        }),
      );
      expect(mockVocabularyState.getTopTermListByWeight).toHaveBeenCalledWith(
        50,
      );

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "重送成功的最終文字",
          restoreClipboard: false,
        });
      });

      expect(store.status).toBe("success");
      expect(store.canRetry).toBe(false);

      // DB 應被 UPDATE
      await vi.waitFor(() => {
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1);
      });
      const updateParams =
        mockUpdateTranscriptionOnRetrySuccess.mock.calls[0][0];
      expect(updateParams.rawText).toBe("重送成功的最終文字");
      expect(updateParams.processedText).toBeNull();
      expect(updateParams.charCount).toBe("重送成功的最終文字".length);
    });

    it.each([
      { modelId: "mai-transcribe-2.5", maxVocabularyTerms: 10_000 },
      { modelId: "mai-transcribe-2", maxVocabularyTerms: 200 },
    ])(
      "[P0] MAI $modelId 重送應以模型上限查詞並將整理詞彙截斷為 50",
      async ({ modelId, maxVocabularyTerms }) => {
        const store = useVoiceFlowStore();
        await store.initialize();
        await setupFailedTranscription(store);

        const terms = Array.from(
          { length: maxVocabularyTerms },
          (_, index) => `retry-term-${index}`,
        );
        mockSettingsState.whisperProviderId = "mai";
        mockSettingsState.selectedWhisperModelId = modelId;
        mockVocabularyState.getTopTermListByWeight
          .mockClear()
          .mockResolvedValue(terms);
        mockInvoke.mockClear().mockImplementation(
          createMockInvokeHandler({
            retranscribeResult: {
              rawText: "這是一段足以在重送後觸發 AI 整理的完整文字",
              transcriptionDurationMs: 350,
              noSpeechProbability: 0.02,
            },
          }),
        );

        await store.handleRetryTranscription();
        await vi.waitFor(() => expect(mockEnhanceText).toHaveBeenCalled());

        expect(
          mockVocabularyState.getTopTermListByWeight,
        ).toHaveBeenCalledWith(maxVocabularyTerms);
        expect(terms.length).toBeGreaterThan(50);
        expect(mockInvoke).toHaveBeenCalledWith(
          "retranscribe_from_file",
          expect.objectContaining({
            vocabularyTermList: terms,
            modelId,
            provider: "mai",
          }),
        );
        expect(mockEnhanceText).toHaveBeenCalledWith(
          "這是一段足以在重送後觸發 AI 整理的完整文字",
          "test-api-key-123",
          expect.objectContaining({
            vocabularyTermList: terms.slice(0, 50),
          }),
        );
      },
    );

    it("[P1] 重送時原文達整理門檻應走 enhanceWithAnomalyGuard、貼整理後文字、wasEnhanced=true（a5 piece B）", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);
      mockReplacementState.rules = [
        {
          id: "after-retry-ai",
          patterns: ["AI 整理後的書面語文字"],
          replacement: "AI 整理後的最終文字",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];

      // 原文 >= enhancementThresholdCharCount(10) → 重送走 AI 整理（含長度守衛）
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText: "這是一段夠長需要整理的重送逐字稿內容",
            transcriptionDurationMs: 350,
            noSpeechProbability: 0.02,
          },
        }),
      );

      await store.handleRetryTranscription();

      // 非異常 → enhanceWithAnomalyGuard 回整理後文字，貼上該文字
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "AI 整理後的最終文字",
          restoreClipboard: false,
        });
      });

      await vi.waitFor(() => {
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1);
      });
      const updateParams =
        mockUpdateTranscriptionOnRetrySuccess.mock.calls[0][0];
      expect(updateParams.processedText).toBe("AI 整理後的最終文字");
      expect(updateParams.wasEnhanced).toBe(true);
    });

    it("[P0] 重送 AI 成功路徑在 zh-TW final output 簡轉繁後貼上並更新歷史", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);
      mockSettingsState.selectedLocale = "zh-TW";
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText: "這是一段夠長需要整理的重送逐字稿內容",
            transcriptionDurationMs: 350,
            noSpeechProbability: 0.02,
          },
        }),
      );
      mockEnhanceText.mockResolvedValueOnce({
        text: "请把会议改到星期五",
        usage: null,
      });

      await store.handleRetryTranscription();

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "請把會議改到星期五",
          restoreClipboard: false,
        });
      });
      await vi.waitFor(() => {
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1);
      });
      const updateParams =
        mockUpdateTranscriptionOnRetrySuccess.mock.calls[0][0];
      expect(updateParams.processedText).toBe("請把會議改到星期五");
      expect(updateParams.wasEnhanced).toBe(true);
    });

    it("[P0] 重送 AI 成功路徑以送出請求當下的 locale/promptMode 決定 final conversion", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);
      mockSettingsState.selectedLocale = "zh-CN";
      mockSettingsState.promptMode = "active";
      const enhanceDeferred = createDeferredPromise<{
        text: string;
        usage: null;
      }>();
      mockEnhanceText.mockReturnValueOnce(enhanceDeferred.promise);
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText: "這是一段夠長需要整理的重送逐字稿內容",
            transcriptionDurationMs: 350,
            noSpeechProbability: 0.02,
          },
        }),
      );

      const retryPromise = store.handleRetryTranscription();
      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalled();
      });

      mockSettingsState.selectedLocale = "zh-TW";
      enhanceDeferred.resolvePromise({
        text: "请把会议改到星期五",
        usage: null,
      });
      await retryPromise;

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "请把会议改到星期五",
          restoreClipboard: false,
        });
      });
      const updateParams =
        mockUpdateTranscriptionOnRetrySuccess.mock.calls[0][0];
      expect(updateParams.processedText).toBe("请把会议改到星期五");
    });

    it("[P1] 重送 AI 整理前若情境注入開啟，應傳入 contextText 與 appName", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);

      mockSettingsState.contextInjectionEnabled = true;
      const retryText = "這是一段夠長需要整理的重送逐字稿內容";
      const baseHandler = createMockInvokeHandler({
        retranscribeResult: {
          rawText: retryText,
          transcriptionDurationMs: 350,
          noSpeechProbability: 0.02,
        },
      });
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "read_focused_text_field") return "Kubernetes Service";
        if (cmd === "get_foreground_app_name") return "Terminal";
        return baseHandler(cmd);
      });

      await store.handleRetryTranscription();

      await vi.waitFor(() => {
        expect(mockEnhanceText).toHaveBeenCalledWith(
          retryText,
          "test-api-key-123",
          expect.objectContaining({
            contextText: "Kubernetes Service",
            appName: "Terminal",
          }),
        );
      });
    });

    it("[P1] 重送 fallback 路徑套用 afterAI 並用最終文字更新 rawText/charCount", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);
      const rawText = "這是一段夠長需要整理的重送逐字稿內容";
      const replaced = "這是一段夠長需要整理的重送最終稿內容";
      mockReplacementState.rules = [
        {
          id: "after-retry-fallback",
          patterns: ["逐字稿"],
          replacement: "最終稿",
          isRegex: false,
          timing: "afterAI",
          enabled: true,
        },
      ];
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText,
            transcriptionDurationMs: 350,
            noSpeechProbability: 0.02,
          },
        }),
      );
      mockEnhanceText.mockRejectedValueOnce(new Error("AI 整理失敗"));

      await store.handleRetryTranscription();

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: replaced,
          restoreClipboard: false,
        });
      });
      await vi.waitFor(() => {
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1);
      });
      const updateParams =
        mockUpdateTranscriptionOnRetrySuccess.mock.calls[0][0];
      expect(updateParams.rawText).toBe(replaced);
      expect(updateParams.processedText).toBeNull();
      expect(updateParams.charCount).toBe(replaced.length);
      expect(store.status).toBe("success");
      expect(store.message).toBe("voiceFlow.pasteSuccessUnenhanced");
    });

    it("[P0] retry output length fallback pastes raw text and shows the output-limit warning", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();
      await setupFailedTranscription(store);
      const rawText = "這是一段夠長需要整理的重送逐字稿內容";
      mockInvoke.mockImplementation(createMockInvokeHandler({
        retranscribeResult: {
          rawText, transcriptionDurationMs: 350, noSpeechProbability: 0.02,
        },
      }));
      const { EnhancerEmptyOutputError } = await import("../../src/lib/enhancer");
      mockEnhanceText.mockRejectedValueOnce(new EnhancerEmptyOutputError("length"));
      const timerSpy = vi.spyOn(globalThis, "setTimeout");

      await store.handleRetryTranscription();

      expect(mockInvoke).toHaveBeenCalledWith(
        "paste_text", { text: rawText, restoreClipboard: false },
      );
      expect(store.status).toBe("error");
      expect(store.message).toBe("voiceFlow.pasteSuccessOutputLimited");
      expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 6000);
      await vi.waitFor(() =>
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1));
    });

    it("[P0] 重送貼上途中收到 ESC 取消仍保留歷史更新與用量寫入", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();
      await setupFailedTranscription(store);
      const rawText = "短句";
      mockSettingsState.isEnhancementThresholdEnabled = true;
      mockSettingsState.enhancementThresholdCharCount = 10;
      const pasteDeferred = createDeferredPromise<undefined>();
      const baseHandler = createMockInvokeHandler({
        retranscribeResult: {
          rawText,
          sentAudioDurationMs: 1800,
          transcriptionDurationMs: 250,
          noSpeechProbability: 0.01,
        },
      });
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "paste_text") return pasteDeferred.promise;
        return baseHandler(cmd);
      });

      const retryPromise = store.handleRetryTranscription();
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: rawText,
          restoreClipboard: false,
        });
      });

      // 貼上進行中觸發 ESC（推進世代），但 paste_text 已完成貼字
      triggerHotkeyEvent("escape:pressed");
      pasteDeferred.resolvePromise(undefined);
      await retryPromise;

      await vi.waitFor(() => {
        expect(mockUpdateTranscriptionOnRetrySuccess).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => {
        expect(mockAddApiUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            apiType: "whisper",
            audioDurationMs: 1800,
          }),
        );
      });
    });

    it("[P0] 重送失敗（空轉錄）不再提供重送按鈕", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);

      // 重送也回傳空白
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeResult: {
            rawText: "",
            transcriptionDurationMs: 300,
            noSpeechProbability: 0.98,
          },
        }),
      );

      await store.handleRetryTranscription();

      expect(store.status).toBe("error");
      expect(store.message).toBe("voiceFlow.retryFailed");
      expect(store.canRetry).toBe(false);
    });

    it("[P0] 錄音太短不啟用重送", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          stopRecordingResult: { recordingDurationMs: 100 },
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });

      expect(store.canRetry).toBe(false);
    });

    it("[P0] canRetry 在非 error 狀態下應為 false", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      // idle 狀態
      expect(store.canRetry).toBe(false);

      // recording 狀態
      store.transitionTo("recording");
      expect(store.canRetry).toBe(false);
    });

    it("[P0] 新錄音開始時應重置重送狀態", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);

      // 重新設定 mock 讓新錄音正常
      mockInvoke.mockImplementation(createMockInvokeHandler());

      // 開始新錄音
      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(store.status).toBe("recording");
      });

      // canRetry 應被重置
      expect(store.canRetry).toBe(false);
    });

    it("[P0] API 錯誤失敗後 canRetry 應為 true", async () => {
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          transcribeError: new Error("Transcription API error (500)"),
        }),
      );

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(store.status).toBe("error");
      });

      expect(store.canRetry).toBe(true);
    });

    it("[P0] 重送 API 錯誤不再提供重送按鈕", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      await setupFailedTranscription(store);
      expect(store.canRetry).toBe(true);

      // 重送也拋出錯誤
      mockInvoke.mockImplementation(
        createMockInvokeHandler({
          retranscribeError: new Error("Transcription API error (503)"),
        }),
      );

      await store.handleRetryTranscription();

      expect(store.status).toBe("error");
      expect(store.message).toBe("voiceFlow.retryFailed");
      expect(store.canRetry).toBe(false);
    });
  });

  describe("音效回饋", () => {
    it("開始錄音時應呼叫 play_start_sound", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      expect(mockInvoke).toHaveBeenCalledWith("play_start_sound");
    });

    it("結束錄音時應呼叫 play_stop_sound", async () => {
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("play_stop_sound");
      });

      // 等到終態才結束：handleStopRecording 是 fire-and-forget，測試若在
      // play_stop_sound / paste_text 一出現就返回，後段會在 afterEach 之後才跑到
      // transitionTo("success")，屆時排下的 autoHideTimer 已無人可清，
      // 1.4 秒後便以 hideHud() 的形式落進別的測試。
      await vi.waitFor(() => {
        expect(store.status).toBe("success");
      });
    });

    it("play_start_sound 失敗不應影響錄音流程", async () => {
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "play_start_sound")
          throw new Error("sound playback failed");
        return createMockInvokeHandler()(cmd);
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(store.status).toBe("recording");
      });

      expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
        deviceName: "",
      });
    });

    it("play_stop_sound 失敗不應影響轉錄流程", async () => {
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "play_stop_sound") throw new Error("sound playback failed");
        return createMockInvokeHandler()(cmd);
      });

      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "測試轉錄",
          restoreClipboard: false,
        });
      });

      // 選取偵測後備（250ms）拉長了貼上→success 的時序，改用 waitFor 斷言終態
      await vi.waitFor(() => {
        expect(store.status).toBe("success");
      });
    });

    it("音效停用時不應呼叫 play_start_sound", async () => {
      mockSettingsState.isSoundEffectsEnabled = false;
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("play_start_sound");
    });

    it("音效停用時不應呼叫 play_stop_sound", async () => {
      mockSettingsState.isSoundEffectsEnabled = false;
      const store = useVoiceFlowStore();
      await store.initialize();

      triggerHotkeyEvent("hotkey:pressed");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("start_recording", {
          deviceName: "",
        });
      });

      triggerHotkeyEvent("hotkey:released");
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("paste_text", {
          text: "測試轉錄",
          restoreClipboard: false,
        });
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("play_stop_sound");

      // 等到終態才結束：handleStopRecording 是 fire-and-forget，測試若在
      // play_stop_sound / paste_text 一出現就返回，後段會在 afterEach 之後才跑到
      // transitionTo("success")，屆時排下的 autoHideTimer 已無人可清，
      // 1.4 秒後便以 hideHud() 的形式落進別的測試。
      await vi.waitFor(() => {
        expect(store.status).toBe("success");
      });
    });
  });

  describe("HUD 視窗生命週期（set_hud_visibility）", () => {
    function hudVisibilityCallList() {
      return mockInvoke.mock.calls.filter(
        (call) => call[0] === "set_hud_visibility",
      );
    }

    it("[P0] showHud 應只透過 set_hud_visibility command 顯示，且維持 click-through", async () => {
      const store = useVoiceFlowStore();

      store.transitionTo("recording", "voiceFlow.recording");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("set_hud_visibility", {
          visible: true,
          clickThrough: true,
        });
      });
    });

    it("[P0] showHud 不得再直接呼叫視窗 show / setIgnoreCursorEvents 或舊 ensure_hud_visible", async () => {
      const store = useVoiceFlowStore();

      store.transitionTo("recording", "voiceFlow.recording");

      await vi.waitFor(() => {
        expect(hudVisibilityCallList().length).toBeGreaterThan(0);
      });

      expect(mockHudShow).not.toHaveBeenCalled();
      expect(mockHudSetIgnoreCursorEvents).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "ensure_hud_visible",
        expect.anything(),
      );
      expect(
        mockInvoke.mock.calls.some((call) => call[0] === "ensure_hud_visible"),
      ).toBe(false);
    });

    it("[P0] error 狀態應以 clickThrough=false 顯示，retry 才可點擊", async () => {
      const store = useVoiceFlowStore();

      store.transitionTo("error", "voiceFlow.error");

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("set_hud_visibility", {
          visible: true,
          clickThrough: false,
        });
      });
      expect(mockHudSetIgnoreCursorEvents).not.toHaveBeenCalled();
    });

    it.each([
      ["transcribing", "voiceFlow.transcribing"],
      ["enhancing", "voiceFlow.enhancing"],
      ["editing", "voiceFlow.editing"],
      ["success", "voiceFlow.success"],
      ["cancelled", "voiceFlow.cancelled"],
    ] as const)(
      "[P1] %s 狀態應維持 click-through（clickThrough=true）",
      async (nextStatus, message) => {
        const store = useVoiceFlowStore();

        store.transitionTo(nextStatus, message);

        await vi.waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith("set_hud_visibility", {
            visible: true,
            clickThrough: true,
          });
        });
        expect(
          hudVisibilityCallList().every(
            (call) => (call[1] as { clickThrough: boolean }).clickThrough,
          ),
        ).toBe(true);
      },
    );

    it("[P0] idle 應以 set_hud_visibility(visible=false) 隱藏，不再直接呼叫 window.hide", async () => {
      vi.useFakeTimers();
      try {
        const store = useVoiceFlowStore();

        store.transitionTo("idle");
        await vi.advanceTimersByTimeAsync(500);

        expect(mockInvoke).toHaveBeenCalledWith("set_hud_visibility", {
          visible: false,
          clickThrough: true,
        });
        expect(mockHudHide).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("[P1] hide→show 循環 3 次後 click-through 與可見性參數仍正確", async () => {
      vi.useFakeTimers();
      try {
        const store = useVoiceFlowStore();

        for (let i = 0; i < 3; i++) {
          store.transitionTo("recording", "voiceFlow.recording");
          await vi.advanceTimersByTimeAsync(600);
          store.transitionTo("idle");
          await vi.advanceTimersByTimeAsync(600);
        }

        const callList = hudVisibilityCallList().map(
          (call) => call[1] as { visible: boolean; clickThrough: boolean },
        );
        const showList = callList.filter((arg) => arg.visible);
        const hideList = callList.filter((arg) => !arg.visible);

        expect(showList.length).toBe(3);
        expect(hideList.length).toBe(3);
        expect(showList.every((arg) => arg.clickThrough === true)).toBe(true);
        expect(mockHudShow).not.toHaveBeenCalled();
        expect(mockHudHide).not.toHaveBeenCalled();
        expect(mockHudSetIgnoreCursorEvents).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
