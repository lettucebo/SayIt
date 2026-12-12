import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../src/i18n";

const { mockInvoke, settingsState } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  settingsState: {
    hasWhisperConfig: false,
    isSmartDictionaryEnabled: false,
    hasLlmApiKey: false,
    transcriptionProviderGroup: "groq",
    selectedLlmProviderId: "groq",
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => settingsState,
}));

import PermissionHealthCard from "../../src/components/PermissionHealthCard.vue";
import { usePermissionStatusStore } from "../../src/stores/usePermissionStatusStore";

enableAutoUnmount(afterEach);

const READY_STATUS = {
  accessibility: "granted" as const,
  inputMonitoring: "granted" as const,
  microphone: "granted" as const,
  monitorsReady: true,
};

async function mountCard(options: {
  beforeMount?: (store: ReturnType<typeof usePermissionStatusStore>) => void;
  expectedStatus?: typeof READY_STATUS & { monitorsReady: boolean };
} = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/settings", component: { template: "<div />" } },
    ],
  });
  await router.push("/settings?section=general");
  await router.isReady();
  const store = usePermissionStatusStore();
  options.beforeMount?.(store);
  const wrapper = mount(PermissionHealthCard, {
    global: {
      plugins: [i18n, pinia, router],
    },
  });
  await vi.waitFor(() =>
    expect(store.status).toEqual(options.expectedStatus ?? READY_STATUS),
  );
  return { wrapper, store, router };
}

beforeEach(() => {
  settingsState.hasWhisperConfig = false;
  settingsState.isSmartDictionaryEnabled = false;
  settingsState.hasLlmApiKey = false;
  mockInvoke.mockReset().mockImplementation((command: string) => {
    if (command === "get_permission_status") {
      return Promise.resolve(READY_STATUS);
    }
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PermissionHealthCard", () => {
  it("[P0] 以固定 id、固定回饋錨點與必要／可選列渲染", async () => {
    const { wrapper } = await mountCard();
    expect(wrapper.attributes("id")).toBe("permission-health");
    expect(wrapper.attributes("data-testid")).toBe("permission-health-card");
    expect(wrapper.findAll('[data-testid^="permission-health-row-"]')).toHaveLength(6);
    expect(wrapper.get('[data-testid="permission-health-feedback"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="permission-health-row-transcriptionKey"]').text())
      .toContain(i18n.global.t("permissionHealth.rows.transcriptionKey.title"));
    expect(wrapper.get('[data-testid="permission-health-row-dictionary"]').text())
      .toContain(i18n.global.t("permissionHealth.optional"));
  });

  it("[P0] 權限列可開啟白名單隱私設定 pane", async () => {
    const { wrapper, store } = await mountCard();
    store.status = { ...READY_STATUS, microphone: "denied" };
    await wrapper.vm.$nextTick();
    const row = wrapper.get('[data-testid="permission-health-row-microphone"]');
    await row.get("button").trigger("click");
    expect(mockInvoke).toHaveBeenCalledWith("open_privacy_settings", {
      pane: "microphone",
    });
  });

  it("[P0] 連線與智慧字典列導向 provider/workflow 目標", async () => {
    const { wrapper, router } = await mountCard();
    const transcription =
      wrapper.get('[data-testid="permission-health-row-transcriptionKey"]');
    await transcription.get("button").trigger("click");
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe(
        "/settings?section=connections&connection=groq&workflow=transcription",
      );
    });

    await router.push("/settings?section=general");
    const dictionary =
      wrapper.get('[data-testid="permission-health-row-dictionary"]');
    await dictionary.get("button").trigger("click");
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe(
        "/settings?section=ai#smart-dictionary-toggle",
      );
    });
  });

  it("[P0] recovery 失敗顯示未簽名 macOS 指引且回饋不隨 monitors 列卸載", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const { wrapper, store } = await mountCard();
    store.status = { ...READY_STATUS, monitorsReady: false };
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") {
        return Promise.resolve({ ...READY_STATUS, monitorsReady: false });
      }
      if (command === "ensure_input_monitors") {
        return Promise.reject(new Error("still draining"));
      }
      return Promise.resolve(undefined);
    });
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="permission-health-retry"]').trigger("click");
    await vi.waitFor(() => {
      expect(wrapper.get('[data-testid="permission-health-feedback"]').text())
        .toContain(i18n.global.t("permissionHealth.recoveryFailedMac"));
    });
    store.status = { ...READY_STATUS };
    store.recoveryFailed = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="permission-health-feedback"]').exists()).toBe(true);
    await vi.waitFor(() =>
      expect(wrapper.get('[data-testid="permission-health-feedback"]').text()).toBe(""),
    );
  });

  it("[P0] 掛載前已失敗時立即顯示未簽名 macOS 指引", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const degradedStatus = { ...READY_STATUS, monitorsReady: false };
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") {
        return Promise.resolve(degradedStatus);
      }
      return Promise.resolve(undefined);
    });

    const { wrapper } = await mountCard({
      expectedStatus: degradedStatus,
      beforeMount: (store) => {
        store.status = degradedStatus;
        store.recoveryFailed = true;
      },
    });

    expect(wrapper.get('[data-testid="permission-health-feedback"]').text())
      .toContain(i18n.global.t("permissionHealth.recoveryFailedMac"));
  });

  it("[P0] 輔助使用已允許但監聽未就緒時仍保留系統設定捷徑", async () => {
    const degradedStatus = { ...READY_STATUS, monitorsReady: false };
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") {
        return Promise.resolve(degradedStatus);
      }
      return Promise.resolve(undefined);
    });

    const { wrapper } = await mountCard({
      expectedStatus: degradedStatus,
      beforeMount: (store) => {
        store.status = degradedStatus;
        store.recoveryFailed = true;
      },
    });

    const button = wrapper.get(
      '[data-testid="permission-health-open-accessibility"]',
    );
    await button.trigger("click");
    expect(mockInvoke).toHaveBeenCalledWith("open_privacy_settings", {
      pane: "accessibility",
    });
  });
});
