import { computed, onScopeDispose } from "vue";
import type {
  PermissionState,
  PrivacySettingsPane,
} from "../types/permissions";
import { usePermissionStatusStore } from "../stores/usePermissionStatusStore";
import { useSettingsStore } from "../stores/useSettingsStore";

export type PermissionHealthRowId =
  | "accessibility"
  | "inputMonitoring"
  | "microphone"
  | "monitors"
  | "transcriptionKey"
  | "dictionary"
  | "apiKey";

export type PermissionHealthRowState =
  | PermissionState
  | "ready"
  | "missing"
  | "enabled"
  | "disabled";

export interface PermissionHealthRow {
  id: PermissionHealthRowId;
  state: PermissionHealthRowState;
  problem: boolean;
  optional?: boolean;
  pane?: PrivacySettingsPane;
  showPrivacySettings?: boolean;
  action?: "retry" | "route";
  target?: string;
}

export function usePermissionHealth() {
  const permissionStore = usePermissionStatusStore();
  const settingsStore = useSettingsStore();
  const unsubscribe = permissionStore.subscribe();
  onScopeDispose(unsubscribe);

  const rowList = computed<PermissionHealthRow[]>(() => {
    const status = permissionStore.status;
    const rows: PermissionHealthRow[] = [];
    const permissionRowList: Array<{
      id: "accessibility" | "inputMonitoring" | "microphone";
      pane: PrivacySettingsPane;
    }> = [
      { id: "accessibility", pane: "accessibility" },
      { id: "inputMonitoring", pane: "inputMonitoring" },
      { id: "microphone", pane: "microphone" },
    ];

    for (const entry of permissionRowList) {
      const state = status?.[entry.id] ?? "unknown";
      rows.push({
        id: entry.id,
        pane: entry.pane,
        state,
        problem: state === "denied",
        showPrivacySettings:
          (state !== "granted" &&
            state !== "restricted" &&
            state !== "notApplicable") ||
          (entry.id === "accessibility" &&
            status?.accessibility === "granted" &&
            !status.monitorsReady),
      });
    }

    if (status?.accessibility === "granted" && !status.monitorsReady) {
      rows.push({
        id: "monitors",
        state: "missing",
        problem: true,
        action: "retry",
      });
    }

    const transcriptionConnection =
      settingsStore.transcriptionProviderGroup === "foundry"
        ? "azure"
        : settingsStore.transcriptionProviderGroup;
    rows.push({
      id: "transcriptionKey",
      state: settingsStore.hasWhisperConfig ? "ready" : "missing",
      problem: !settingsStore.hasWhisperConfig,
      action: "route",
      target: `/settings?section=connections&connection=${transcriptionConnection}&workflow=transcription`,
    });
    rows.push({
      id: "dictionary",
      state: settingsStore.isSmartDictionaryEnabled ? "enabled" : "disabled",
      problem: false,
      optional: true,
      action: "route",
      target: "/settings?section=ai#smart-dictionary-toggle",
    });
    rows.push({
      id: "apiKey",
      state: settingsStore.hasLlmApiKey ? "ready" : "missing",
      problem: false,
      optional: true,
      action: "route",
      target: `/settings?section=connections&connection=${settingsStore.selectedLlmProviderId}&workflow=enhancement`,
    });
    return rows;
  });

  const count = computed(
    () => rowList.value.filter((row) => row.problem).length,
  );

  return {
    permissionStore,
    status: computed(() => permissionStore.status),
    recoveryFailed: computed(() => permissionStore.recoveryFailed),
    isRecovering: computed(() => permissionStore.isRecovering),
    rowList,
    count,
  };
}
