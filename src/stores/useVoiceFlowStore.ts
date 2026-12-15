import { invoke } from "@tauri-apps/api/core";
import { LogicalPosition, PhysicalPosition } from "@tauri-apps/api/dpi";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { Window, getCurrentWindow } from "@tauri-apps/api/window";
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import {
  extractErrorMessage,
  getEnhancementErrorMessage,
  getEnhancementRateLimitLog,
  getHotkeyErrorMessage,
  getMicrophoneErrorMessage,
  getTranscriptionErrorMessage,
} from "../lib/errorUtils";
import { captureError } from "../lib/sentry";
import { logInfoLine, logWarnLine, logErrorLine } from "../lib/logger";
import {
  enhanceText,
  enhanceWithAnomalyGuard,
  buildSystemPrompt,
  combineChatUsage,
  EnhancerApiError,
  EnhancerEmptyOutputError,
  getEnhancementErrorUsage,
  type EnhanceOptions,
} from "../lib/enhancer";
import { observeSemanticDrift } from "../lib/semanticDriftObserver";
import { getEditModePromptForLocale } from "../i18n/prompts";
import type { SupportedLocale } from "../i18n/languageConfig";
import { analyzeCorrections } from "../lib/vocabularyAnalyzer";
import {
  applyTranscriptTextTransforms,
  finalizeOutputText,
  resolveEffectiveTranscriptionLocale,
} from "../lib/transcriptTransforms";
import i18n from "../i18n";
import { useVocabularyStore } from "./useVocabularyStore";
import { useReplacementStore } from "./useReplacementStore";
import { useHistoryStore } from "./useHistoryStore";
import type {
  TranscriptionRecord,
  ChatUsageData,
  ApiUsageRecord,
} from "../types/transcription";
import {
  calculateWhisperCostCeiling,
  calculateChatCostCeiling,
} from "../lib/apiPricing";
import {
  findMaiTranscriptionModelConfig,
  findAzureChatModelFamilyConfig,
  GEMINI_TRANSCRIPTION_MODEL,
  getEffectiveAzureChatModelFamilyId,
} from "../lib/modelRegistry";
import { getAzureOperationMaxTokens, getProviderTimeout } from "../lib/llmProvider";
import type { StopRecordingResult, TranscriptionResult } from "../types/audio";
import {
  HOTKEY_ERROR,
  HOTKEY_PRESSED,
  HOTKEY_RELEASED,
  HOTKEY_TOGGLED,
  HOTKEY_MODE_TOGGLE,
  QUALITY_MONITOR_RESULT,
  VOICE_FLOW_STATE_CHANGED,
  CORRECTION_MONITOR_RESULT,
  VOCABULARY_LEARNED,
  ESCAPE_PRESSED,
  emitEvent,
  listenToEvent,
} from "../composables/useTauriEvents";
import {
  HOTKEY_ERROR_CODES,
  type HotkeyErrorPayload,
  type HotkeyEventPayload,
  type QualityMonitorResultPayload,
  type CorrectionMonitorResultPayload,
  type VocabularyLearnedPayload,
} from "../types/events";
import {
  detectHallucination,
  detectEnhancementAnomaly,
} from "../lib/hallucinationDetector";
import type { HudStatus, HudTargetPosition } from "../types";
import type { VoiceFlowStateChangedPayload } from "../types/events";
import { useSettingsStore } from "./useSettingsStore";
import { microphonePermissionMessage } from "../lib/microphonePermission";
import type { PermissionStatus } from "../types/permissions";

const SUCCESS_DISPLAY_DURATION_MS = 1000;
const ERROR_DISPLAY_DURATION_MS = 3000;
const MAX_ENHANCEMENT_RETRY_COUNT = 3;
const ERROR_WITH_RETRY_DISPLAY_DURATION_MS = 6000;
const START_SOUND_DURATION_MS = 400;
const CANCELLED_DISPLAY_DURATION_MS = 1000;
const EDIT_MODE_MAX_TOKENS = 4096;
const CONTEXT_READ_TIMEOUT_MS = 800;

/**
 * 判斷轉錄結果是否為空（無內容可貼上）。
 *
 * 設計決策：只攔截「完全沒有文字」的情況。
 * Whisper 幻聽（如「谢谢大家」、重複片語）不攔截，直接貼上讓使用者自行判斷。
 * 理由：攔截 + 顯示「未偵測到語音」會讓使用者以為麥克風或系統有問題；
 * 直接貼上則讓使用者看到是模型的輸出品質問題，可自行 Cmd+Z 重來。
 */
function isEmptyTranscription(rawText: string): boolean {
  return !rawText || !rawText.trim();
}
function t(key: string, params?: Record<string, unknown>): string {
  return i18n.global.t(key, params ?? {});
}

function getEnhancementFallbackFeedback(
  error: unknown,
  retry: boolean,
): { successMessage: string; rateLimited: boolean; displayDurationMs?: number } {
  const isRateLimited = error instanceof EnhancerApiError && error.statusCode === 429;
  const isOutputLimited = error instanceof EnhancerEmptyOutputError &&
    error.finishReason === "length";
  const successMessage = isRateLimited
    ? t("voiceFlow.pasteSuccessRateLimited", { detail: getEnhancementErrorMessage(error) })
    : isOutputLimited
      ? t("voiceFlow.pasteSuccessOutputLimited")
      : !retry && error instanceof EnhancerEmptyOutputError
        ? t("voiceFlow.pasteSuccessNoOutput")
        : t("voiceFlow.pasteSuccessUnenhanced");
  const showWarning = isRateLimited || isOutputLimited;
  return {
    successMessage,
    rateLimited: showWarning,
    displayDurationMs: showWarning ? ERROR_WITH_RETRY_DISPLAY_DURATION_MS : undefined,
  };
}

async function withSoftTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | null> {
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => {
      setTimeout(resolve, ms);
    }),
  ]);
}

const MONITOR_POLL_INTERVAL_MS = 250;
// reposition 不得阻擋 show：逾時仍先 show，避免偶發卡住讓 HUD 永不出現
const REPOSITION_SHOW_TIMEOUT_MS = 500;

