export type PermissionState =
  | "granted"
  | "denied"
  | "notDetermined"
  | "restricted"
  | "unknown"
  | "notApplicable";

export interface PermissionStatus {
  accessibility: PermissionState;
  inputMonitoring: PermissionState;
  microphone: PermissionState;
  monitorsReady: boolean;
}

export type PrivacySettingsPane =
  | "accessibility"
  | "inputMonitoring"
  | "microphone";
