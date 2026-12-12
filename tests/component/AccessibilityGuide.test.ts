import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import zhTW from "../../src/i18n/locales/zh-TW.json";

const { mockInvoke, permissionStatus, settingsState } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  permissionStatus: {
    accessibility: "denied",
    inputMonitoring: "granted",
    microphone: "granted",
    monitorsReady: false,
  },
  settingsState: { hasWhisperConfig: true },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => settingsState,
}));

import AccessibilityGuide from "../../src/components/AccessibilityGuide.vue";
import { usePermissionStatusStore } from "../../src/stores/usePermissionStatusStore";

enableAutoUnmount(afterEach);

const i18n = createI18n({
  legacy: false,
  locale: "zh-TW",
  messages: { "zh-TW": zhTW },
});

function mountGuide(visible: boolean) {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(AccessibilityGuide, {
    props: { visible },
    global: { plugins: [i18n, pinia] },
  });
}

beforeEach(() => {
  permissionStatus.accessibility = "denied";
  permissionStatus.monitorsReady = false;
  mockInvoke.mockReset().mockImplementation((command: string) => {
    if (command === "get_permission_status") return Promise.resolve({ ...permissionStatus });
    return Promise.resolve(undefined);
  });
});

describe("AccessibilityGuide", () => {
  it("[P0] visible=false 時不應渲染任何內容", () => {
    const wrapper = mountGuide(false);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  });

  it("[P0] visible=true 時應渲染 dialog 並包含 aria 屬性", () => {
    const wrapper = mountGuide(true);
    const dialog = wrapper.find('[role="dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.attributes("aria-modal")).toBe("true");
    expect(dialog.attributes("aria-labelledby")).toBe(
      "accessibility-guide-title",
    );
  });

  it("[P0] 點擊「開啟系統設定」應呼叫 invoke", async () => {
    mockInvoke.mockClear();
    const wrapper = mountGuide(true);

    const primaryButton = wrapper.findAll("button")[0];
    expect(primaryButton.text()).toBe("開啟系統設定");
    await primaryButton.trigger("click");

    expect(mockInvoke).toHaveBeenCalledWith("open_privacy_settings", {
      pane: "accessibility",
    });
  });

  it("[P0] 點擊「稍後設定」應 emit close 事件", async () => {
    const wrapper = mountGuide(true);

    const secondaryButton = wrapper.findAll("button")[1];
    expect(secondaryButton.text()).toBe("稍後設定");
    await secondaryButton.trigger("click");

    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("[P1] Escape 鍵應 emit close 事件", async () => {
    const wrapper = mountGuide(true);

    await wrapper.find('[role="dialog"]').trigger("keydown", { key: "Escape" });

    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("[P0] 共用 store 偵測授權後會 single-flight 恢復並關閉", async () => {
    const wrapper = mountGuide(true);
    const store = usePermissionStatusStore();
    await vi.waitFor(() => {
      expect(store.status?.accessibility).toBe("denied");
    });
    permissionStatus.accessibility = "granted";
    permissionStatus.monitorsReady = true;
    await store.refresh();
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("ensure_input_monitors");
      expect(wrapper.emitted("close")).toHaveLength(1);
    });
  });
});
