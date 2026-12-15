import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// ── Mocks（vi.hoisted 確保工廠可安全引用）─────────────────────────────────────

const h = vi.hoisted(() => {
  const mockStoreData = new Map<string, unknown>();
  return {
    mockStoreData,
    mockStoreGet: vi.fn(async (key: string) => mockStoreData.get(key)),
    mockStoreSet: vi.fn(async (key: string, value: unknown) => {
      mockStoreData.set(key, value);
    }),
    mockStoreDelete: vi.fn(async (key: string) => {
      mockStoreData.delete(key);
    }),
    mockStoreSave: vi.fn().mockResolvedValue(undefined),
    mockInvoke: vi.fn().mockResolvedValue(undefined),
    mockEmit: vi.fn().mockResolvedValue(undefined),
    mockEnable: vi.fn().mockResolvedValue(undefined),
    mockDisable: vi.fn().mockResolvedValue(undefined),
    mockIsEnabled: vi.fn().mockResolvedValue(false),
    mockClearAzureTokenCache: vi.fn(),
  };
});

vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(async () => ({
    get: h.mockStoreGet,
    set: h.mockStoreSet,
    delete: h.mockStoreDelete,
    save: h.mockStoreSave,
  })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: h.mockInvoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: h.mockEmit,
}));

vi.mock("@tauri-apps/plugin-autostart", () => ({
  enable: h.mockEnable,
  disable: h.mockDisable,
  isEnabled: h.mockIsEnabled,
}));

vi.mock("../../src/lib/azureAuth", () => ({
  clearAzureTokenCache: h.mockClearAzureTokenCache,
  getAzureAccessToken: vi.fn(),
  getAzureScopeForApiKind: vi.fn(() => "scope"),
}));

import { useSettingsStore } from "../../src/stores/useSettingsStore";
import type { SettingsPayload } from "../../src/lib/settingsTransfer";

