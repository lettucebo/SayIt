import { test, expect } from "../support/fixtures";
import { installTauriMock } from "../support/helpers/tauriMock";

const SETTINGS = "/main-window.html#/settings";
const DASHBOARD = "/main-window.html#/dashboard";

const GROQ_STORE_VALUES = {
  selectedLocale: "zh-TW",
  groqApiKey: "synthetic-groq-key",
  whisperProviderId: "groq",
  whisperModelId: "whisper-large-v3",
  llmProviderId: "groq",
  llmModelId: "qwen/qwen3.8-27b",
  lastSeenVersion: "1.3.0",
};

const GROQ_QUOTA_ROWS = [
  {
    queryIncludes: "GROUP BY api_type, provider_bucket, model",
    rows: [
      {
        api_type: "chat",
        model: "qwen/qwen3.6-27b",
        provider_bucket: "whisper",
        request_count: 10,
        total_tokens: 180_000,
        billed_audio_ms: 0,
      },
      {
        api_type: "chat",
        model: "qwen/qwen3.8-27b",
        provider_bucket: "whisper",
        request_count: 3,
        total_tokens: 100_000,
        billed_audio_ms: 0,
      },
    ],
  },
];

test("[P0] Groq 模型顯示目前額度與單價，Dashboard 使用 200K 分母", async ({ page }) => {
  await installTauriMock(page, {
    storeValues: GROQ_STORE_VALUES,
    sqlSelectRows: GROQ_QUOTA_ROWS,
  });

  await page.goto(SETTINGS);
  const modelSelect = page.getByTestId("llm-model-select");
  const description = page.getByTestId("llm-model-description");
  await expect(modelSelect).toBeVisible();
  await expect(description).toContainText("20 萬 tokens");
  await expect(description).toContainText("$0.8/$4 per M tokens");

  await modelSelect.click();
  const qwenOption = page.getByTestId("llm-model-option-qwen/qwen3.8-27b");
  await expect(qwenOption).toContainText("預設");
  await expect(qwenOption).toContainText("Qwen3.8 27B (Preview)");

  await page.getByTestId("llm-model-option-openai/gpt-oss-120b").click();
  await expect(description).toContainText("$0.33/$0.71 per M tokens");

  await modelSelect.click();
  await page.getByTestId("llm-model-option-openai/gpt-oss-20b").click();
  await expect(description).toContainText("$0.17/$0.36 per M tokens");

  await modelSelect.click();
  await page.getByTestId("llm-model-option-qwen/qwen3.8-27b").click();
  await expect(description).toContainText("$0.8/$4 per M tokens");

  await page.goto(DASHBOARD);
  const quotaCard = page.getByTestId("dashboard-quota-card");
  await expect(quotaCard).toContainText("50%");
  await quotaCard.hover();
  const tooltip = page.getByTestId("dashboard-quota-tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("LLM 3/1,000 次");
  await expect(tooltip).toContainText("LLM 100,000/200,000 tokens");
});
