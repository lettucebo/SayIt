import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../src/i18n";
import type { DailyQuotaUsage } from "../../src/types/transcription";
import DashboardView from "../../src/views/DashboardView.vue";

vi.mock("../../src/composables/useTauriEvents", () => ({
  listenToEvent: vi.fn().mockResolvedValue(vi.fn()),
  TRANSCRIPTION_COMPLETED: "transcription:completed",
}));

vi.mock("../../src/lib/sentry", () => ({
  captureError: vi.fn(),
}));

let settingsState: Record<string, unknown>;
let historyState: Record<string, unknown>;

vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => settingsState,
}));

vi.mock("../../src/stores/useHistoryStore", () => ({
  useHistoryStore: () => historyState,
}));

function makeHistory(usage: Partial<DailyQuotaUsage> = {}) {
  const quotaUsage = {
    whisperRequestCount: 0,
    whisperBilledAudioMs: 0,
    maiRequestCount: 0,
    maiBilledAudioMs: 0,
    geminiTranscriptionRequestCount: 0,
    geminiTranscriptionTotalTokens: 0,
    llmRequestCount: 0,
    llmTotalTokens: 0,
    llmUsageByModel: {},
    vocabularyAnalysisRequestCount: 0,
    vocabularyAnalysisTotalTokens: 0,
    ...usage,
  };
  return {
    dashboardStats: {
      totalRecordingDurationMs: 0,
      totalCharacters: 0,
      estimatedTimeSavedMs: 0,
      totalTranscriptions: 0,
      dailyQuotaUsage: quotaUsage,
      monthlyQuotaUsage: {
        ...quotaUsage,
        llmUsageByModel: { ...quotaUsage.llmUsageByModel },
      },
    },
    dailyUsageTrendList: [],
    usageTrendDays: 14,
    refreshDashboard: vi.fn().mockResolvedValue(undefined),
  };
}

function makeSettings(overrides: Record<string, unknown> = {}) {
  return {
    whisperProviderId: "groq",
    selectedLlmProviderId: "groq",
    selectedWhisperModelId: "whisper-large-v3",
    selectedLlmModelId: "openai/gpt-oss-120b",
    // Gemini 轉錄額度：0 = 未覆寫（改用模型內建預設）
    geminiTranscriptionModelId: "gemini-3.5-flash-lite",
    geminiFreeQuotaRequests: 0,
    geminiFreeQuotaPeriod: "daily",
    ...overrides,
  };
}

const passThroughStub = { template: "<div><slot /></div>" };

// renderTooltip=false 時 TooltipContent 不渲染 slot → 只測「卡片主體」；
// renderTooltip=true 時渲染 tooltip 內容 → 測 tooltip 行為。
function mountDashboard(renderTooltip = false) {
  return mount(DashboardView, {
    global: {
      plugins: [i18n],
      stubs: {
        DashboardUsageChart: true,
        TooltipProvider: passThroughStub,
        Tooltip: passThroughStub,
        TooltipTrigger: passThroughStub,
        TooltipContent: renderTooltip ? passThroughStub : { template: "<div />" },
      },
    },
  });
}

