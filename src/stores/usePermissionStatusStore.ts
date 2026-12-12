import { invoke } from "@tauri-apps/api/core";
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import type {
  PermissionStatus,
  PrivacySettingsPane,
} from "../types/permissions";
import { useSettingsStore } from "./useSettingsStore";

const VISIBLE_POLL_INTERVAL_MS = 2_000;
const HIDDEN_POLL_INTERVAL_MS = 10_000;

export const usePermissionStatusStore = defineStore(
  "permission-status",
  () => {
    const settingsStore = useSettingsStore();
    const status = ref<PermissionStatus | null>(null);
    const recoveryFailed = ref(false);
    const isQuerying = ref(false);
    const isRecovering = ref(false);

    let subscriberCount = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let queryPromise: Promise<PermissionStatus> | null = null;
    let recoveryPromise: Promise<boolean> | null = null;
    let autoRecoverySuppressed = false;

    const requiresBackgroundPolling = computed(() => {
      const current = status.value;
      return (
        !current ||
        !current.monitorsReady ||
        current.accessibility === "denied" ||
        current.inputMonitoring === "denied" ||
        current.microphone === "denied" ||
        !settingsStore.hasWhisperConfig
      );
    });

    function isVisible(): boolean {
      return typeof document === "undefined" || !document.hidden;
    }

    function applyStatus(next: PermissionStatus): PermissionStatus {
      const previous = status.value;
      if (next.monitorsReady) {
        recoveryFailed.value = false;
        autoRecoverySuppressed = false;
      } else if (
        previous &&
        (next.accessibility !== previous.accessibility ||
          next.inputMonitoring !== previous.inputMonitoring)
      ) {
        // 權限切換後允許再次自動嘗試恢復，同時保留既有失敗提示直到監聽真正就緒
        autoRecoverySuppressed = false;
      }
      status.value = next;
      return next;
    }

    function query(): Promise<PermissionStatus> {
      if (queryPromise) return queryPromise;
      isQuerying.value = true;
      queryPromise = invoke<PermissionStatus>("get_permission_status")
        .then(applyStatus)
        .finally(() => {
          queryPromise = null;
          isQuerying.value = false;
        });
      return queryPromise;
    }

    async function ensure(force = false): Promise<boolean> {
      if (recoveryPromise) return recoveryPromise;
      if (!force && autoRecoverySuppressed) return false;

      isRecovering.value = true;
      recoveryPromise = invoke<void>("ensure_input_monitors")
        .then(async () => {
          await query();
          const ready = status.value?.monitorsReady === true;
          recoveryFailed.value = !ready;
          autoRecoverySuppressed = !ready;
          return ready;
        })
        .catch(() => {
          recoveryFailed.value = true;
          autoRecoverySuppressed = true;
          return false;
        })
        .finally(() => {
          recoveryPromise = null;
          isRecovering.value = false;
        });
      return recoveryPromise;
    }

    async function refresh(): Promise<void> {
      const next = await query().catch(() => null);
      if (
        next &&
        isVisible() &&
        next.accessibility === "granted" &&
        !next.monitorsReady &&
        !autoRecoverySuppressed
      ) {
        await ensure();
      }
    }

    function clearPollTimer() {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    }

    function schedulePoll() {
      clearPollTimer();
      if (subscriberCount === 0) return;
      const visible = isVisible();
      if (!visible && !requiresBackgroundPolling.value) return;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void refresh().finally(schedulePoll);
      }, visible ? VISIBLE_POLL_INTERVAL_MS : HIDDEN_POLL_INTERVAL_MS);
    }

    async function refreshAndSchedule() {
      await refresh();
      schedulePoll();
    }

    function handleFocus() {
      void refreshAndSchedule();
    }

    function handleVisibilityChange() {
      void refreshAndSchedule();
    }

    function subscribe(): () => void {
      subscriberCount += 1;
      if (subscriberCount === 1) {
        if (typeof window !== "undefined") {
          window.addEventListener("focus", handleFocus);
          document.addEventListener("visibilitychange", handleVisibilityChange);
        }
        void refreshAndSchedule();
      }

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        subscriberCount = Math.max(0, subscriberCount - 1);
        if (subscriberCount === 0) {
          clearPollTimer();
          if (typeof window !== "undefined") {
            window.removeEventListener("focus", handleFocus);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
          }
        }
      };
    }

    async function openPrivacySettings(pane: PrivacySettingsPane): Promise<void> {
      await invoke("open_privacy_settings", { pane });
    }

    return {
      status,
      recoveryFailed,
      isQuerying,
      isRecovering,
      requiresBackgroundPolling,
      query,
      refresh,
      ensure,
      subscribe,
      openPrivacySettings,
    };
  },
);