describe("useSettingsStore — exportSettings / importSettings", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    h.mockStoreData.clear();
    h.mockStoreGet.mockClear();
    h.mockStoreSet.mockClear();
    h.mockStoreDelete.mockClear();
    h.mockStoreSave.mockClear();
    h.mockInvoke.mockClear().mockResolvedValue(undefined);
    h.mockEmit.mockClear().mockResolvedValue(undefined);
    h.mockEnable.mockClear().mockResolvedValue(undefined);
    h.mockDisable.mockClear().mockResolvedValue(undefined);
    h.mockIsEnabled.mockClear().mockResolvedValue(false);
    h.mockClearAzureTokenCache.mockClear();
  });

  describe("exportSettings", () => {
    it("[P0] 含 autoStartEnabled 合成欄位、排除內部旗標", async () => {
      h.mockStoreData.set("hotkeyTriggerKey", "option");
      h.mockStoreData.set("groqApiKey", "gsk_secret");
      h.mockStoreData.set("debugLogEnabled", true);
      h.mockStoreData.set("debugLogRetentionDays", 14);
      h.mockStoreData.set("lastSeenVersion", "9.9.9"); // 內部旗標，不應匯出
      h.mockStoreData.set("llmMigratedFromKimiK2", true); // 內部旗標

      const store = useSettingsStore();
      const exported = await store.exportSettings(false);

      expect(exported.hotkeyTriggerKey).toBe("option");
      expect(exported.groqApiKey).toBe("gsk_secret");
      expect(exported.debugLogEnabled).toBe(true);
      expect(exported.debugLogRetentionDays).toBe(14);
      expect(exported).toHaveProperty("autoStartEnabled");
      expect(exported).not.toHaveProperty("lastSeenVersion");
      expect(exported).not.toHaveProperty("llmMigratedFromKimiK2");
    });

    it("[P0] excludeSecrets=true 剔除金鑰、保留非敏感設定", async () => {
      h.mockStoreData.set("groqApiKey", "gsk_secret");
      h.mockStoreData.set("azureClientSecret", "secret");
      h.mockStoreData.set("muteOnRecording", true);

      const store = useSettingsStore();
      const exported = await store.exportSettings(true);

      expect(exported).not.toHaveProperty("groqApiKey");
      expect(exported).not.toHaveProperty("azureClientSecret");
      expect(exported.muteOnRecording).toBe(true);
    });

    it("[P0] excludeSecrets=true 時停用 Azure、provider 退回 groq（避免缺憑證壞掉狀態）", async () => {
      h.mockStoreData.set("azureEnabled", true);
      h.mockStoreData.set("whisperProviderId", "azure");
      h.mockStoreData.set("llmProviderId", "azure");
      h.mockStoreData.set("azureApiKey", "secret");

      const store = useSettingsStore();
      const exported = await store.exportSettings(true);

      expect(exported).not.toHaveProperty("azureApiKey");
      expect(exported.azureEnabled).toBe(false);
      expect(exported.whisperProviderId).toBe("groq");
      expect(exported.llmProviderId).toBe("groq");
    });
  });

  describe("importSettings 副作用（防 raw-set 退化）", () => {
    it("[P0] 寫回白名單 key 並忽略內部旗標與未知 key", async () => {
      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      const payload: SettingsPayload = {
        hotkeyTriggerKey: "command",
        hotkeyTriggerMode: "toggle",
        muteOnRecording: false,
        lastSeenVersion: "9.9.9", // 內部旗標 → 忽略
        bogusKey: "x", // 未知 key → 忽略
      };
      await store.importSettings(payload);

      expect(h.mockStoreData.get("hotkeyTriggerKey")).toBe("command");
      expect(h.mockStoreData.get("muteOnRecording")).toBe(false);
      expect(h.mockStoreData.has("lastSeenVersion")).toBe(false);
      expect(h.mockStoreData.has("bogusKey")).toBe(false);
      expect(h.mockStoreSave).toHaveBeenCalled();
    });

    it("[P0] store 匯入邊界也必須清洗損壞的快捷鍵設定", async () => {
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        hotkeyTriggerKey: "not-a-hotkey",
        hotkeyTriggerMode: "not-a-mode",
      });

      expect(h.mockStoreData.has("hotkeyTriggerKey")).toBe(false);
      expect(h.mockStoreData.has("hotkeyTriggerMode")).toBe(false);
      expect(store.hotkeyConfig?.triggerKey).toBe("rightAlt");
      expect(store.hotkeyConfig?.triggerMode).toBe("hold");
    });

    it("[P0] 匯入後向 Rust 重新註冊熱鍵（update_hotkey_config）", async () => {
      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      await store.importSettings({
        hotkeyTriggerKey: "command",
        hotkeyTriggerMode: "toggle",
      });

      expect(h.mockInvoke).toHaveBeenCalledWith(
        "update_hotkey_config",
        expect.objectContaining({ triggerKey: "command" }),
      );
    });

    it("[P0] 匯入後清除 Azure token 快取", async () => {
      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      await store.importSettings({ azureApiKey: "new-key" });
      expect(h.mockClearAzureTokenCache).toHaveBeenCalled();
    });

    it("[P0] 匯入開啟除錯記錄時應立即同步 Rust", async () => {
      const store = useSettingsStore();
      await store.loadSettings();
      h.mockInvoke.mockClear();

      await store.importSettings({ debugLogEnabled: true });

      expect(h.mockInvoke).toHaveBeenCalledWith("set_file_logging_enabled", {
        enabled: true,
      });
    });

    it("[P0] 匯入關閉除錯記錄時應立即同步 Rust", async () => {
      h.mockStoreData.set("debugLogEnabled", true);
      const store = useSettingsStore();
      await store.loadSettings();
      h.mockInvoke.mockClear();

      await store.importSettings({ debugLogEnabled: false });

      expect(h.mockInvoke).toHaveBeenCalledWith("set_file_logging_enabled", {
        enabled: false,
      });
    });

    it("[P0] 舊備份換 chat deployment 卻缺 profile 時不得沿用本機 profile", async () => {
      h.mockStoreData.set("azureChatModelFamily", "deepseek");
      h.mockStoreData.set("azureChatModelFamilySource", "auto");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        azureChatDeployment: "legacy-gpt-deployment",
        azureOmitTemperature: false,
      });

      expect(h.mockStoreData.get("azureChatModelFamily")).toBe("azure-openai");
      expect(h.mockStoreData.get("azureChatModelFamilySource")).toBe("manual");
      expect(store.azureChatModelFamily).toBe("azure-openai");
      expect(store.azureChatModelFamilySource).toBe("manual");
    });

    it("[P0] 舊 MAI 備份缺模型鍵 → 明確補寫 2.5（不得沿用本機 v2）", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-2");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        whisperProviderId: "mai",
        azureEnabled: true,
      });

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2.5",
      );
      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2.5");
    });

    it("[P0] 備份帶已退役 1.5 → 正規化為 2.5 並覆寫本機 v2", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-2");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        whisperProviderId: "mai",
        azureEnabled: true,
        maiTranscriptionModelId: "mai-transcribe-1.5",
      });

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2.5",
      );
      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2.5");
    });

    it("[P0] 備份帶 mai-transcribe-2 → 原樣保留", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-2.5");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        whisperProviderId: "mai",
        azureEnabled: true,
        maiTranscriptionModelId: "mai-transcribe-2",
      });

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2",
      );
      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2");
    });

    it("[P0] 舊備份但未使用 MAI → 不動本機既有模型選擇", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-2");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({ whisperProviderId: "groq" });

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2",
      );
    });

    // 原始備份帶 key 但值無效時，不可誤判成舊備份缺 key。
    it("[P0] 備份帶非法模型值 → 保留本機 v2", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-2");
      const store = useSettingsStore();
      await store.loadSettings();

      await store.importSettings({
        whisperProviderId: "mai",
        azureEnabled: true,
        maiTranscriptionModelId: "mai-transcribe-99",
      } as unknown as SettingsPayload);

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2",
      );
      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2");
    });

    it("[P0] 匯入後 emit SETTINGS_UPDATED", async () => {      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      await store.importSettings({ muteOnRecording: true });
      expect(h.mockEmit).toHaveBeenCalledWith(
        "settings:updated",
        expect.objectContaining({ key: "imported" }),
      );
    });

    it("[P0] autoStartEnabled=true 時呼叫 autostart enable", async () => {
      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      await store.importSettings({ autoStartEnabled: true });
      expect(h.mockEnable).toHaveBeenCalled();
      expect(h.mockDisable).not.toHaveBeenCalled();
    });

    it("[P0] autoStartEnabled 非 store key，不寫入 settings.json", async () => {
      const store = useSettingsStore();
      // 正式流程在 mount 前就 await loadSettings()；未載入完成時匯入會被守門擋下
      await store.loadSettings();
      await store.importSettings({ autoStartEnabled: true });
      expect(h.mockStoreData.has("autoStartEnabled")).toBe(false);
    });
  });

  describe("deleteAzureConnection 與模型選擇的一致性", () => {
    it("[P0] 清除連線後鍵必須仍存在，且值與記憶體一致", async () => {
      h.mockStoreData.set("maiTranscriptionModelId", "mai-transcribe-1.5");
      h.mockStoreData.set("whisperProviderId", "mai");
      h.mockStoreData.set("azureEnabled", true);
      const store = useSettingsStore();
      await store.loadSettings();

      await store.deleteAzureConnection();

      expect(h.mockStoreData.get("maiTranscriptionModelId")).toBe(
        "mai-transcribe-2.5",
      );
      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2.5");
    });

    it("[P0] 清除連線後切回 MAI，重新整理維持 2.5", async () => {
      h.mockStoreData.set("azureEnabled", true);
      const store = useSettingsStore();
      await store.loadSettings();
      await store.deleteAzureConnection();

      // 使用者重新啟用 Azure 並切回 MAI
      h.mockStoreData.set("azureEnabled", true);
      h.mockStoreData.set("whisperProviderId", "mai");
      await store.refreshCrossWindowSettings();

      expect(store.maiTranscriptionModelId).toBe("mai-transcribe-2.5");
    });
  });
});