describe("DashboardView 額度卡片", () => {
  beforeEach(() => {
    i18n.global.locale.value = "zh-TW";
    historyState = makeHistory({ whisperRequestCount: 10, llmRequestCount: 5 });
  });

  it("[P0] 全免費 provider：主體顯示剩餘免費額度百分比，無計費標籤", () => {
    settingsState = makeSettings();
    const text = mountDashboard().text();

    expect(text).toContain("今日剩餘免費額度");
    expect(text).toContain("%");
    expect(text).not.toContain("計費");
    expect(text).not.toContain("今日用量");
  });

  it("[P0] Gemini（免費額度不公開）：主體顯示 LLM 今日用量與提示，不誤標付費方案", () => {
    settingsState = makeSettings({
      selectedLlmProviderId: "gemini",
      selectedLlmModelId: "gemini-3.5-flash",
    });
    historyState = makeHistory({
      whisperRequestCount: 10,
      llmRequestCount: 6,
      llmTotalTokens: 3200,
    });
    const text = mountDashboard().text();

    // Gemini LLM 用量以「今日用量」呈現（回歸前 quota=0 會讓它完全消失）
    expect(text).toContain("LLM：6 次 · 3,200 tokens");
    expect(text).toContain("Gemini 免費額度依帳號浮動");
    // Gemini 非付費方案 → 不得出現「付費方案 — 無免費額度限制」
    expect(text).not.toContain("付費方案 — 無免費額度限制");
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("NaN");
  });

  it("[P0] Gemini 轉錄：使用模型內建額度顯示剩餘百分比，不需使用者先設定", () => {
    settingsState = makeSettings({
      whisperProviderId: "gemini",
      geminiTranscriptionModelId: "gemini-3.5-flash-lite",
      geminiFreeQuotaRequests: 0,
    });
    historyState = makeHistory({
      geminiTranscriptionRequestCount: 50,
      geminiTranscriptionTotalTokens: 96_000,
    });
    const text = mountDashboard(true).text();

    // 內建 500/日 → 用掉 50 應顯示額度條與 50/500
    expect(text).toContain("今日剩餘免費額度");
    expect(text).toContain("Gemini 轉錄今日 50 / 500 次");
    // 免費層不得被標成付費方案
    expect(text).not.toContain("付費方案 — 無免費額度限制");
    expect(text).not.toContain("NaN");
  });

  it("[P0] Gemini 轉錄：使用者覆寫額度時以覆寫值為準", () => {
    settingsState = makeSettings({
      whisperProviderId: "gemini",
      geminiTranscriptionModelId: "gemini-3.5-flash-lite",
      geminiFreeQuotaRequests: 100,
    });
    historyState = makeHistory({ geminiTranscriptionRequestCount: 50 });
    const text = mountDashboard(true).text();

    expect(text).toContain("Gemini 轉錄今日 50 / 100 次");
  });

  it("[P0] Gemini 轉錄：切到額度較少的模型時分母跟著改變", () => {
    settingsState = makeSettings({
      whisperProviderId: "gemini",
      geminiTranscriptionModelId: "gemini-3.6-flash",
      geminiFreeQuotaRequests: 0,
    });
    historyState = makeHistory({ geminiTranscriptionRequestCount: 10 });
    const text = mountDashboard(true).text();

    expect(text).toContain("Gemini 轉錄今日 10 / 20 次");
  });

  it("[P0] 全計費 provider（Azure）：主體顯示今日用量與計費提示，不顯示百分比", () => {
    settingsState = makeSettings({
      whisperProviderId: "azure",
      selectedLlmProviderId: "azure",
    });
    historyState = makeHistory({
      whisperRequestCount: 12,
      whisperBilledAudioMs: 60_000,
      llmRequestCount: 8,
      llmTotalTokens: 4500,
    });
    const text = mountDashboard().text();

    expect(text).toContain("今日用量");
    expect(text).toContain("計費");
    expect(text).toContain("Azure OpenAI Whisper：12 次");
    expect(text).toContain("LLM：8 次 · 4,500 tokens");
    expect(text).toContain("付費方案 — 無免費額度限制");
    expect(text).not.toContain("%");
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("NaN");
  });

  it("[P0] 混用（Groq Whisper + Azure LLM）：主體同時顯示免費 % 與付費 LLM 用量行，但不含無額度提示", () => {
    settingsState = makeSettings({
      whisperProviderId: "groq",
      selectedLlmProviderId: "azure",
    });
    historyState = makeHistory({
      whisperRequestCount: 10,
      llmRequestCount: 8,
      llmTotalTokens: 4500,
    });
    const text = mountDashboard().text();

    expect(text).toContain("今日剩餘免費額度");
    expect(text).toContain("%");
    expect(text).toContain("計費");
    // 付費 LLM 用量行（含實際數字）出現在卡片主體（不再只在 tooltip）
    expect(text).toContain("LLM：8 次 · 4,500 tokens");
    // 混用主體不應顯示「無免費額度」提示（與免費 % 矛盾）
    expect(text).not.toContain("付費方案 — 無免費額度限制");
    expect(text).not.toContain("Infinity");
  });

  it("[P0] 反向混用（Azure Whisper + Groq LLM）：主體顯示免費 % 與付費 Whisper 用量行", () => {
    settingsState = makeSettings({
      whisperProviderId: "azure",
      selectedLlmProviderId: "groq",
    });
    historyState = makeHistory({
      whisperRequestCount: 7,
      whisperBilledAudioMs: 30_000,
      llmRequestCount: 5,
    });
    const text = mountDashboard().text();

    expect(text).toContain("今日剩餘免費額度");
    expect(text).toContain("%");
    expect(text).toContain("計費");
    // 付費 Whisper 用量行（含實際次數）出現在卡片主體
    expect(text).toContain("Azure OpenAI Whisper：7 次");
    expect(text).not.toContain("付費方案 — 無免費額度限制");
    expect(text).not.toContain("Infinity");
  });

  it("[P0] MAI provider：用量標籤顯示 MAI-Transcribe 且使用 MAI 分桶", () => {
    settingsState = makeSettings({
      whisperProviderId: "mai",
      selectedLlmProviderId: "azure",
    });
    historyState = makeHistory({
      whisperRequestCount: 9,
      maiRequestCount: 12,
      maiBilledAudioMs: 60_000,
    });
    const text = mountDashboard().text();

    expect(text).toContain("MAI-Transcribe：12 次 · 1 分鐘");
    expect(text).not.toContain("MAI-Transcribe：9 次");
  });

  it("[P0] Groq 免費額度不計入 MAI 用量", () => {
    settingsState = makeSettings();
    historyState = makeHistory({
      whisperRequestCount: 1000,
      maiRequestCount: 5000,
    });
    const text = mountDashboard(true).text();

    expect(text).toContain("50%");
    expect(text).toMatch(/Whisper 1,?000\/2,?000 次/);
  });

  it("[P0] Groq LLM 額度只計入目前選定模型的用量", () => {
    settingsState = makeSettings({
      selectedLlmModelId: "qwen/qwen3.8-27b",
    });
    historyState = makeHistory({
      llmRequestCount: 13,
      llmTotalTokens: 280_000,
      llmUsageByModel: {
        "qwen/qwen3.6-27b": {
          requestCount: 10,
          totalTokens: 180_000,
        },
        "qwen/qwen3.8-27b": {
          requestCount: 3,
          totalTokens: 100_000,
        },
      },
    });
    const text = mountDashboard(true).text();

    expect(text).toContain("50%");
    expect(text).toMatch(/LLM 3\/1,?000 次/);
    expect(text).toMatch(/LLM 100,?000\/200,?000 tokens/);
    expect(text).not.toMatch(/LLM 13\/1,?000 次/);
  });

  it("[P0] 混用 tooltip 仍保留付費用量與無額度提示", () => {
    settingsState = makeSettings({
      whisperProviderId: "groq",
      selectedLlmProviderId: "azure",
    });
    historyState = makeHistory({ llmRequestCount: 8, llmTotalTokens: 4500 });
    // renderTooltip=true → tooltip 內容會被渲染
    const text = mountDashboard(true).text();

    expect(text).toContain("付費方案 — 無免費額度限制");
    expect(text).toContain("LLM");
  });
});
