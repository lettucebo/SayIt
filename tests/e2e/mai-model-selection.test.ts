import { test, expect } from "../support/fixtures";
import {
  getStoreSetCount,
  installTauriMock,
} from "../support/helpers/tauriMock";

/**
 * MAI-Transcribe 模型選擇的 UI 驗證。
 *
 * 不驗證 wire 形狀——
 * 那在 Rust 端有專屬回歸測試，且前端根本看不到。這裡只驗證使用者實際操作的部分：
 * 兩個模型都能選、說明文字跟著切換、選擇會被持久化。
 */
const SETTINGS_URL = "/main-window.html#/settings";

const MAI_STORE_BASE = {
  azureEnabled: true,
  whisperProviderId: "mai",
  azureSpeechResourceName: "my-speech",
  azureApiKey: "test-key",
  azureAuthMode: "key",
  selectedLocale: "zh-TW",
};

async function openMaiSettings(
  page: import("@playwright/test").Page,
  extraStoreValues: Record<string, unknown> = {},
) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await installTauriMock(page, {
    storeValues: { ...MAI_STORE_BASE, ...extraStoreValues },
  });
  await page.goto(SETTINGS_URL, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("whisper-provider-group")).toBeVisible();
}

async function getStoredMaiModelId(
  page: import("@playwright/test").Page,
): Promise<unknown> {
  return page.evaluate(async () => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (
            command: string,
            args?: Record<string, unknown>,
          ) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    const result = await internals.invoke("plugin:store|get", {
      key: "maiTranscriptionModelId",
    });
    return (result as [unknown, boolean])[0];
  });
}

test.describe("MAI-Transcribe 模型選擇", () => {
  test("[P0] 已淘汰的 1.5 會顯示並遷移為 2.5", async ({ page }) => {
    await openMaiSettings(page, {
      maiTranscriptionModelId: "mai-transcribe-1.5",
    });

    const trigger = page.getByTestId("mai-transcription-model");
    await expect(trigger).toBeVisible();
    await expect(trigger).toContainText("MAI-Transcribe 2.5");
    await expect(
      page.getByText(
        "支援 65 種語言，準確率更高、速度 2 倍，支援最多 10,000 詞關鍵字增強",
        { exact: true },
      ),
    ).toBeVisible();
    await expect
      .poll(() => getStoredMaiModelId(page))
      .toBe("mai-transcribe-2.5");
    expect(
      await getStoreSetCount(page, "maiTranscriptionModelId"),
    ).toBeGreaterThan(0);
  });

  test("[P0] 既有 MAI 使用者（無模型鍵）UI 顯示 2.5", async ({ page }) => {
    await openMaiSettings(page);

    const trigger = page.getByTestId("mai-transcription-model");
    await expect(trigger).toBeVisible();
    await expect(trigger).toContainText("MAI-Transcribe 2.5");
  });

  test("[P0] 已存 v2 時 UI 保留 2 並帶出對應說明", async ({ page }) => {
    await openMaiSettings(page, {
      maiTranscriptionModelId: "mai-transcribe-2",
    });

    const trigger = page.getByTestId("mai-transcription-model");
    await expect(trigger).toContainText("MAI-Transcribe 2");
    await expect(
      page.getByText("支援 60 種語言，抗噪與語碼切換表現較佳", {
        exact: true,
      }),
    ).toBeVisible();
  });

  test("[P0] 下拉選單只列 2.5 與 2，切換會持久化並更新說明", async ({ page }) => {
    await openMaiSettings(page);

    const trigger = page.getByTestId("mai-transcription-model");
    await expect(trigger).toContainText("MAI-Transcribe 2.5");

    await trigger.click();
    const options = page.getByRole("option");
    await expect(options).toHaveCount(2);
    await expect(
      page.getByRole("option", {
        name: "MAI-Transcribe 2.5",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("option", {
        name: "MAI-Transcribe 2",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("option", { name: /MAI-Transcribe 1\.5/ }),
    ).toHaveCount(0);

    await page
      .getByRole("option", { name: "MAI-Transcribe 2", exact: true })
      .click();
    await expect(trigger).toContainText("MAI-Transcribe 2");
    await expect(
      page.getByText("支援 60 種語言，抗噪與語碼切換表現較佳", {
        exact: true,
      }),
    ).toBeVisible();
    await expect
      .poll(() => getStoredMaiModelId(page))
      .toBe("mai-transcribe-2");

    await trigger.click();
    await page
      .getByRole("option", { name: "MAI-Transcribe 2.5", exact: true })
      .click();
    await expect(trigger).toContainText("MAI-Transcribe 2.5");
    await expect(
      page.getByText(
        "支援 65 種語言，準確率更高、速度 2 倍，支援最多 10,000 詞關鍵字增強",
        { exact: true },
      ),
    ).toBeVisible();
    await expect
      .poll(() => getStoredMaiModelId(page))
      .toBe("mai-transcribe-2.5");
  });

  test("[P0] 兩個模型共用語言、風格選項與完整區域提示", async ({ page }) => {
    await openMaiSettings(page);

    const trigger = page.getByTestId("mai-transcription-model");
    const inputLocale = page.locator("#mai-input-locale");
    const transcribeStyle = page.locator("#mai-transcribe-style");

    await expect(inputLocale).toBeVisible();
    await expect(transcribeStyle).toBeVisible();
    await expect(page.getByText(/Sweden Central/)).toBeVisible();
    await expect(page.getByText(/West US 2/)).toBeVisible();
    await transcribeStyle.click();
    await expect(page.getByRole("option", { name: /可讀性最佳化/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /逐字保留/ })).toBeVisible();
    await page.keyboard.press("Escape");

    await trigger.click();
    await page
      .getByRole("option", { name: "MAI-Transcribe 2", exact: true })
      .click();

    await expect(inputLocale).toBeVisible();
    await expect(transcribeStyle).toBeVisible();
    await transcribeStyle.click();
    await expect(page.getByRole("option", { name: /可讀性最佳化/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /逐字保留/ })).toBeVisible();
  });
});