export const useVoiceFlowStore = defineStore("voice-flow", () => {
  const status = ref<HudStatus>("idle");
  const message = ref("");
  const isRecording = ref<boolean>(false);
  const recordingElapsedSeconds = ref<number>(0);
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  let cachedAppWindow: ReturnType<typeof getCurrentWindow> | null = null;
  const unlistenFunctions: UnlistenFn[] = [];
  let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
  let collapseHideTimer: ReturnType<typeof setTimeout> | null = null;
  const COLLAPSE_HIDE_DELAY_MS = 400;
  const lastWasModified = ref<boolean | null>(null);
  let monitorPollTimer: ReturnType<typeof setTimeout> | null = null;
  // 輪詢世代：每次 start/stop 遞增；in-flight 的 scheduleNext 以捕獲的世代比對，
  // 避免舊 loop 在 restart 後「復活」與新 loop 並存（各自 setTimeout、互相覆寫 handle）。
  let monitorPollGeneration = 0;
  // reposition single-flight：同一時間只有一個進行中的操作，避免掛死時累積 native invoke。
  let inFlightReposition: Promise<void> | null = null;
  let delayedMuteTimer: ReturnType<typeof setTimeout> | null = null;
  let learnedHideTimer: ReturnType<typeof setTimeout> | null = null;
  const LEARNED_NOTIFICATION_TOTAL_DURATION_MS = 2800; // 2000 display + 400 collapse + 400 buffer
  const lastFailedTranscriptionId = ref<string | null>(null);
  const lastFailedAudioFilePath = ref<string | null>(null);
  const lastFailedRecordingDurationMs = ref<number>(0);
  const lastFailedPeakEnergyLevel = ref<number>(0);
  const lastFailedRmsEnergyLevel = ref<number>(0);
  const isAborted = ref<boolean>(false);
  let abortController: AbortController | null = null;
  const editSourceText = ref<string | null>(null);
  const isEditMode = computed<boolean>(() => editSourceText.value !== null);
  // AX 不可見 App（read_selection_state 回 unavailable）的剪貼簿後備旗標：
  // 錄音停止、按鍵放開後才執行 read_selected_text
  let pendingClipboardSelectionCheck = false;
  let pendingSelectionCapture: Promise<void> | null = null;
  // 錄音世代編號：AX 判定（最長 600ms）與剪貼簿後備（250ms 計時器）都是
  // 非同步回呼，可能在「下一輪錄音已開始」後才落地——寫入前必須比對世代，
  // 過期回呼直接失效（含 ESC 取消 / 雙擊切換後立刻重錄的情境）
  let recordingEpoch = 0;
  let pendingRecordingStart: Promise<unknown> | null = null;
  let pendingStartCleanup: Promise<void> | null = null;
  // 本世代的 AX 判定是否已有結論：停止錄音時若 AX 還沒回覆，
  // 保守走剪貼簿後備（等同舊行為），避免慢速 AX 讓編輯模式靜默消失
  let selectionProbeSettledEpoch = -1;
  // 本世代 AX 判定的結論類型（settled 時記錄）：慢速 AX 在後備排程後才落地
  // noSelection 時，後備必須以 AX 為準、不再用「整行複製」覆寫（#24 復發防護）
  let selectionProbeSettledKind: "selection" | "noSelection" | "unavailable" | null =
    null;
  // 等按鍵完全放開的緩衝：toggle 模式的「停止」由第二次按下觸發，
  // 該瞬間按鍵仍壓著，立刻模擬 Cmd+C 會重演 #25 的字元污染
  const CLIPBOARD_FALLBACK_KEY_RELEASE_DELAY_MS = 250;
  // 等待剪貼簿後備 Promise 的安全上限：防 read_selected_text 永不 settle（Rust
  // 端卡死）時 await 卡住整條轉錄流程。後備正常在 250ms + Cmd+C 內完成。
  const PENDING_SELECTION_CAPTURE_TIMEOUT_MS = 2000;
  const isRetryAttempt = ref<boolean>(false);
  const canRetry = computed<boolean>(
    () =>
      status.value === "error" &&
      lastFailedAudioFilePath.value !== null &&
      !isRetryAttempt.value,
  );

  // Double-tap mode toggle state
  let recordingStartTimestamp = 0;
  let doubleTapResolve: ((isDoubleTap: boolean) => void) | null = null;
  let doubleTapDelayTimer: ReturnType<typeof setTimeout> | null = null;
  const modeSwitchLabel = ref<string>("");
  let modeSwitchLabelTimer: ReturnType<typeof setTimeout> | null = null;
  const MODE_SWITCH_LABEL_DURATION_MS = 3000;

  let lastMonitorKey = "";
  // reposition 世代編號：以遞增序號取代單一 boolean，過期回呼直接失效，避免
  // 「永不 settle 的 async 操作」把重定位鎖死（並防止舊回呼寫入過期位置）。
  let repositionSeq = 0;

  function getAppWindow() {
    if (!cachedAppWindow) cachedAppWindow = getCurrentWindow();
    return cachedAppWindow;
  }

  function writeInfoLog(logMessage: string) {
    logInfoLine(logMessage);
  }

  function writeErrorLog(logMessage: string) {
    logErrorLine(logMessage);
  }

  async function readEnhancementContext(
    enabled: boolean,
  ): Promise<Pick<EnhanceOptions, "contextText" | "appName">> {
    if (!enabled) return {};

    const [contextText, appName] = await Promise.all([
      withSoftTimeout(
        invoke<string | null>("read_focused_text_field"),
        CONTEXT_READ_TIMEOUT_MS,
      ),
      withSoftTimeout(
        invoke<string | null>("get_foreground_app_name"),
        CONTEXT_READ_TIMEOUT_MS,
      ),
    ]);

    return {
      contextText: contextText?.trim() || undefined,
      appName: appName?.trim() || undefined,
    };
  }

  function clearAutoHideTimer() {
    if (autoHideTimer) {
      clearTimeout(autoHideTimer);
      autoHideTimer = null;
    }
  }

  function clearCollapseHideTimer() {
    if (collapseHideTimer) {
      clearTimeout(collapseHideTimer);
      collapseHideTimer = null;
    }
  }

  function startElapsedTimer() {
    recordingElapsedSeconds.value = 0;
    elapsedTimer = setInterval(() => {
      recordingElapsedSeconds.value += 1;
    }, 1000);
  }

  function stopElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    recordingElapsedSeconds.value = 0;
  }

  function emitVoiceFlowStateChanged(
    nextStatus: HudStatus,
    nextMessage = "",
  ): void {
    const payload: VoiceFlowStateChangedPayload = {
      status: nextStatus,
      message: nextMessage,
    };
    void emitEvent(VOICE_FLOW_STATE_CHANGED, payload);
  }

  function repositionHudToCurrentMonitor(): Promise<void> {
    // single-flight：進行中就回傳同一個 promise，不重複發 invoke（掛死時不累積 native request，
    // 且 showHudOnce 與輪詢共用同一操作）。逾時保護由 showHudOnce 的 Promise.race 負責。
    if (inFlightReposition) return inFlightReposition;
    const seq = ++repositionSeq;
    inFlightReposition = (async () => {
      try {
        const position = await invoke<HudTargetPosition>(
          "get_hud_target_position",
        );
        // 過期回呼（已有更新的 reposition 發起 / polling 已停止）直接失效
        if (seq !== repositionSeq) return;
        // 去重 key 納入 space/x/y：同一螢幕的 DPI/解析度變更（座標改變）也會觸發重定位
        const key = `${position.monitorKey}|${position.space}|${position.x}|${position.y}`;
        if (key !== lastMonitorKey) {
          // Windows 回傳 physical 座標（DPI-safe）；macOS 回傳 logical。依 space 選對應型別，
          // 避免 tao 在混合 DPI 下用「視窗當前螢幕 SF」轉換 LogicalPosition 造成錯位。
          const target =
            position.space === "physical"
              ? new PhysicalPosition(position.x, position.y)
              : new LogicalPosition(position.x, position.y);
          await getAppWindow().setPosition(target);
          // 僅在成功定位且仍為最新世代後才更新 last-known-good，避免失敗仍跳過後續重試
          if (seq === repositionSeq) lastMonitorKey = key;
        }
      } catch {
        // 螢幕監控重定位失敗為低優先級，不 log 避免洗版（保留上次成功的 key 為 last-known-good）
      } finally {
        inFlightReposition = null;
      }
    })();
    return inFlightReposition;
  }

  function startMonitorPolling() {
    stopMonitorPolling();
    // 自排程迴圈 + 世代 token：下一輪只在「本輪 reposition 真正 settle 後」才排（single-flight，
    // 杜絕重疊/累積）；並以捕獲的世代比對，避免舊 loop 的 finally 回呼在 restart 後復活。
    const generation = ++monitorPollGeneration;
    const scheduleNext = () => {
      if (generation !== monitorPollGeneration) return;
      monitorPollTimer = setTimeout(() => {
        if (generation !== monitorPollGeneration) return;
        void repositionHudToCurrentMonitor().finally(scheduleNext);
      }, MONITOR_POLL_INTERVAL_MS);
    };
    scheduleNext();
  }

  function stopMonitorPolling() {
    // 遞增世代 → 使所有進行中 loop 的 scheduleNext 失效（含尚未 settle 的 reposition.finally）
    monitorPollGeneration++;
    if (monitorPollTimer) {
      clearTimeout(monitorPollTimer);
      monitorPollTimer = null;
    }
    lastMonitorKey = "";
    // 使進行中的 reposition 回呼失效（避免停止後仍寫入過期位置）
    repositionSeq++;
  }

  // 顯示 HUD 一次（定位 → show → 忽略游標 → ensure），不啟動輪詢。
  // 供主流程與 learned-notification 共用，確保兩者都套用 RC1 定位與 RC2 ensure。
  async function showHudOnce(clickThrough = true) {
    lastMonitorKey = "";
    // reposition 不得阻擋 show：逾時則先 show（RC1 修法後座標已正確；避免偶發卡住讓 HUD 永不出現）
    await Promise.race([
      repositionHudToCurrentMonitor(),
      new Promise<void>((resolve) =>
        setTimeout(resolve, REPOSITION_SHOW_TIMEOUT_MS),
      ),
    ]);
    await invoke("set_hud_visibility", {
      visible: true,
      clickThrough,
    });
  }

  async function showHud(clickThrough = true) {
    clearLearnedHideTimer();
    await showHudOnce(clickThrough);
    startMonitorPolling();
  }

  async function hideHud() {
    await invoke("set_hud_visibility", {
      visible: false,
      clickThrough: true,
    });
  }

  function clearDelayedMuteTimer() {
    if (delayedMuteTimer) {
      clearTimeout(delayedMuteTimer);
      delayedMuteTimer = null;
    }
  }

  async function permissionAwareMicrophoneMessage(
    original: string,
    epoch: number,
  ): Promise<string | null> {
    try {
      const permissionStatus = await invoke<PermissionStatus>(
        "get_permission_status",
      );
      if (epoch !== recordingEpoch || isAborted.value) return null;
      return microphonePermissionMessage(
        original,
        permissionStatus.microphone === "denied",
      );
    } catch {
      if (epoch !== recordingEpoch || isAborted.value) return null;
      return original;
    }
  }

  function cleanupAbortedRecordingStart(
    startPromise: Promise<unknown>,
  ): Promise<void> {
    if (pendingStartCleanup) return pendingStartCleanup;
    clearDelayedMuteTimer();
    const cleanup = startPromise
      .catch(() => undefined)
      .then(async () => {
        try {
          await invoke("stop_recording");
        } catch (error) {
          writeInfoLog(
            `useVoiceFlowStore: aborted startup recording stop skipped: ${extractErrorMessage(error)}`,
          );
        }
        clearDelayedMuteTimer();
        await restoreSystemAudio();
      })
      .catch((error) => {
        writeErrorLog(
          `useVoiceFlowStore: pending start cleanup failed: ${extractErrorMessage(error)}`,
        );
      })
      .finally(() => {
        if (pendingStartCleanup === cleanup) {
          pendingStartCleanup = null;
        }
      });
    pendingStartCleanup = cleanup;
    return cleanup;
  }

  function clearLearnedHideTimer() {
    if (learnedHideTimer) {
      clearTimeout(learnedHideTimer);
      learnedHideTimer = null;
    }
  }

  async function muteSystemAudioIfEnabled() {
    const settingsStore = useSettingsStore();
    if (!settingsStore.isMuteOnRecordingEnabled) return;
    try {
      await invoke("mute_system_audio");
    } catch (err) {
      writeErrorLog(
        `useVoiceFlowStore: mute_system_audio failed (non-blocking): ${extractErrorMessage(err)}`,
      );
      captureError(err, { source: "voice-flow", step: "mute-audio" });
    }
  }

  async function restoreSystemAudio() {
    try {
      await invoke("restore_system_audio");
    } catch (err) {
      writeErrorLog(
        `useVoiceFlowStore: restore_system_audio failed: ${extractErrorMessage(err)}`,
      );
      captureError(err, { source: "voice-flow", step: "restore-audio" });
    }
  }

  function startQualityMonitorAfterPaste() {
    void invoke("start_quality_monitor").catch((err) => {
      writeErrorLog(
        `useVoiceFlowStore: start_quality_monitor failed: ${extractErrorMessage(err)}`,
      );
      captureError(err, { source: "voice-flow", step: "quality-monitor" });
    });
  }

  async function saveTranscriptionRecord(
    record: TranscriptionRecord,
  ): Promise<void> {
    const historyStore = useHistoryStore();
    try {
      await historyStore.addTranscription(record);
    } catch (err) {
      writeErrorLog(
        `useVoiceFlowStore: addTranscription failed: ${extractErrorMessage(err)}`,
      );
      captureError(err, { source: "voice-flow", step: "save-transcription" });
    }
  }

  function buildTranscriptionRecord(params: {
    id: string;
    rawText: string;
    processedText: string | null;
    recordingDurationMs: number;
    transcriptionDurationMs: number;
    enhancementDurationMs: number | null;
    wasEnhanced: boolean;
    audioFilePath: string | null;
    status: "success" | "failed";
    isEditMode?: boolean;
    editSourceText?: string | null;
  }): TranscriptionRecord {
    const settingsStore = useSettingsStore();
    return {
      id: params.id,
      timestamp: Date.now(),
      rawText: params.rawText,
      processedText: params.processedText,
      recordingDurationMs: Math.round(params.recordingDurationMs),
      transcriptionDurationMs: Math.round(params.transcriptionDurationMs),
      enhancementDurationMs:
        params.enhancementDurationMs !== null
          ? Math.round(params.enhancementDurationMs)
          : null,
      charCount: params.rawText.length,
      triggerMode: settingsStore.triggerMode,
      wasEnhanced: params.wasEnhanced,
      wasModified: null,
      createdAt: "",
      audioFilePath: params.audioFilePath,
      status: params.status,
      isEditMode: params.isEditMode ?? false,
      editSourceText: params.editSourceText ?? null,
    };
  }

  function transitionTo(
    nextStatus: HudStatus,
    nextMessage = "",
    displayDurationMs?: number,
  ) {
    clearAutoHideTimer();
    clearCollapseHideTimer();
    status.value = nextStatus;
    message.value = nextMessage;
    emitVoiceFlowStateChanged(nextStatus, nextMessage);

    // Tell the Windows hook whether ESC should be captured (suppressed from the
    // foreground app). Active only while a voice flow is in progress; when inactive,
    // ESC passes through to other apps normally.
    const captureActive =
      nextStatus === "recording" ||
      nextStatus === "transcribing" ||
      nextStatus === "enhancing" ||
      nextStatus === "editing";
    void invoke("set_hotkey_capture_active", { active: captureActive }).catch(
      () => {},
    );

    if (nextStatus === "idle") {
      stopMonitorPolling();
      collapseHideTimer = setTimeout(() => {
        hideHud().catch((err) => {
          writeErrorLog(
            `useVoiceFlowStore: hideHud failed: ${extractErrorMessage(err)}`,
          );
          captureError(err, { source: "voice-flow", step: "hideHud" });
        });
      }, COLLAPSE_HIDE_DELAY_MS);
      return;
    }

    if (
      nextStatus === "recording" ||
      nextStatus === "transcribing" ||
      nextStatus === "enhancing" ||
      nextStatus === "editing"
    ) {
      showHud().catch((err) => {
        writeErrorLog(
          `useVoiceFlowStore: showHud failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, { source: "voice-flow", step: "showHud" });
      });
      return;
    }

    if (nextStatus === "success") {
      showHud().catch((err) => {
        writeErrorLog(
          `useVoiceFlowStore: showHud failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, { source: "voice-flow", step: "showHud" });
      });
      autoHideTimer = setTimeout(() => {
        transitionTo("idle");
      }, displayDurationMs ?? SUCCESS_DISPLAY_DURATION_MS);
      return;
    }

    if (nextStatus === "cancelled") {
      showHud().catch((err) => {
        writeErrorLog(
          `useVoiceFlowStore: showHud failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, { source: "voice-flow", step: "showHud" });
      });
      autoHideTimer = setTimeout(() => {
        transitionTo("idle");
      }, CANCELLED_DISPLAY_DURATION_MS);
      return;
    }

    if (nextStatus === "error") {
      showHud(false).catch((err) => {
        writeErrorLog(
          `useVoiceFlowStore: showHud/enableCursor failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, {
          source: "voice-flow",
          step: "showHud-enableCursor",
        });
      });
      const errorDuration = displayDurationMs ??
        (canRetry.value ? ERROR_WITH_RETRY_DISPLAY_DURATION_MS : ERROR_DISPLAY_DURATION_MS);
      autoHideTimer = setTimeout(() => {
        transitionTo("idle");
      }, errorDuration);
    }
  }

  function failRecordingFlow(
    errorMessage: string,
    logMessage: string,
    error?: unknown,
  ) {
    clearDelayedMuteTimer();
    restoreSystemAudio();
    isRecording.value = false;
    transitionTo("error", errorMessage);
    playSoundIfEnabled("play_error_sound");
    writeErrorLog(logMessage);
    if (error) {
      captureError(error, { source: "voice-flow", step: "recording" });
    }
  }

  function playSoundIfEnabled(command: string) {
    if (useSettingsStore().isSoundEffectsEnabled) {
      void invoke(command).catch(() => {});
    }
  }

  function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function updateVocabularyWeightsAfterPaste(finalText: string) {
    void (async () => {
      try {
        const vocabularyStore = useVocabularyStore();
        const matchedIdList: string[] = [];

        for (const entry of vocabularyStore.termList) {
          const isEnglish = /^[a-zA-Z]/.test(entry.term);
          if (isEnglish) {
            const regex = new RegExp(
              "\\b" + escapeRegex(entry.term) + "\\b",
              "i",
            );
            if (regex.test(finalText)) {
              matchedIdList.push(entry.id);
            }
          } else {
            if (finalText.includes(entry.term)) {
              matchedIdList.push(entry.id);
            }
          }
        }

        if (matchedIdList.length > 0) {
          await vocabularyStore.batchIncrementWeights(matchedIdList);
          writeInfoLog(
            `useVoiceFlowStore: vocabulary weights updated for ${matchedIdList.length} terms`,
          );
        }
      } catch (err) {
        writeErrorLog(
          `useVoiceFlowStore: vocabulary weight update failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, {
          source: "voice-flow",
          step: "vocabulary-weight-update",
        });
      }
    })();
  }

  const SNAPSHOT_POLL_INTERVAL_MS = 500;
  let correctionSnapshotTimer: ReturnType<typeof setInterval> | null = null;
  let correctionMonitorUnlisten: UnlistenFn | null = null;
  let correctionMonitorGeneration = 0;
  let correctionMonitorSequence = 0;

  function stopCorrectionSnapshotPolling() {
    if (correctionSnapshotTimer) {
      clearInterval(correctionSnapshotTimer);
      correctionSnapshotTimer = null;
    }
  }

  function cleanupCorrectionMonitorListener() {
    if (correctionMonitorUnlisten) {
      correctionMonitorUnlisten();
      correctionMonitorUnlisten = null;
    }
  }

  function invalidateCorrectionMonitor() {
    correctionMonitorGeneration += 1;
    cleanupCorrectionMonitorListener();
    stopCorrectionSnapshotPolling();
  }

  function startCorrectionDetectionFlow(
    pastedText: string,
    transcriptionId: string,
  ) {
    void (async () => {
      let monitorGeneration: number | null = null;
      const monitorSessionId = crypto.randomUUID();
      const monitorSessionSequence = ++correctionMonitorSequence;
      try {
        const settingsStore = useSettingsStore();
        if (!settingsStore.isSmartDictionaryEnabled) return;
        if (!settingsStore.hasLlmApiKey) return;

        // 清除前一次的 listener，避免重複累積
        invalidateCorrectionMonitor();
        monitorGeneration = correctionMonitorGeneration;

        // 啟動修正監控
        try {
          await invoke("start_correction_monitor", {
            sessionId: monitorSessionId,
            sessionSequence: monitorSessionSequence,
          });
        } catch (error) {
          logWarnLine(
            `useVoiceFlowStore: correction monitor unavailable: ${extractErrorMessage(error)}`,
          );
          return;
        }
        if (monitorGeneration !== correctionMonitorGeneration) return;

        // Phase 2 snapshot polling
        let latestSnapshot: string | null = null;

        correctionSnapshotTimer = setInterval(() => {
          void (async () => {
            try {
              const text = await invoke<string | null>(
                "read_focused_text_field",
              );
              if (
                monitorGeneration === correctionMonitorGeneration &&
                text
              ) {
                latestSnapshot = text;
              }
            } catch {
              // AX 讀取失敗靜默處理
            }
          })();
        }, SNAPSHOT_POLL_INTERVAL_MS);

        // 一次性監聽 correction-monitor:result
        const unlistenCorrection =
          await listenToEvent<CorrectionMonitorResultPayload>(
            CORRECTION_MONITOR_RESULT,
            (event) => {
              if (
                monitorGeneration !== correctionMonitorGeneration ||
                event.payload.sessionId !== monitorSessionId
              )
                return;
              cleanupCorrectionMonitorListener();
              stopCorrectionSnapshotPolling();

              void (async () => {
                try {
                  const result = event.payload;

                  if (!result.anyKeyPressed) {
                    writeInfoLog(
                      "[correction] no key pressed — skipping analysis",
                    );
                    return;
                  }

                  writeInfoLog(
                    `[correction] keys detected (enter=${result.enterPressed}) — reading field text`,
                  );

                  let fieldText: string | null = null;

                  if (result.enterPressed) {
                    // Enter 觸發：先嘗試即時讀取（IME 確認後文字可能已更新）
                    // 讀不到（如 LINE 按 Enter 送出後已清空）才 fallback 到 snapshot
                    try {
                      const freshText = await invoke<string | null>(
                        "read_focused_text_field",
                      );
                      if (freshText && freshText.trim()) {
                        fieldText = freshText;
                      } else {
                        fieldText = latestSnapshot;
                      }
                    } catch {
                      fieldText = latestSnapshot;
                    }
                  } else {
                    // Idle timeout 或硬上限：做最後一次讀取
                    try {
                      fieldText = await invoke<string | null>(
                        "read_focused_text_field",
                      );
                    } catch {
                      // fallback to snapshot
                      fieldText = latestSnapshot;
                    }
                  }

                  if (!fieldText || !fieldText.trim()) {
                    writeInfoLog(
                      "[correction] field text is null or empty — skipping analysis",
                    );
                    return;
                  }
                  // fieldText 為游標附近的「excerpt」（非整欄文字），故需雙向比對：
                  // 整欄仍含 pasted（短輸入）→ includes；或 excerpt 是 pasted 的子字串（長輸入未改）→ 反向 includes。
                  const trimmedField = fieldText.trim();
                  if (
                    fieldText.includes(pastedText) ||
                    pastedText.includes(trimmedField)
                  ) {
                    writeInfoLog(
                      "[correction] text unchanged — skipping analysis",
                    );
                    return;
                  }

                  // 相似度檢查：以 excerpt 為基準（excerpt 多數字元應來自 pasted 區域）。
                  // 若 excerpt 與 pasted 幾乎無關（AX/UIA 讀到錯的欄位），跳過。
                  const overlapCharCount = [...trimmedField].filter((ch) =>
                    pastedText.includes(ch),
                  ).length;
                  const overlapRatio =
                    trimmedField.length > 0
                      ? overlapCharCount / trimmedField.length
                      : 0;
                  if (overlapRatio < 0.3) {
                    writeInfoLog(
                      `[correction] field text unrelated to original (overlap=${Math.round(overlapRatio * 100)}%) — skipping analysis`,
                    );
                    return;
                  }

                  writeInfoLog(
                    `[correction] text modified (overlap=${Math.round(overlapRatio * 100)}%) — sending to AI analysis\n  original:  ${pastedText.slice(0, 80)}\n  corrected: ${fieldText.slice(0, 80)}`,
                  );

                  const llmCfg = await settingsStore.getLlmRequestConfig();
                  if (monitorGeneration !== correctionMonitorGeneration) return;
                  const analysisResult = await analyzeCorrections(
                    pastedText,
                    fieldText,
                    llmCfg.apiKey,
                    {
                      modelId: llmCfg.modelId,
                      provider: llmCfg.provider,
                      azure: llmCfg.azure,
                    },
                  );
                  if (monitorGeneration !== correctionMonitorGeneration) return;

                  writeInfoLog(
                    `[correction] AI raw: ${analysisResult.rawResponse}`,
                  );
                  writeInfoLog(
                    `[correction] AI result: ${JSON.stringify(analysisResult.suggestedTermList)} (tokens: ${analysisResult.usage?.totalTokens ?? "??"})`,
                  );

                  if (analysisResult.suggestedTermList.length === 0) return;

                  const vocabularyStore = useVocabularyStore();
                  const newTermList: string[] = [];

                  for (const term of analysisResult.suggestedTermList) {
                    if (vocabularyStore.isDuplicateTerm(term)) {
                      // 已存在的詞 weight +1
                      const existingEntry = vocabularyStore.termList.find(
                        (e) =>
                          e.term.trim().toLowerCase() ===
                          term.trim().toLowerCase(),
                      );
                      if (existingEntry) {
                        void vocabularyStore
                          .batchIncrementWeights([existingEntry.id])
                          .catch((err) =>
                            writeErrorLog(
                              `useVoiceFlowStore: batchIncrementWeights failed: ${extractErrorMessage(err)}`,
                            ),
                          );
                      }
                    } else {
                      await vocabularyStore.addAiSuggestedTerm(term);
                      newTermList.push(term);
                    }
                  }

                  // 記錄 API 用量
                  if (analysisResult.usage) {
                    const historyStore = useHistoryStore();
                    void historyStore
                      .addApiUsage({
                        id: crypto.randomUUID(),
                        transcriptionId,
                        apiType: "vocabulary_analysis",
                        model: settingsStore.getEffectiveChatModel(),
                        promptTokens: analysisResult.usage.promptTokens,
                        completionTokens: analysisResult.usage.completionTokens,
                        totalTokens: analysisResult.usage.totalTokens,
                        promptTimeMs: analysisResult.usage.promptTimeMs ?? null,
                        completionTimeMs: analysisResult.usage.completionTimeMs ?? null,
                        totalTimeMs: analysisResult.usage.totalTimeMs ?? null,
                        audioDurationMs: null,
                        estimatedCostCeiling: calculateChatCostCeiling(
                          analysisResult.usage.totalTokens,
                          settingsStore.getEffectiveChatModel(),
                        ),
                      })
                      .catch((err) =>
                        writeErrorLog(
                          `useVoiceFlowStore: addApiUsage(vocabulary_analysis) failed: ${extractErrorMessage(err)}`,
                        ),
                      );
                  }

                  // 通知 HUD 新學習的詞（只包含新增的，不包含已存在的）
                  if (newTermList.length > 0) {
                    writeInfoLog(
                      `useVoiceFlowStore: emitting VOCABULARY_LEARNED: ${newTermList.join(", ")}`,
                    );
                    try {
                      await emitEvent(VOCABULARY_LEARNED, {
                        termList: newTermList,
                      } satisfies VocabularyLearnedPayload);
                      writeInfoLog(
                        "useVoiceFlowStore: VOCABULARY_LEARNED emitted successfully",
                      );

                      // HUD 視窗在 idle 後已被 hideHud() 隱藏，需重新顯示才看得到通知。
                      // 與主流程一致：定位（RC1）+ show + ensure（RC2）；不啟動 polling（learned timer 負責隱藏）
                      clearLearnedHideTimer();
                      await showHudOnce();
                      learnedHideTimer = setTimeout(() => {
                        learnedHideTimer = null;
                        if (status.value === "idle") {
                          hideHud().catch((err) =>
                            writeErrorLog(
                              `useVoiceFlowStore: learned hideHud failed: ${extractErrorMessage(err)}`,
                            ),
                          );
                        }
                      }, LEARNED_NOTIFICATION_TOTAL_DURATION_MS);
                    } catch (emitErr) {
                      writeErrorLog(
                        `useVoiceFlowStore: VOCABULARY_LEARNED emit failed: ${extractErrorMessage(emitErr)}`,
                      );
                    }
                  }
                } catch (err) {
                  writeErrorLog(
                    `useVoiceFlowStore: correction analysis failed: ${extractErrorMessage(err)}`,
                  );
                  captureError(err, {
                    source: "voice-flow",
                    step: "correction-analysis",
                  });
                }
              })();
            },
          );
        if (monitorGeneration !== correctionMonitorGeneration) {
          unlistenCorrection();
          return;
        }
        correctionMonitorUnlisten = unlistenCorrection;
      } catch (err) {
        if (monitorGeneration === correctionMonitorGeneration) {
          invalidateCorrectionMonitor();
        }
        writeErrorLog(
          `useVoiceFlowStore: correction detection failed: ${extractErrorMessage(err)}`,
        );
        captureError(err, {
          source: "voice-flow",
          step: "correction-detection",
        });
      }
    })();
  }

  /** 轉錄請求當下的用量快照——避免事後重讀 settings（使用者可能已切換 provider）。 */
  interface TranscriptionUsageSnapshot {
    model: string;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
  }

  async function completePasteFlow(params: {
    text: string;
    successMessage: string;
    rateLimited?: boolean;
    displayDurationMs?: number;
    record: TranscriptionRecord;
    chatUsage: ChatUsageData | null;
    transcriptionUsage?: TranscriptionUsageSnapshot | null;
    sentAudioDurationMs?: number;
    skipRecordSaving?: boolean;
    convertFinalSimplifiedToTraditional?: boolean;
    flowEpoch?: number;
  }): Promise<string | null> {
    const flowEpoch = params.flowEpoch ?? recordingEpoch;
    const isCurrentFlow = () =>
      recordingEpoch === flowEpoch && !isAborted.value;
    try {
      const settingsStore = useSettingsStore();
      // #49/#55：completePasteFlow 是所有貼上路徑的唯一出口。AI final 簡→繁
      // 只由 normal enhancement 呼叫端開啟，且在 afterAI 前執行；afterAI 是使用者
      // 明確設定的最後輸出規則，必須保留最終覆寫權，避免 OpenCC 改掉使用者刻意輸出。
      const replacementStore = useReplacementStore();
      await replacementStore.ensureLoaded();
      if (!isCurrentFlow()) return null;
      const pasteText = await finalizeOutputText(
        params.text,
        replacementStore.rules,
        {
          convertSimplifiedToTraditional:
            params.convertFinalSimplifiedToTraditional === true,
        },
      );
      if (!isCurrentFlow()) return null;
      if (pasteText !== params.text) {
        if (params.record.processedText != null) {
          params.record.processedText = pasteText;
        } else {
          params.record.rawText = pasteText;
          params.record.charCount = pasteText.length;
        }
      }
      await invoke("paste_text", {
        text: pasteText,
        restoreClipboard: !settingsStore.isCopyTranscriptionToClipboardEnabled,
      });
      const currentFlow = isCurrentFlow();
      if (currentFlow) {
        isRecording.value = false;
        transitionTo(
          params.rateLimited ? "error" : "success",
          params.successMessage,
          params.displayDurationMs,
        );
      }
      // api_usage FK 依賴 transcriptions — 必須等 transcription 寫入後才存 usage
      // retry 路徑使用 updateTranscriptionOnRetrySuccess，不走 INSERT
      if (!params.skipRecordSaving) {
        void saveTranscriptionRecord(params.record).then(() => {
          saveApiUsageRecordList(
            params.record,
            params.chatUsage,
            params.transcriptionUsage,
            params.sentAudioDurationMs,
          );
        });
      }

      // 權重更新（fire-and-forget）
      const finalText = params.record.processedText ?? params.record.rawText;
      updateVocabularyWeightsAfterPaste(finalText);

      if (currentFlow) {
        startQualityMonitorAfterPaste();
        // 修正偵測（fire-and-forget；API key / 設定檢查移至 flow 內部）
        startCorrectionDetectionFlow(pasteText, params.record.id);
      }
      return pasteText;
    } catch (pasteError) {
      if (!isCurrentFlow()) return null;
      isRecording.value = false;
      failRecordingFlow(
        t("voiceFlow.pasteFailed"),
        `useVoiceFlowStore: paste_text failed: ${extractErrorMessage(pasteError)}`,
        pasteError,
      );
      return null;
    }
  }

  function shouldConvertFinalEnhancedOutput(settingsStore: {
    selectedTranscriptionLocale: string;
    selectedLocale: string;
    promptMode: string;
  }): boolean {
    return (
      settingsStore.promptMode !== "custom" &&
      resolveEffectiveTranscriptionLocale(
        settingsStore.selectedTranscriptionLocale,
        settingsStore.selectedLocale,
      ) === "zh-TW"
    );
  }

  function saveApiUsageRecordList(
    record: TranscriptionRecord,
    chatUsage: ChatUsageData | null,
    transcriptionUsage?: TranscriptionUsageSnapshot | null,
    sentAudioDurationMs?: number,
  ) {
    const historyStore = useHistoryStore();
    const settingsStore = useSettingsStore();
    const roundedAudioMs = Math.round(
      sentAudioDurationMs ?? record.recordingDurationMs,
    );
    // 優先用請求當下的快照；沒有快照才回退讀設定（例如舊路徑）。
    // Gemini 有自己的固定模型，不可記成 Whisper 模型。
    const transcriptionModel =
      transcriptionUsage?.model ??
      (settingsStore.whisperProviderId === "gemini"
        ? GEMINI_TRANSCRIPTION_MODEL
        : settingsStore.selectedWhisperModelId);

    function fireAndForget(usageRecord: ApiUsageRecord) {
      historyStore
        .addApiUsage(usageRecord)
        .catch((err) =>
          writeErrorLog(
            `useVoiceFlowStore: addApiUsage(${usageRecord.apiType}) failed: ${extractErrorMessage(err)}`,
          ),
        );
    }

    fireAndForget({
      id: crypto.randomUUID(),
      transcriptionId: record.id,
      apiType: "whisper",
      model: transcriptionModel,
      // Gemini 依 token 計量並回報 usageMetadata；Whisper 系為 null
      promptTokens: transcriptionUsage?.promptTokens ?? null,
      completionTokens: transcriptionUsage?.completionTokens ?? null,
      totalTokens: transcriptionUsage?.totalTokens ?? null,
      promptTimeMs: null,
      completionTimeMs: null,
      totalTimeMs: null,
      audioDurationMs: roundedAudioMs,
      // MAI 依 Azure Speech 每小時費率與 1 秒增量計價；Gemini 回 0（單一真相來源，
      // 與歷史重新辨識路徑一致），避免把 token 計價錯套成每小時費率。
      estimatedCostCeiling: calculateWhisperCostCeiling(
        roundedAudioMs,
        transcriptionModel,
      ),
    });

    if (chatUsage) {
      fireAndForget({
        id: crypto.randomUUID(),
        transcriptionId: record.id,
        apiType: "chat",
        model: settingsStore.getEffectiveChatModel(),
        promptTokens: chatUsage.promptTokens,
        completionTokens: chatUsage.completionTokens,
        totalTokens: chatUsage.totalTokens,
        promptTimeMs: chatUsage.promptTimeMs ?? null,
        completionTimeMs: chatUsage.completionTimeMs ?? null,
        totalTimeMs: chatUsage.totalTimeMs ?? null,
        audioDurationMs: null,
        estimatedCostCeiling: calculateChatCostCeiling(
          chatUsage.totalTokens,
          settingsStore.getEffectiveChatModel(),
        ),
      });
    }
  }

  function clearDoubleTapTimer() {
    if (doubleTapDelayTimer) {
      clearTimeout(doubleTapDelayTimer);
      doubleTapDelayTimer = null;
    }
  }

  function clearModeSwitchLabelTimer() {
    if (modeSwitchLabelTimer) {
      clearTimeout(modeSwitchLabelTimer);
      modeSwitchLabelTimer = null;
    }
  }

  /**
   * Wait for double-tap resolution: returns true if mode-toggle event arrives
   * within 400ms, false if timer expires (not a double-tap).
   */
  function waitForDoubleTapResolution(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      doubleTapResolve = resolve;
      clearDoubleTapTimer();
      doubleTapDelayTimer = setTimeout(() => {
        doubleTapDelayTimer = null;
        doubleTapResolve = null;
        resolve(false);
      }, 400);
    });
  }

  function handleDoubleTapModeToggle() {
    if (doubleTapResolve) {
      // Hold mode double-tap: resolve the waiting promise
      clearDoubleTapTimer();
      const resolve = doubleTapResolve;
      doubleTapResolve = null;
      resolve(true);
    } else {
      // Toggle mode long-press: directly apply mode switch
      applyDoubleTapModeSwitch();
    }
  }

  function applyDoubleTapModeSwitch() {
    const pendingStart = pendingRecordingStart;
    isRecording.value = false;
    // 世代 +1：這輪錄音被雙擊靜默取消，途中的選取偵測回呼全部失效
    recordingEpoch += 1;
    if (pendingStart) {
      void cleanupAbortedRecordingStart(pendingStart);
    }
    pendingClipboardSelectionCheck = false;
    pendingSelectionCapture = null;

    // Toggle prompt mode: minimal ↔ active
    const settingsStore = useSettingsStore();
    const currentMode = settingsStore.promptMode;
    const nextMode = currentMode === "minimal" ? "active" : "minimal";
    settingsStore.promptMode = nextMode;
    void settingsStore.savePromptMode(nextMode).catch((err) => {
      writeErrorLog(
        `useVoiceFlowStore: savePromptMode failed: ${extractErrorMessage(err)}`,
      );
    });

    // Flash mode label on HUD — follow the same pattern as transitionTo("success"):
    // show for N seconds, then transitionTo("idle") which triggers collapse animation.
    const modeLabel =
      nextMode === "minimal"
        ? t("settings.prompt.modeMinimal")
        : t("settings.prompt.modeActive");
    modeSwitchLabel.value = modeLabel;
    clearModeSwitchLabelTimer();

    // Show HUD with mode-switch visual
    showHud().catch((err) => {
      writeErrorLog(
        `useVoiceFlowStore: showHud failed: ${extractErrorMessage(err)}`,
      );
    });

    // After display duration, clear label and transition to idle (triggers collapse + hide)
    modeSwitchLabelTimer = setTimeout(() => {
      modeSwitchLabel.value = "";
      modeSwitchLabelTimer = null;
      transitionTo("idle");
    }, MODE_SWITCH_LABEL_DURATION_MS);

    writeInfoLog(
      `useVoiceFlowStore: double-tap mode toggle → ${nextMode}`,
    );
  }

  function handleEscapeAbort() {
    const currentStatus = status.value;
    const startingRecording =
      isRecording.value === true && currentStatus !== "recording";
    if (
      !startingRecording &&
      (currentStatus === "idle" ||
        currentStatus === "success" ||
        currentStatus === "error" ||
        currentStatus === "cancelled")
    )
      return;

    writeInfoLog(`useVoiceFlowStore: ESC abort from ${currentStatus}`);
    isAborted.value = true;
    abortController?.abort();
    editSourceText.value = null;

    // 無條件重置 isRecording，避免永久鎖死
    isRecording.value = false;

    if (currentStatus === "recording") {
      void invoke("stop_recording").catch(() => {});
      stopElapsedTimer();
    }

    // Resolve pending double-tap Promise (prevents handleStopRecording from hanging)
    if (doubleTapResolve) {
      clearDoubleTapTimer();
      const resolve = doubleTapResolve;
      doubleTapResolve = null;
      resolve(false);
    }
    clearModeSwitchLabelTimer();
    modeSwitchLabel.value = "";

    // 完整清理所有進行中的資源
    clearDelayedMuteTimer();
    stopMonitorPolling();
    invalidateCorrectionMonitor();
    void restoreSystemAudio();
    // 世代 +1：讓仍在途的 AX 判定 / 剪貼簿後備回呼全部過期失效
    recordingEpoch += 1;
    if (startingRecording && pendingRecordingStart) {
      void cleanupAbortedRecordingStart(pendingRecordingStart);
    }
    pendingClipboardSelectionCheck = false;
    pendingSelectionCapture = null;

    // 重置 toggle 模式狀態
    void invoke("reset_hotkey_state").catch(() => {});

    transitionTo("cancelled", t("voiceFlow.cancelled"));
  }

  async function handleStartRecording() {
    if (
      isRecording.value ||
      pendingRecordingStart !== null ||
      pendingStartCleanup !== null
    )
      return;
    invalidateCorrectionMonitor();
    isRecording.value = true;
    recordingStartTimestamp = performance.now();
    isAborted.value = false;
    abortController = new AbortController();
    lastWasModified.value = null;

    // 重置重送狀態（新錄音開始時清除上次失敗的重送資訊）
    lastFailedTranscriptionId.value = null;
    lastFailedAudioFilePath.value = null;
    lastFailedRecordingDurationMs.value = 0;
    lastFailedPeakEnergyLevel.value = 0;
    lastFailedRmsEnergyLevel.value = 0;
    isRetryAttempt.value = false;

    // 捕獲當前前景視窗（Windows: HUD show 前記住目標，貼上前恢復焦點）
    void invoke("capture_target_window").catch(() => {});

    // 偵測選取文字（非阻塞）：AX 被動查詢，零按鍵模擬（#24/#25）。
    // AX 不可見的 App 標記剪貼簿後備，延後到錄音停止、按鍵放開後執行
    editSourceText.value = null;
    pendingClipboardSelectionCheck = false;
    pendingSelectionCapture = null;
    selectionProbeSettledKind = null;
    recordingEpoch += 1;
    const probeEpoch = recordingEpoch;
    invoke<{ kind: string; text: string | null }>("read_selection_state")
      .then((state) => {
        // 過期回呼（下一輪錄音已開始）直接失效，防止跨錄音狀態污染
        if (probeEpoch !== recordingEpoch || !state) return;
        selectionProbeSettledEpoch = probeEpoch;
        if (
          state.kind === "selection" &&
          state.text &&
          state.text.trim().length > 0
        ) {
          selectionProbeSettledKind = "selection";
          editSourceText.value = state.text;
          writeInfoLog(
            `useVoiceFlowStore: edit mode activated (ax), selectedText length=${state.text.length}`,
          );
        } else if (state.kind === "noSelection") {
          selectionProbeSettledKind = "noSelection";
          // AX 的明確否定是權威答案：若慢速後備已誤寫（整行複製），以此為準清掉
          editSourceText.value = null;
        } else if (state.kind === "unavailable") {
          selectionProbeSettledKind = "unavailable";
          pendingClipboardSelectionCheck = true;
        }
      })
      .catch(() => {});

    let startPromise: Promise<unknown> | null = null;
    try {
      playSoundIfEnabled("play_start_sound");
      delayedMuteTimer = setTimeout(() => {
        delayedMuteTimer = null;
        void muteSystemAudioIfEnabled();
      }, START_SOUND_DURATION_MS);
      startPromise = invoke("start_recording", {
        deviceName: useSettingsStore().selectedAudioInputDeviceName,
      });
      pendingRecordingStart = startPromise;
      await startPromise;
      if (
        isAborted.value ||
        probeEpoch !== recordingEpoch
      ) {
        await cleanupAbortedRecordingStart(startPromise);
        return;
      }
      if (pendingStartCleanup) {
        await pendingStartCleanup;
      }
      startElapsedTimer();
      transitionTo("recording", t("voiceFlow.recording"));
      writeInfoLog("useVoiceFlowStore: recording started");
    } catch (error) {
      if (isAborted.value || probeEpoch !== recordingEpoch) {
        if (startPromise) {
          await cleanupAbortedRecordingStart(startPromise);
        }
        return;
      }
      const permissionMessage = await permissionAwareMicrophoneMessage(
        getMicrophoneErrorMessage(error),
        probeEpoch,
      );
      if (permissionMessage === null) return;
      const errorMessage = getMicrophoneErrorMessage(error);
      const technicalErrorMessage = extractErrorMessage(error);
      failRecordingFlow(
        permissionMessage || errorMessage,
        `useVoiceFlowStore: start recording failed: ${technicalErrorMessage}`,
        error,
      );
    } finally {
      if (pendingRecordingStart === startPromise) {
        pendingRecordingStart = null;
      }
    }
  }

  async function handleStopRecording() {
    if (!isRecording.value) return;
    if (isAborted.value) return;
    const flowEpoch = recordingEpoch;
    const isCurrentFlow = () =>
      recordingEpoch === flowEpoch && !isAborted.value;

    // Pre-estimate duration for double-tap detection (before any async work).
    // Use precise timestamp — recordingElapsedSeconds has 1s resolution, too coarse for 300ms threshold.
    // Rust double-tap max hold is 300ms; 350ms here adds 50ms buffer for IPC latency.
    const estimatedDurationMs = performance.now() - recordingStartTimestamp;
    if (estimatedDurationMs < 350) {
      const isDoubleTap = await waitForDoubleTapResolution();
      if (!isCurrentFlow()) return;
      if (isDoubleTap) {
        // Double-tap confirmed: silently cancel, apply mode switch
        stopElapsedTimer();
        clearDelayedMuteTimer();
        void restoreSystemAudio();
        void invoke("stop_recording").catch(() => {});
        applyDoubleTapModeSwitch();
        return;
      }
      // Not a double-tap — fall through to normal stop flow
    }

    clearDelayedMuteTimer();
    await restoreSystemAudio();
    if (!isCurrentFlow()) return;
    playSoundIfEnabled("play_stop_sound");
    stopElapsedTimer();

    // AX 不可見 App 的剪貼簿後備：延遲等按鍵完全放開後才模擬 Cmd+C。
    // 包成 Promise：轉錄若比後備先完成，編輯模式判定前要能 await 它。
    // AX 到停止時還沒回覆（慢速 App）也保守走後備——等同舊行為，
    // 避免編輯模式在這種時序下靜默消失
    if (
      pendingClipboardSelectionCheck ||
      selectionProbeSettledEpoch !== recordingEpoch
    ) {
      pendingClipboardSelectionCheck = false;
      const fallbackEpoch = recordingEpoch;
      pendingSelectionCapture = new Promise<void>((resolve) => {
        setTimeout(() => {
          if (fallbackEpoch !== recordingEpoch) {
            resolve();
            return;
          }
          // 慢速 AX 在後備排程後才落地權威答案（selection / noSelection）：以 AX
          // 為準，不再用剪貼簿後備覆寫，避免「無選取複製整行」誤判（#24）復發。
          // 僅在 AX 未落地、或落地為 unavailable 時才真的走後備。
          if (
            selectionProbeSettledEpoch === recordingEpoch &&
            selectionProbeSettledKind !== null &&
            selectionProbeSettledKind !== "unavailable"
          ) {
            resolve();
            return;
          }
          invoke<string | null>("read_selected_text")
            .then((selectedText) => {
              if (fallbackEpoch !== recordingEpoch) return;
              // AX 可能在 Cmd+C 往返期間才落地權威答案：提交前再驗一次
              if (
                selectionProbeSettledEpoch === recordingEpoch &&
                selectionProbeSettledKind !== null &&
                selectionProbeSettledKind !== "unavailable"
              ) {
                return;
              }
              if (
                selectedText &&
                selectedText.trim().length > 0 &&
                !editSourceText.value
              ) {
                editSourceText.value = selectedText;
                writeInfoLog(
                  `useVoiceFlowStore: edit mode activated (clipboard fallback), selectedText length=${selectedText.length}`,
                );
              }
            })
            .catch(() => {})
            .finally(resolve);
        }, CLIPBOARD_FALLBACK_KEY_RELEASE_DELAY_MS);
      });
    }

    // 生成 transcriptionId 貫穿整個流程
    const transcriptionId = crypto.randomUUID();
    // 提升到 try 外層，讓 catch 也能存取（AC2: API 錯誤時仍寫入 failed 記錄）
    let audioFilePath: string | null = null;
    let recordingDurationMs = 0;
    let peakEnergyLevel = 0;
    let rmsEnergyLevel = 0;
    // 同樣提升到 try 外層，讓 catch 分支在尚未走到任何 await 這個 Promise 的
    // 正常分支時，仍能取得背景儲存的結果（perf 稽核 F4）。
    let saveRecordingFilePromise: Promise<string | null> | null = null;

    try {
      const stopResult = await invoke<StopRecordingResult>("stop_recording");
      if (!isCurrentFlow()) return;
      recordingDurationMs = stopResult.recordingDurationMs;
      peakEnergyLevel = stopResult.peakEnergyLevel;
      rmsEnergyLevel = stopResult.rmsEnergyLevel;

      // 錄音檔儲存改為 fire-and-forget，與後續 whisperCfg/vocab 準備 + transcribe_audio
      // 平行執行（perf 稽核 F4）：audioFilePath 只在真正需要寫入 record 前才 await 這個
      // Promise（見下方各分支），把磁碟寫入疊在轉錄 API 的網路等待時間內，而非佔用熱路徑。
      saveRecordingFilePromise = invoke<string>("save_recording_file", {
        id: transcriptionId,
      })
        .then((path) => {
          writeInfoLog(`useVoiceFlowStore: recording saved: ${path}`);
          return path;
        })
        .catch((saveErr) => {
          writeErrorLog(
            `useVoiceFlowStore: save_recording_file failed (non-blocking): ${extractErrorMessage(saveErr)}`,
          );
          captureError(saveErr, {
            source: "voice-flow",
            step: "save-recording-file",
          });
          return null;
        });

      const MINIMUM_RECORDING_DURATION_MS = 300;
      if (recordingDurationMs < MINIMUM_RECORDING_DURATION_MS) {
        // 錄音太短 → 寫入 failed 記錄，保留錄音檔（此分支需要 audioFilePath，故在此 await）
        audioFilePath = await saveRecordingFilePromise;
        if (!isCurrentFlow()) return;
        const failedRecord = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: "",
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: 0,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath,
          status: "failed",
        });
        void saveTranscriptionRecord(failedRecord);

        failRecordingFlow(
          t("voiceFlow.recordingTooShort"),
          `useVoiceFlowStore: recording too short (${Math.round(recordingDurationMs)}ms)`,
        );
        return;
      }

      transitionTo("transcribing", t("voiceFlow.transcribing"));
      const settingsStore = useSettingsStore();
      // 跨視窗：HUD 可能持有過期或空的金鑰，依轉錄 provider 補刷一次
      if (!settingsStore.hasWhisperConfig) {
        await settingsStore.refreshTranscriptionApiKey();
        if (!isCurrentFlow()) return;
      }

      const whisperCfg = await settingsStore.getWhisperRequestConfig();
      if (!isCurrentFlow()) return;
      if (!whisperCfg.apiKey) {
        failRecordingFlow(
          t("errors.apiKeyMissing"),
          "useVoiceFlowStore: missing API key while transcribing",
        );
        return;
      }

      const vocabularyStore = useVocabularyStore();
      const transcriptionTermLimit =
        whisperCfg.provider === "mai"
          ? (findMaiTranscriptionModelConfig(whisperCfg.modelId)
              ?.maxVocabularyTerms ?? 50)
          : 50;
      // 轉錄詞彙依模型上限查詢並重用；LLM 整理仍另外截斷為 50。
      const whisperTermList =
        await vocabularyStore.getTopTermListByWeight(transcriptionTermLimit);
      if (!isCurrentFlow()) return;
      const hasVocabulary = whisperTermList.length > 0;

      const result = await invoke<TranscriptionResult>("transcribe_audio", {
        apiKey: whisperCfg.apiKey,
        vocabularyTermList: hasVocabulary ? whisperTermList : null,
        modelId: whisperCfg.modelId,
        language: settingsStore.getWhisperLanguageCode(),
        provider: whisperCfg.provider,
        endpoint: whisperCfg.endpoint ?? null,
        deployment: whisperCfg.deployment ?? null,
        apiVersion: whisperCfg.apiVersion ?? null,
        authMode: whisperCfg.authMode ?? null,
        candidateLocales: whisperCfg.provider === "mai" ? whisperCfg.candidateLocales : null,
        transcribeStyle: whisperCfg.provider === "mai" ? whisperCfg.transcribeStyle : null,
      });
      if (!isCurrentFlow()) return;

      // 用量快照：綁請求當下實際使用的 provider/model 與回報 token，
      // 避免事後重讀 settings（使用者可能在轉錄途中切換 provider）。
      const transcriptionUsage: TranscriptionUsageSnapshot = {
        model: whisperCfg.modelId,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
      };

      // 轉錄 API 呼叫期間，錄音檔應已在背景寫入完成；在此 await 只是取得結果，
      // 不會額外拖慢流程（perf 稽核 F4）。之後所有分支都需要 audioFilePath。
      audioFilePath = await saveRecordingFilePromise;
      if (!isCurrentFlow()) return;

      const whisperRawText = result.rawText;
      writeInfoLog(`轉錄原文: "${whisperRawText}"`);

      if (isEmptyTranscription(whisperRawText)) {
        // 空轉錄 → 寫入 failed 記錄，保留錄音檔
        const failedRecord = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: whisperRawText || "",
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: result.transcriptionDurationMs,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath,
          status: "failed",
        });
        void saveTranscriptionRecord(failedRecord);

        // 設定重送狀態（空轉錄：主要重送目標）
        if (audioFilePath) {
          lastFailedTranscriptionId.value = transcriptionId;
          lastFailedAudioFilePath.value = audioFilePath;
          lastFailedRecordingDurationMs.value = recordingDurationMs;
          lastFailedPeakEnergyLevel.value = peakEnergyLevel;
          lastFailedRmsEnergyLevel.value = rmsEnergyLevel;
        }

        const permissionMessage =
          await permissionAwareMicrophoneMessage(
            t("voiceFlow.noSpeechDetected"),
            flowEpoch,
          );
        if (permissionMessage === null) return;
        failRecordingFlow(
          permissionMessage,
          `useVoiceFlowStore: empty transcription (noSpeechProb=${result.noSpeechProbability?.toFixed(3) ?? "n/a"})`,
        );
        return;
      }

      // ── 幻覺偵測（純物理信號：語速異常 + 無人聲）──
      writeInfoLog(
        `useVoiceFlowStore: hallucination detection input: peakEnergy=${peakEnergyLevel.toFixed(4)}, rmsEnergy=${rmsEnergyLevel.toFixed(4)}, nsp=${result.noSpeechProbability?.toFixed(3) ?? "n/a"}, rawText="${whisperRawText}", durationMs=${Math.round(recordingDurationMs)}`,
      );

      const hallucinationDetectionResult = detectHallucination({
        rawText: whisperRawText,
        recordingDurationMs,
        peakEnergyLevel,
        rmsEnergyLevel,
        noSpeechProbability: result.noSpeechProbability,
      });

      writeInfoLog(
        `useVoiceFlowStore: hallucination detection result: isHallucination=${hallucinationDetectionResult.isHallucination}, reason=${hallucinationDetectionResult.reason}`,
      );

      if (hallucinationDetectionResult.isHallucination) {
        // 寫入 failed 記錄
        const failedRecord = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: whisperRawText,
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: result.transcriptionDurationMs,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath,
          status: "failed",
        });
        void saveTranscriptionRecord(failedRecord);

        // 設定重送狀態
        if (audioFilePath) {
          lastFailedTranscriptionId.value = transcriptionId;
          lastFailedAudioFilePath.value = audioFilePath;
          lastFailedRecordingDurationMs.value = recordingDurationMs;
          lastFailedPeakEnergyLevel.value = peakEnergyLevel;
          lastFailedRmsEnergyLevel.value = rmsEnergyLevel;
        }

        const permissionMessage =
          await permissionAwareMicrophoneMessage(
            t("voiceFlow.noSpeechDetected"),
            flowEpoch,
          );
        if (permissionMessage === null) return;
        failRecordingFlow(
          permissionMessage,
          `useVoiceFlowStore: hallucination intercepted (reason=${hallucinationDetectionResult.reason})`,
        );
        return;
      }

      // #39/#55：通過空轉錄/幻覺偵測後才套 beforeAI 取代 → 簡→繁（zh-TW）
      const replacementStore = useReplacementStore();
      await replacementStore.ensureLoaded();
      if (!isCurrentFlow()) return;
      result.rawText = await applyTranscriptTextTransforms(
        whisperRawText,
        resolveEffectiveTranscriptionLocale(
          settingsStore.selectedTranscriptionLocale,
          settingsStore.selectedLocale,
        ),
        replacementStore.rules,
      );
      if (!isCurrentFlow()) return;

      // 剪貼簿後備可能還在等按鍵放開（轉錄比後備快時）：判定模式前先等它。
      // 加 timeout 防 read_selected_text 永不 settle（Rust 端卡死）拖住整條流程；
      // await 後以 identity 清空、並重驗 epoch/abort，避免污染下一輪錄音或 ESC 後仍貼上。
      if (pendingSelectionCapture) {
        const capturePromise = pendingSelectionCapture;
        const captureEpoch = flowEpoch;
        await Promise.race([
          capturePromise,
          new Promise<void>((resolve) => {
            setTimeout(resolve, PENDING_SELECTION_CAPTURE_TIMEOUT_MS);
          }),
        ]);
        if (pendingSelectionCapture === capturePromise) {
          pendingSelectionCapture = null;
        }
        if (recordingEpoch !== captureEpoch || isAborted.value) return;
      }

      // 編輯模式：語音是指令，選取文字是待處理內容
      if (isEditMode.value && editSourceText.value) {
        await handleEditModeFlow({
          voiceInstruction: result.rawText,
          selectedText: editSourceText.value,
          transcriptionId,
          recordingDurationMs,
          transcriptionDurationMs: result.transcriptionDurationMs,
          audioFilePath,
          sentAudioDurationMs: result.sentAudioDurationMs,
          transcriptionUsage,
        });
        return;
      }

      if (
        !settingsStore.isEnhancementThresholdEnabled ||
        result.rawText.length >= settingsStore.enhancementThresholdCharCount
      ) {
        transitionTo("enhancing", t("voiceFlow.enhancing"));
        const enhancementStartTime = performance.now();
        let cumulativeChatUsage: ChatUsageData | null = null;

        try {
          await settingsStore.refreshLlmApiKey();
          if (!isCurrentFlow()) return;
          const llmCfg = await settingsStore.getLlmRequestConfig();
          if (!isCurrentFlow()) return;
          if (!llmCfg.apiKey) {
            throw new Error(t("errors.apiKeyMissing"));
          }

          const enhancementTermList = whisperTermList.slice(0, 50);
          const contextOptions = await readEnhancementContext(
            settingsStore.contextInjectionEnabled,
          );
          if (!isCurrentFlow()) return;
          const enhanceOptions = {
            systemPrompt: settingsStore.getAiPromptForEnhancement(),
            vocabularyTermList:
              enhancementTermList.length > 0 ? enhancementTermList : undefined,
            modelId: llmCfg.modelId,
            provider: llmCfg.provider,
            azure: llmCfg.azure,
            signal: abortController?.signal,
            rateLimitRetryState: { used: false },
            ...contextOptions,
          };
          const convertFinalEnhancedOutput =
            shouldConvertFinalEnhancedOutput(settingsStore);
          const azureFamily = llmCfg.azure
            ? findAzureChatModelFamilyConfig(
                getEffectiveAzureChatModelFamilyId(
                  llmCfg.azure.modelFamily,
                ),
              )
            : undefined;
          const enhancementDeadlineMs =
            azureFamily?.totalDeadlineMs ??
            (llmCfg.provider === "groq"
              ? getProviderTimeout(llmCfg.provider)
              : Number.POSITIVE_INFINITY);
          const enhancementDeadlineAtMs = Number.isFinite(
            enhancementDeadlineMs,
          )
            ? enhancementStartTime + enhancementDeadlineMs
            : undefined;

          let enhanceResult = await enhanceText(
            result.rawText,
            llmCfg.apiKey,
            { ...enhanceOptions, deadlineAtMs: enhancementDeadlineAtMs },
          );
          cumulativeChatUsage = enhanceResult.usage;
          if (!isCurrentFlow()) return;

          // 增強後長度爆炸偵測（含重試機制）
          let retryCount = 0;
          while (
            retryCount < MAX_ENHANCEMENT_RETRY_COUNT &&
            performance.now() - enhancementStartTime < enhancementDeadlineMs &&
            detectEnhancementAnomaly({
              rawText: result.rawText,
              enhancedText: enhanceResult.text,
            }).isAnomaly
          ) {
            retryCount++;
            writeInfoLog(
              `useVoiceFlowStore: enhancement anomaly detected (attempt ${retryCount}/${MAX_ENHANCEMENT_RETRY_COUNT}), retrying`,
            );
            const retryResult = await enhanceText(
              result.rawText,
              llmCfg.apiKey,
              { ...enhanceOptions, deadlineAtMs: enhancementDeadlineAtMs },
            );
            cumulativeChatUsage = combineChatUsage(
              cumulativeChatUsage,
              retryResult.usage,
            );
            enhanceResult = {
              ...retryResult,
              usage: cumulativeChatUsage,
              temperatureAdjusted:
                enhanceResult.temperatureAdjusted ||
                retryResult.temperatureAdjusted,
            };
            if (!isCurrentFlow()) return;
          }

          // 重試後仍異常 → fallback 到 rawText
          const finalAnomaly = detectEnhancementAnomaly({
            rawText: result.rawText,
            enhancedText: enhanceResult.text,
          });
          if (finalAnomaly.isAnomaly) {
            writeErrorLog(
              `useVoiceFlowStore: enhancement failed after ${MAX_ENHANCEMENT_RETRY_COUNT} retries (reason=${finalAnomaly.reason}), falling back to raw text`,
            );
            enhanceResult = { ...enhanceResult, text: result.rawText };
          }

          // a5-B shadow：觀測語意漂移（不改任何行為；長度 fallback 後 text===raw 天然不觸發）
          observeSemanticDrift(result.rawText, enhanceResult.text, "main", {
            locale: settingsStore.selectedLocale,
            provider: llmCfg.provider,
            model: llmCfg.modelId,
          });

          const enhancementDurationMs =
            performance.now() - enhancementStartTime;

          const record = buildTranscriptionRecord({
            id: transcriptionId,
            rawText: result.rawText,
            processedText: enhanceResult.text,
            recordingDurationMs,
            transcriptionDurationMs: result.transcriptionDurationMs,
            enhancementDurationMs,
            wasEnhanced: !finalAnomaly.isAnomaly,
            audioFilePath,
            status: "success",
          });

          writeInfoLog(`AI 整理: "${enhanceResult.text}"`);

          await completePasteFlow({
            text: enhanceResult.text,
            successMessage: t(
              enhanceResult.temperatureAdjusted
                ? "voiceFlow.pasteSuccessTemperatureAdjusted"
                : "voiceFlow.pasteSuccess",
            ),
            record,
            chatUsage: enhanceResult.usage,
            transcriptionUsage,
            sentAudioDurationMs: result.sentAudioDurationMs,
            flowEpoch,
            convertFinalSimplifiedToTraditional:
              !finalAnomaly.isAnomaly && convertFinalEnhancedOutput,
          });
          if (!isCurrentFlow()) return;

          writeInfoLog(
            `useVoiceFlowStore: pasted enhanced text, recordingDurationMs=${Math.round(
              recordingDurationMs,
            )}, transcriptionDurationMs=${Math.round(
              result.transcriptionDurationMs,
            )}, enhancementDurationMs=${Math.round(enhancementDurationMs)}${retryCount > 0 ? `, enhancementRetryCount=${retryCount}` : ""}`,
          );
        } catch (enhanceError) {
          if (!isCurrentFlow()) return;
          const fallbackEnhancementDurationMs =
            performance.now() - enhancementStartTime;
          const enhanceErrorDetail = getEnhancementErrorMessage(enhanceError);
          writeErrorLog(
            `useVoiceFlowStore: AI enhancement failed: ${enhanceErrorDetail}${getEnhancementRateLimitLog(enhanceError)}`,
          );
          captureError(enhanceError, {
            source: "voice-flow",
            step: "enhancement",
          });

          const fallbackRecord = buildTranscriptionRecord({
            id: transcriptionId,
            rawText: result.rawText,
            processedText: null,
            recordingDurationMs,
            transcriptionDurationMs: result.transcriptionDurationMs,
            enhancementDurationMs: fallbackEnhancementDurationMs,
            wasEnhanced: false,
            audioFilePath,
            status: "success",
          });

          await completePasteFlow({
            text: result.rawText,
            ...getEnhancementFallbackFeedback(enhanceError, false),
            record: fallbackRecord,
            chatUsage: combineChatUsage(
              cumulativeChatUsage,
              getEnhancementErrorUsage(enhanceError),
            ),
            transcriptionUsage,
            sentAudioDurationMs: result.sentAudioDurationMs,
            flowEpoch,
          });
          if (!isCurrentFlow()) return;
        }
      } else {
        const record = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: result.rawText,
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: result.transcriptionDurationMs,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath,
          status: "success",
        });

        await completePasteFlow({
          text: result.rawText,
          successMessage: t("voiceFlow.pasteSuccess"),
          record,
          chatUsage: null,
          transcriptionUsage,
          sentAudioDurationMs: result.sentAudioDurationMs,
          flowEpoch,
        });
        if (!isCurrentFlow()) return;

        writeInfoLog(
          `useVoiceFlowStore: pasted text (skipped enhancement, length=${result.rawText.length}), recordingDurationMs=${Math.round(
            recordingDurationMs,
          )}, transcriptionDurationMs=${Math.round(result.transcriptionDurationMs)}`,
        );
      }
    } catch (error) {
      if (!isCurrentFlow()) return;
      // 若尚未在正常流程中 await 過（例如例外發生在那之前），這裡補上，
      // 確保仍能拿到已在背景完成的錄音檔路徑（perf 稽核 F4）。
      audioFilePath = (await saveRecordingFilePromise) ?? audioFilePath;
      if (!isCurrentFlow()) return;
      // AC2: API 錯誤時仍寫入 failed 記錄（如果有 audioFilePath）
      if (audioFilePath) {
        const failedRecord = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: "",
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: 0,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath,
          status: "failed",
        });
        void saveTranscriptionRecord(failedRecord);

        // 設定重送狀態（API 錯誤：暫時性問題，重送有意義）
        lastFailedTranscriptionId.value = transcriptionId;
        lastFailedAudioFilePath.value = audioFilePath;
        lastFailedRecordingDurationMs.value = recordingDurationMs;
        lastFailedPeakEnergyLevel.value = peakEnergyLevel;
        lastFailedRmsEnergyLevel.value = rmsEnergyLevel;
      }

      const userMessage = getTranscriptionErrorMessage(error);
      const technicalMessage = extractErrorMessage(error);
      failRecordingFlow(
        userMessage,
        `useVoiceFlowStore: stop recording failed: ${technicalMessage}`,
        error,
      );
    }
  }

  async function handleEditModeFlow(params: {
    voiceInstruction: string;
    selectedText: string;
    transcriptionId: string;
    recordingDurationMs: number;
    transcriptionDurationMs: number;
    audioFilePath: string | null;
    sentAudioDurationMs: number;
    transcriptionUsage: TranscriptionUsageSnapshot;
  }) {
    const flowEpoch = recordingEpoch;
    const isCurrentFlow = () =>
      recordingEpoch === flowEpoch && !isAborted.value;
    transitionTo("editing", t("voiceFlow.editing"));
    const editStartTime = performance.now();

    try {
      const settingsStore = useSettingsStore();
      await settingsStore.refreshLlmApiKey();
      if (!isCurrentFlow()) return;
      const llmCfg = await settingsStore.getLlmRequestConfig();
      if (!isCurrentFlow()) return;
      if (!llmCfg.apiKey) {
        throw new Error(t("errors.apiKeyMissing"));
      }

      const locale = i18n.global.locale.value as SupportedLocale;
      const basePrompt = getEditModePromptForLocale(locale);
      const systemPrompt = buildSystemPrompt(
        `${basePrompt}\n\n<instruction>\n${params.voiceInstruction}\n</instruction>`,
      );

      const editResult = await enhanceText(params.selectedText, llmCfg.apiKey, {
        systemPrompt,
        modelId: llmCfg.modelId,
        provider: llmCfg.provider,
        azure: llmCfg.azure,
        signal: abortController?.signal,
        maxTokens: getAzureOperationMaxTokens(
          llmCfg.azure,
          EDIT_MODE_MAX_TOKENS,
        ),
      });
      if (!isCurrentFlow()) return;

      const editDurationMs = performance.now() - editStartTime;

      const record = buildTranscriptionRecord({
        id: params.transcriptionId,
        rawText: params.voiceInstruction,
        processedText: editResult.text,
        recordingDurationMs: params.recordingDurationMs,
        transcriptionDurationMs: params.transcriptionDurationMs,
        enhancementDurationMs: editDurationMs,
        wasEnhanced: true,
        audioFilePath: params.audioFilePath,
        status: "success",
        isEditMode: true,
        editSourceText: params.selectedText,
      });

      writeInfoLog(`Edit mode result: "${editResult.text}"`);

      await completePasteFlow({
        text: editResult.text,
        successMessage: t("voiceFlow.editSuccess"),
        record,
        chatUsage: editResult.usage,
        transcriptionUsage: params.transcriptionUsage,
        sentAudioDurationMs: params.sentAudioDurationMs,
        flowEpoch,
      });
      if (!isCurrentFlow()) return;

      writeInfoLog(
        `useVoiceFlowStore: edit mode completed, instruction="${params.voiceInstruction}", editDurationMs=${Math.round(editDurationMs)}`,
      );
    } catch (editError) {
      if (!isCurrentFlow()) return;
      writeErrorLog(
        `useVoiceFlowStore: edit mode failed: ${extractErrorMessage(editError)}`,
      );
      captureError(editError, { source: "voice-flow", step: "edit-mode" });

      // 編輯失敗不貼上任何東西（避免語音指令覆蓋選取文字）
      failRecordingFlow(
        t("voiceFlow.editFailed"),
        `useVoiceFlowStore: edit mode LLM call failed`,
        editError,
      );
    } finally {
      if (isCurrentFlow()) {
        editSourceText.value = null;
      }
    }
  }

  async function handleRetryTranscription() {
    if (!lastFailedAudioFilePath.value || !lastFailedTranscriptionId.value) {
      return;
    }

    isAborted.value = false;
    abortController = new AbortController();
    isRetryAttempt.value = true;
    clearAutoHideTimer();
    transitionTo("transcribing", t("voiceFlow.transcribing"));

    const filePath = lastFailedAudioFilePath.value;
    const transcriptionId = lastFailedTranscriptionId.value;
    const recordingDurationMs = lastFailedRecordingDurationMs.value;
    const flowEpoch = recordingEpoch;
    const isCurrentFlow = () =>
      recordingEpoch === flowEpoch && !isAborted.value;

    try {
      const settingsStore = useSettingsStore();
      // 跨視窗：HUD 可能持有過期或空的金鑰，依轉錄 provider 補刷一次
      if (!settingsStore.hasWhisperConfig) {
        await settingsStore.refreshTranscriptionApiKey();
        if (!isCurrentFlow()) return;
      }

      const whisperCfg = await settingsStore.getWhisperRequestConfig();
      if (!isCurrentFlow()) return;
      if (!whisperCfg.apiKey) {
        transitionTo("error", t("errors.apiKeyMissing"));
        playSoundIfEnabled("play_error_sound");
        lastFailedAudioFilePath.value = null;
        isRetryAttempt.value = false;
        return;
      }

      const vocabularyStore = useVocabularyStore();
      const transcriptionTermLimit =
        whisperCfg.provider === "mai"
          ? (findMaiTranscriptionModelConfig(whisperCfg.modelId)
              ?.maxVocabularyTerms ?? 50)
          : 50;
      // 轉錄詞彙依模型上限查詢並重用；LLM 整理仍另外截斷為 50。
      const whisperTermList =
        await vocabularyStore.getTopTermListByWeight(transcriptionTermLimit);
      if (!isCurrentFlow()) return;
      const hasVocabulary = whisperTermList.length > 0;

      const result = await invoke<TranscriptionResult>(
        "retranscribe_from_file",
        {
          filePath,
          apiKey: whisperCfg.apiKey,
          vocabularyTermList: hasVocabulary ? whisperTermList : null,
          modelId: whisperCfg.modelId,
          language: settingsStore.getWhisperLanguageCode(),
          provider: whisperCfg.provider,
          endpoint: whisperCfg.endpoint ?? null,
          deployment: whisperCfg.deployment ?? null,
          apiVersion: whisperCfg.apiVersion ?? null,
          authMode: whisperCfg.authMode ?? null,
          candidateLocales:
            whisperCfg.provider === "mai" ? whisperCfg.candidateLocales : null,
          transcribeStyle:
            whisperCfg.provider === "mai" ? whisperCfg.transcribeStyle : null,
        },
      );
      if (!isCurrentFlow()) return;

      // 重送路徑同樣以請求當下的 provider/model + 回報 token 作為用量快照
      const retryTranscriptionUsage: TranscriptionUsageSnapshot = {
        model: whisperCfg.modelId,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
      };

      const retryWhisperRawText = result.rawText;
      writeInfoLog(`重送轉錄原文: "${retryWhisperRawText}"`);

      if (isEmptyTranscription(retryWhisperRawText)) {
        const permissionMessage = await permissionAwareMicrophoneMessage(
          t("voiceFlow.retryFailed"),
          flowEpoch,
        );
        if (permissionMessage === null) return;
        // 重送也失敗 → 不再提供重送
        transitionTo("error", permissionMessage);
        playSoundIfEnabled("play_error_sound");
        lastFailedAudioFilePath.value = null;
        isRetryAttempt.value = false;
        return;
      }

      // ── 重送也需幻覺偵測（使用原始錄音的 energy levels）──
      const retryHallucinationResult = detectHallucination({
        rawText: retryWhisperRawText,
        recordingDurationMs,
        peakEnergyLevel: lastFailedPeakEnergyLevel.value,
        rmsEnergyLevel: lastFailedRmsEnergyLevel.value,
        noSpeechProbability: result.noSpeechProbability,
      });

      if (retryHallucinationResult.isHallucination) {
        writeInfoLog(
          `useVoiceFlowStore: retry hallucination detected (reason=${retryHallucinationResult.reason})`,
        );
        const permissionMessage = await permissionAwareMicrophoneMessage(
          t("voiceFlow.retryFailed"),
          flowEpoch,
        );
        if (permissionMessage === null) return;
        transitionTo("error", permissionMessage);
        playSoundIfEnabled("play_error_sound");
        lastFailedAudioFilePath.value = null;
        isRetryAttempt.value = false;
        return;
      }

      // #39/#55：同主路徑，重送通過偵測後才套 beforeAI 取代 → 簡→繁
      const replacementStore = useReplacementStore();
      await replacementStore.ensureLoaded();
      if (!isCurrentFlow()) return;
      result.rawText = await applyTranscriptTextTransforms(
        retryWhisperRawText,
        resolveEffectiveTranscriptionLocale(
          settingsStore.selectedTranscriptionLocale,
          settingsStore.selectedLocale,
        ),
        replacementStore.rules,
      );
      if (!isCurrentFlow()) return;

      // 重送成功 → 進入 AI 整理 → 貼上流程
      if (
        !settingsStore.isEnhancementThresholdEnabled ||
        result.rawText.length >= settingsStore.enhancementThresholdCharCount
      ) {
        transitionTo("enhancing", t("voiceFlow.enhancing"));
        const enhancementStartTime = performance.now();

        try {
          await settingsStore.refreshLlmApiKey();
          if (!isCurrentFlow()) return;
          const llmCfg = await settingsStore.getLlmRequestConfig();
          if (!isCurrentFlow()) return;
          if (!llmCfg.apiKey) {
            throw new Error(t("errors.apiKeyMissing"));
          }

          const enhancementTermList = whisperTermList.slice(0, 50);
          const contextOptions = await readEnhancementContext(
            settingsStore.contextInjectionEnabled,
          );
          if (!isCurrentFlow()) return;
          const convertFinalEnhancedOutput =
            shouldConvertFinalEnhancedOutput(settingsStore);
          const azureFamily = llmCfg.azure
            ? findAzureChatModelFamilyConfig(
                getEffectiveAzureChatModelFamilyId(
                  llmCfg.azure.modelFamily,
                ),
              )
            : undefined;
          const enhancementDeadlineAtMs = azureFamily
            ? enhancementStartTime + azureFamily.totalDeadlineMs
            : llmCfg.provider === "groq"
              ? enhancementStartTime + getProviderTimeout(llmCfg.provider)
              : undefined;
          const enhanceResult = await enhanceWithAnomalyGuard(
            result.rawText,
            llmCfg.apiKey,
            {
              systemPrompt: settingsStore.getAiPromptForEnhancement(),
              vocabularyTermList:
                enhancementTermList.length > 0 ? enhancementTermList : undefined,
              modelId: llmCfg.modelId,
              provider: llmCfg.provider,
              azure: llmCfg.azure,
              signal: abortController?.signal,
              deadlineAtMs: enhancementDeadlineAtMs,
              ...contextOptions,
            },
          );
          if (!isCurrentFlow()) return;

          // a5-B shadow：觀測語意漂移（不改行為）
          observeSemanticDrift(result.rawText, enhanceResult.text, "resend", {
            locale: settingsStore.selectedLocale,
            provider: llmCfg.provider,
            model: llmCfg.modelId,
          });

          const enhancementDurationMs =
            performance.now() - enhancementStartTime;

          const record = buildTranscriptionRecord({
            id: transcriptionId,
            rawText: result.rawText,
            processedText: enhanceResult.text,
            recordingDurationMs,
            transcriptionDurationMs: result.transcriptionDurationMs,
            enhancementDurationMs,
            wasEnhanced: !enhanceResult.wasAnomalous,
            audioFilePath: filePath,
            status: "success",
          });

          writeInfoLog(`重送 AI 整理: "${enhanceResult.text}"`);

          const pasteText = await completePasteFlow({
            text: enhanceResult.text,
            successMessage: t("voiceFlow.pasteSuccess"),
            record,
            chatUsage: enhanceResult.usage,
            transcriptionUsage: retryTranscriptionUsage,
            skipRecordSaving: true,
            sentAudioDurationMs: result.sentAudioDurationMs,
            flowEpoch,
            convertFinalSimplifiedToTraditional:
              !enhanceResult.wasAnomalous && convertFinalEnhancedOutput,
          });
          if (!pasteText) return;

          // 貼上成功後即使世代變動仍補寫歷史與用量（避免已貼字卻漏記）
          const historyStore = useHistoryStore();
          void historyStore
            .updateTranscriptionOnRetrySuccess({
              id: transcriptionId,
              rawText: result.rawText,
              processedText: pasteText,
              transcriptionDurationMs: Math.round(
                result.transcriptionDurationMs,
              ),
              enhancementDurationMs: Math.round(enhancementDurationMs),
              wasEnhanced: !enhanceResult.wasAnomalous,
              charCount: result.rawText.length,
            })
            .then(() => {
              saveApiUsageRecordList(
                record,
                enhanceResult.usage,
                retryTranscriptionUsage,
                result.sentAudioDurationMs,
              );
            })
            .catch((err) =>
              writeErrorLog(
                `useVoiceFlowStore: updateTranscriptionOnRetrySuccess failed: ${extractErrorMessage(err)}`,
              ),
            );
          if (!isCurrentFlow()) return;
        } catch (enhanceError) {
          if (!isCurrentFlow()) return;
          const fallbackEnhancementDurationMs =
            performance.now() - enhancementStartTime;
          writeErrorLog(
            `useVoiceFlowStore: retry AI enhancement failed: ${getEnhancementErrorMessage(enhanceError)}${getEnhancementRateLimitLog(enhanceError)}`,
          );
          captureError(enhanceError, {
            source: "voice-flow",
            step: "retry-enhancement",
          });

          const fallbackRecord = buildTranscriptionRecord({
            id: transcriptionId,
            rawText: result.rawText,
            processedText: null,
            recordingDurationMs,
            transcriptionDurationMs: result.transcriptionDurationMs,
            enhancementDurationMs: fallbackEnhancementDurationMs,
            wasEnhanced: false,
            audioFilePath: filePath,
            status: "success",
          });
          const failedChatUsage = getEnhancementErrorUsage(enhanceError);

          const pasteText = await completePasteFlow({
            text: result.rawText,
            ...getEnhancementFallbackFeedback(enhanceError, true),
            record: fallbackRecord,
            chatUsage: failedChatUsage,
            transcriptionUsage: retryTranscriptionUsage,
            skipRecordSaving: true,
            sentAudioDurationMs: result.sentAudioDurationMs,
            flowEpoch,
          });
          if (!pasteText) return;

          const historyStore = useHistoryStore();
          void historyStore
            .updateTranscriptionOnRetrySuccess({
              id: transcriptionId,
              rawText: pasteText,
              processedText: null,
              transcriptionDurationMs: Math.round(
                result.transcriptionDurationMs,
              ),
              enhancementDurationMs: Math.round(fallbackEnhancementDurationMs),
              wasEnhanced: false,
              charCount: pasteText.length,
            })
            .then(() => {
              saveApiUsageRecordList(
                fallbackRecord,
                failedChatUsage,
                retryTranscriptionUsage,
                result.sentAudioDurationMs,
              );
            })
            .catch((err) =>
              writeErrorLog(
                `useVoiceFlowStore: updateTranscriptionOnRetrySuccess failed: ${extractErrorMessage(err)}`,
              ),
            );
          if (!isCurrentFlow()) return;
        }
      } else {
        // 不需要 AI 整理
        const record = buildTranscriptionRecord({
          id: transcriptionId,
          rawText: result.rawText,
          processedText: null,
          recordingDurationMs,
          transcriptionDurationMs: result.transcriptionDurationMs,
          enhancementDurationMs: null,
          wasEnhanced: false,
          audioFilePath: filePath,
          status: "success",
        });

        const pasteText = await completePasteFlow({
          text: result.rawText,
          successMessage: t("voiceFlow.pasteSuccess"),
          record,
          chatUsage: null,
          transcriptionUsage: retryTranscriptionUsage,
          skipRecordSaving: true,
          sentAudioDurationMs: result.sentAudioDurationMs,
          flowEpoch,
        });
        if (!pasteText) return;

        const historyStore = useHistoryStore();
        void historyStore
          .updateTranscriptionOnRetrySuccess({
            id: transcriptionId,
            rawText: pasteText,
            processedText: null,
            transcriptionDurationMs: Math.round(result.transcriptionDurationMs),
            enhancementDurationMs: null,
            wasEnhanced: false,
            charCount: pasteText.length,
          })
          .then(() => {
            saveApiUsageRecordList(
              record,
              null,
              retryTranscriptionUsage,
              result.sentAudioDurationMs,
            );
          })
          .catch((err) =>
            writeErrorLog(
              `useVoiceFlowStore: updateTranscriptionOnRetrySuccess failed: ${extractErrorMessage(err)}`,
            ),
          );
        if (!isCurrentFlow()) return;
      }

      // 重送成功 → 重置所有重送狀態
      lastFailedTranscriptionId.value = null;
      lastFailedAudioFilePath.value = null;
      lastFailedRecordingDurationMs.value = 0;
      isRetryAttempt.value = false;
    } catch (error) {
      if (!isCurrentFlow()) return;
      // 重送也失敗（API 錯誤等）→ 不再提供重送
      transitionTo("error", t("voiceFlow.retryFailed"));
      playSoundIfEnabled("play_error_sound");
      lastFailedAudioFilePath.value = null;
      isRetryAttempt.value = false;
      writeErrorLog(
        `useVoiceFlowStore: retry transcription failed: ${extractErrorMessage(error)}`,
      );
      captureError(error, {
        source: "voice-flow",
        step: "retry-transcription",
      });
    }
  }

  async function initialize() {
    const settingsStore = useSettingsStore();
    writeInfoLog("useVoiceFlowStore: initializing");

    await settingsStore.loadSettings();

    const listeners = await Promise.all([
      listenToEvent(ESCAPE_PRESSED, () => {
        handleEscapeAbort();
      }),
      listenToEvent(HOTKEY_PRESSED, () => {
        void handleStartRecording();
      }),
      listenToEvent(HOTKEY_RELEASED, () => {
        void handleStopRecording();
      }),
      listenToEvent<HotkeyEventPayload>(HOTKEY_TOGGLED, (event) => {
        if (event.payload.action === "start") {
          void handleStartRecording();
          return;
        }

        if (event.payload.action === "stop") {
          void handleStopRecording();
        }
      }),
      listenToEvent<QualityMonitorResultPayload>(
        QUALITY_MONITOR_RESULT,
        (event) => {
          lastWasModified.value = event.payload.wasModified;
          writeInfoLog(
            `useVoiceFlowStore: quality monitor result: wasModified=${event.payload.wasModified}`,
          );
        },
      ),
      listenToEvent(HOTKEY_MODE_TOGGLE, () => {
        handleDoubleTapModeToggle();
      }),
      listenToEvent<HotkeyErrorPayload>(HOTKEY_ERROR, (event) => {
        const hudMessage = getHotkeyErrorMessage(event.payload.error);
        if (
          event.payload.error === HOTKEY_ERROR_CODES.ACCESSIBILITY_PERMISSION
        ) {
          void (async () => {
            try {
              const mainWindow = await Window.getByLabel("main-window");
              if (!mainWindow) return;
              await mainWindow.show();
              await mainWindow.setFocus();
            } catch (err) {
              writeErrorLog(
                `useVoiceFlowStore: show/focus main-window failed: ${extractErrorMessage(err)}`,
              );
            }
          })();
        }
        transitionTo("error", hudMessage);
        playSoundIfEnabled("play_error_sound");
        writeErrorLog(
          `useVoiceFlowStore: hotkey error: ${event.payload.message}`,
        );
      }),
    ]);
    unlistenFunctions.push(...listeners);

    // Defensive: once listeners are registered (so a trigger during startup has a consumer),
    // ensure the hook starts with ESC capture disabled, clearing any stale flag.
    void invoke("set_hotkey_capture_active", { active: false }).catch(() => {});
  }

  function cleanup() {
    clearAutoHideTimer();
    clearCollapseHideTimer();
    clearDelayedMuteTimer();
    clearLearnedHideTimer();
    clearDoubleTapTimer();
    clearModeSwitchLabelTimer();
    stopMonitorPolling();
    stopElapsedTimer();
    invalidateCorrectionMonitor();

    // Defensive: never leave the Windows hook capturing ESC after teardown.
    void invoke("set_hotkey_capture_active", { active: false }).catch(() => {});

    for (const unlisten of unlistenFunctions) {
      unlisten();
    }
    unlistenFunctions.length = 0;
  }

  return {
    status,
    message,
    recordingElapsedSeconds,
    lastWasModified,
    canRetry,
    modeSwitchLabel,
    isEditMode,
    initialize,
    cleanup,
    handleRetryTranscription,
    transitionTo,
  };
});
