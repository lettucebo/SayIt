import type { HudStatus, TriggerMode } from "./index";
import type { TranscriptionRecord } from "./transcription";

export interface VoiceFlowStateChangedPayload {
  status: HudStatus;
  message: string;
}

export type TranscriptionCompletedPayload = Pick<
  TranscriptionRecord,
  | "id"
  | "rawText"
  | "processedText"
  | "recordingDurationMs"
  | "transcriptionDurationMs"
  | "enhancementDurationMs"
  | "charCount"
  | "wasEnhanced"
>;

export type SettingsKey =
  | "hotkey"
  | "apiKey"
  | "geminiApiKey"
  | "geminiFreeQuota"
  | "geminiTranscriptionModel"
  | "aiPrompt"
  | "enhancementThreshold"
  | "llmModel"
  | "llmProvider"
  | "whisperModel"
  | "muteOnRecording"
  | "smartDictionaryEnabled"
  | "contextInjectionEnabled"
  | "locale"
  | "transcriptionLocale"
  | "soundEffectsEnabled"
  | "promptMode"
  | "audioInputDevice"
  | "copyTranscriptionToClipboard"
  | "hideDockIcon"
  | "azureConnection"
  | "azureProjectName"
  | "azureChatDeployment"
  | "azureChatModelFamily"
  | "azureChatModelFamilySource"
  | "azureWhisperDeployment"
  | "azureSpeechConnection"
  | "azureTranscriptionResources"
  | "maiCandidateLocales"
  | "maiTranscribeStyle"
  | "maiTranscriptionModel"
  | "azureOmitTemperature"
  | "whisperProvider"
  | "theme"
  | "imported";

export interface SettingsUpdatedPayload {
  key: SettingsKey;
  value: unknown;
}

export interface VocabularyChangedPayload {
  action: "added" | "removed";
  term: string;
}

/** Entra 使用者登入狀態變更。`accountKey` 為 `{tenantId}::{clientId}`。 */
export interface AzureAuthStateChangedPayload {
  signedIn: boolean;
  username: string | null;
  accountKey: string | null;
}

export type ReplacementsChangedPayload = void;

export interface HotkeyEventPayload {
  mode: TriggerMode;
  action: "start" | "stop";
}

export const HOTKEY_ERROR_CODES = {
  ACCESSIBILITY_PERMISSION: "accessibility_permission",
  HOOK_INSTALL_FAILED: "hook_install_failed",
} as const;

export type HotkeyErrorCode =
  (typeof HOTKEY_ERROR_CODES)[keyof typeof HOTKEY_ERROR_CODES];

export interface HotkeyErrorPayload {
  error: HotkeyErrorCode;
  message: string;
}

export interface QualityMonitorResultPayload {
  wasModified: boolean;
}

export interface CorrectionMonitorResultPayload {
  sessionId: string;
  anyKeyPressed: boolean;
  enterPressed: boolean;
  idleTimeout: boolean;
}

export interface VocabularyLearnedPayload {
  termList: string[];
}

export interface RecordingCapturedPayload {
  keycode: number;
  modifiers: import("./settings").ModifierFlag[];
}

export interface RecordingRejectedPayload {
  reason: string;
}
