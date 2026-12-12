import type {
  AzureChatModelFamilyId,
  LlmProviderId,
} from "./modelRegistry";
import {
  findAzureChatModelFamilyConfig,
  findLlmModelConfig,
  getEffectiveAzureChatModelFamilyId,
} from "./modelRegistry";
import type { AzureAuthHeaderMode } from "../types/settings";

// ── Provider 設定 ─────────────────────────────────────────

export interface LlmProviderConfig {
  id: LlmProviderId;
  displayName: string;
  baseUrl: string;
  consoleUrl: string;
  apiKeyPrefix: string;
  /** UI-level provider marker only; model-specific billing must be evaluated separately. */
  hasFreeTier: boolean;
  isRecommended?: boolean;
}

export const LLM_PROVIDER_LIST: LlmProviderConfig[] = [
  {
    id: "groq",
    displayName: "Groq",
    baseUrl: "https://api.groq.com/openai/v1/chat/completions",
    consoleUrl: "https://console.groq.com/keys",
    apiKeyPrefix: "gsk_",
    hasFreeTier: true,
    isRecommended: true,
  },
  {
    id: "gemini",
    displayName: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    consoleUrl: "https://aistudio.google.com/apikey",
    apiKeyPrefix: "AI",
    hasFreeTier: true,
  },
  {
    id: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1/chat/completions",
    consoleUrl: "https://platform.openai.com/api-keys",
    apiKeyPrefix: "sk-",
    hasFreeTier: false,
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1/messages",
    consoleUrl: "https://console.anthropic.com/settings/keys",
    apiKeyPrefix: "sk-ant-",
    hasFreeTier: false,
  },
  {
    id: "azure",
    displayName: "Azure / Microsoft Foundry",
    // baseUrl 為動態（使用者自訂 endpoint），實際組裝於 buildAzureFetchParams
    baseUrl: "",
    consoleUrl: "https://ai.azure.com/",
    apiKeyPrefix: "",
    hasFreeTier: false,
  },
];

export function findProviderConfig(
  providerId: LlmProviderId,
): LlmProviderConfig | undefined {
  return LLM_PROVIDER_LIST.find((p) => p.id === providerId);
}

// ── Provider Timeout ──────────────────────────────────────

const PROVIDER_TIMEOUT_MS: Record<LlmProviderId, number> = {
  groq: 5_000,
  openai: 30_000,
  anthropic: 30_000,
  gemini: 30_000,
  azure: 30_000,
};

function getAzureModelFamilyConfig(options?: AzureRequestOptions) {
  return findAzureChatModelFamilyConfig(
    getEffectiveAzureChatModelFamilyId(options?.modelFamily),
  )!;
}

export function getProviderTimeout(
  providerId: LlmProviderId,
  azureOptions?: AzureRequestOptions,
): number {
  if (providerId === "azure") {
    return getAzureModelFamilyConfig(azureOptions).timeoutMs;
  }
  return PROVIDER_TIMEOUT_MS[providerId];
}

// Anthropic Claude (Haiku 4.5 / 3.5 Haiku) standard 模式 max_tokens 上限 8192；
// Groq 模型多數上限也接近 8192。OpenAI / Gemini 支援更高，且 Gemini 2.5 的
// thinking tokens 計入 maxOutputTokens 配額，需要更高 buffer 避免長轉錄被截斷。
const PROVIDER_DEFAULT_MAX_TOKENS: Record<LlmProviderId, number> = {
  groq: 8192,
  openai: 16384,
  anthropic: 8192,
  gemini: 16384,
  azure: 16384,
};

export function getDefaultMaxTokens(
  providerId: LlmProviderId,
  azureOptions?: AzureRequestOptions,
): number {
  if (providerId === "azure") {
    return getAzureModelFamilyConfig(azureOptions).defaultMaxTokens;
  }
  return PROVIDER_DEFAULT_MAX_TOKENS[providerId];
}

// ── 統一型別 ──────────────────────────────────────────────

export interface LlmChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmChatRequest {
  model: string;
  messages: LlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface LlmUsageData {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptTimeMs?: number;
  completionTimeMs?: number;
  totalTimeMs?: number;
}

export interface LlmChatResult {
  text: string;
  usage: LlmUsageData | null;
  finishReason?: string;
}

// ── Provider-aware fetch 組裝 ─────────────────────────────

export function getProviderIdForModel(modelId: string): LlmProviderId {
  return findLlmModelConfig(modelId)?.providerId ?? "groq";
}

export interface AzureRequestOptions {
  endpoint: string;
  apiVersion?: string;
  /** HTTP 層的驗證方式——不是使用者選的 AzureAuthMode。服務主體與使用者登入都是 "bearer"。 */
  authMode: AzureAuthHeaderMode;
  // key 模式：api-key 值；bearer 模式：已取得的 access token
  authValue: string;
  /** 部署對應的 Foundry 模型行為 profile。 */
  modelFamily?: AzureChatModelFamilyId;
  /** 由實測結果快取的參數能力；未設定時才採用模型類型的初始提示。 */
  supportsTemperature?: boolean;
  // 開啟時強制省略 temperature；推理 profile 不論此值都一律省略。
  omitTemperature?: boolean;
}

/**
 * 短操作（連線測試、字典分析、編輯模式）原本的固定 token budget 太小，
 * 推理模型可能把額度全花在 hidden reasoning 而沒有 final content。
 */
export function getAzureOperationMaxTokens(
  azureOptions: AzureRequestOptions | undefined,
  requestedTokens: number,
): number {
  if (!azureOptions) return requestedTokens;

  const family = getAzureModelFamilyConfig(azureOptions);
  const minimumTokens = family.isReasoning
    ? Math.min(4_096, family.maxCompletionTokens)
    : requestedTokens;
  return Math.min(
    Math.max(requestedTokens, minimumTokens),
    family.maxCompletionTokens,
  );
}

export function buildFetchParams(
  providerId: LlmProviderId,
  request: LlmChatRequest,
  apiKey: string,
  azureOptions?: AzureRequestOptions,
): { url: string; init: RequestInit } {
  if (providerId === "azure") {
    if (!azureOptions) {
      throw new Error("Azure provider requires azureOptions");
    }
    return buildAzureFetchParams(request, azureOptions);
  }

  const providerConfig = findProviderConfig(providerId);
  const url = providerConfig?.baseUrl ?? LLM_PROVIDER_LIST[0].baseUrl;

  if (providerId === "anthropic") {
    return buildAnthropicFetchParams(url, request, apiKey);
  }

  if (providerId === "gemini") {
    return buildGeminiFetchParams(url, request, apiKey);
  }

  return buildOpenAiCompatibleFetchParams(providerId, url, request, apiKey);
}

/** 把使用者貼上的 Azure endpoint 正規化成 resource base（只留 protocol+host，丟掉 path/query/hash）。 */
export function normalizeAzureEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  try {
    return new URL(trimmed).origin;
  } catch {
    // 缺 scheme 等不完整輸入 → 字串退場：去 path/query/hash 與尾斜線
    return trimmed.replace(/[/?#].*$/, "").replace(/\/+$/, "");
  }
}

export interface AzureProjectEndpoint {
  endpoint: string;
  projectName: string;
}

/**
 * Foundry Portal 提供的專案端點格式是
 * `https://{resource}.services.ai.azure.com/api/projects/{project}`。
 * Chat 仍需資源 origin，因此把 project name 另行解析與持久化。
 */
export function parseAzureProjectEndpoint(endpoint: string): AzureProjectEndpoint {
  const normalizedEndpoint = normalizeAzureEndpoint(endpoint);
  try {
    const url = new URL(endpoint.trim());
    const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/?$/);
    return {
      endpoint: normalizedEndpoint,
      projectName: match ? decodeURIComponent(match[1]) : "",
    };
  } catch {
    return { endpoint: normalizedEndpoint, projectName: "" };
  }
}

export function shouldSendAzureTemperature(
  options: AzureRequestOptions,
  temperature: number | undefined,
): boolean {
  if (temperature === undefined || options.omitTemperature) return false;
  return options.supportsTemperature ?? !getAzureModelFamilyConfig(options).isReasoning;
}

function buildAzureFetchParams(
  request: LlmChatRequest,
  opts: AzureRequestOptions,
): { url: string; init: RequestInit } {
  const base = normalizeAzureEndpoint(opts.endpoint);
  const query = opts.apiVersion
    ? `?api-version=${encodeURIComponent(opts.apiVersion)}`
    : "";
  const url = `${base}/openai/v1/chat/completions${query}`;

  const body: Record<string, unknown> = {
    model: request.model, // Azure 的 model = 部署名稱
    messages: request.messages,
  };
  const family = getAzureModelFamilyConfig(opts);
  // Azure/Foundry 的推理模型送 temperature 會回 400；進階開關僅能額外強制省略，
  // 後續由實測快取覆寫模型 profile 的初始提示。
  // 刻意不自動補 reasoning_effort：原始 GPT-5 部署未必支援 "none"（會換成另一個 400），
  // 且 Microsoft 未文件化 DeepSeek / Kimi 對此參數的支援。
  if (shouldSendAzureTemperature(opts, request.temperature)) {
    body.temperature = request.temperature;
  }
  if (request.maxTokens !== undefined) {
    // v1 / GPT-5 系列要求 max_completion_tokens
    body.max_completion_tokens = Math.min(
      request.maxTokens,
      family.maxCompletionTokens,
    );
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (opts.authMode === "bearer") {
    headers.Authorization = `Bearer ${opts.authValue}`;
  } else {
    headers["api-key"] = opts.authValue;
  }

  return {
    url,
    init: {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  };
}

function buildOpenAiCompatibleFetchParams(
  providerId: LlmProviderId,
  url: string,
  request: LlmChatRequest,
  apiKey: string,
): { url: string; init: RequestInit } {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
  };
  // OpenAI GPT-5.x 是推理模型：temperature 只接受預設值 1、送其他值回 400，
  // 一律不送；改用 reasoning_effort 關閉推理（"none" 經實測 5.4-nano / 5.6-luna
  // 皆接受；"minimal" 已被 5.6 世代移除、送出即 400）
  if (providerId === "openai") {
    body.reasoning_effort = "none";
  } else if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (providerId === "groq") {
    if (request.model.startsWith("openai/gpt-oss")) {
      // gpt-oss 預設產生推理內容：不回傳推理、推理強度最低（文字整理不需要）
      body.include_reasoning = false;
      body.reasoning_effort = "low";
    } else if (request.model.startsWith("qwen/")) {
      // Qwen3.x 預設開啟 <think> 思考模式；"none" 完全關閉（省時間與 token，
      // 對 5 秒 timeout 至關重要）。content 端仍保留 stripReasoningTags 兜底
      body.reasoning_effort = "none";
    }
  }
  if (request.maxTokens !== undefined) {
    // OpenAI GPT-5.x 系列要求 max_completion_tokens；Groq 仍用 max_tokens
    if (providerId === "openai") {
      body.max_completion_tokens = request.maxTokens;
    } else {
      body.max_tokens = request.maxTokens;
    }
  }

  return {
    url,
    init: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  };
}

function buildAnthropicFetchParams(
  url: string,
  request: LlmChatRequest,
  apiKey: string,
): { url: string; init: RequestInit } {
  // 提取 system message 到頂層（多個時串接）
  const systemPartList: string[] = [];
  const filteredMessageList: { role: string; content: string }[] = [];

  for (const msg of request.messages) {
    if (msg.role === "system") {
      systemPartList.push(msg.content);
    } else {
      filteredMessageList.push({ role: msg.role, content: msg.content });
    }
  }
  const systemPrompt =
    systemPartList.length > 0 ? systemPartList.join("\n\n") : undefined;

  const body: Record<string, unknown> = {
    model: request.model,
    messages: filteredMessageList,
    max_tokens: request.maxTokens ?? getDefaultMaxTokens("anthropic"),
  };
  if (systemPrompt) body.system = systemPrompt;
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }

  return {
    url,
    init: {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        // tauri-plugin-http 會附帶 Origin，Anthropic 會將請求視為瀏覽器 CORS。
        "anthropic-dangerous-direct-browser-access": "true",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  };
}

function buildGeminiFetchParams(
  baseUrl: string,
  request: LlmChatRequest,
  apiKey: string,
): { url: string; init: RequestInit } {
  const url = `${baseUrl}/models/${request.model}:generateContent`;

  // system message → system_instruction
  const systemPartList: string[] = [];
  const contentList: { role: string; parts: { text: string }[] }[] = [];

  for (const msg of request.messages) {
    if (msg.role === "system") {
      systemPartList.push(msg.content);
    } else {
      contentList.push({
        role: msg.role === "assistant" ? "model" : "user",
        parts: [{ text: msg.content }],
      });
    }
  }

  const body: Record<string, unknown> = { contents: contentList };
  if (systemPartList.length > 0) {
    body.system_instruction = {
      parts: [{ text: systemPartList.join("\n\n") }],
    };
  }

  const generationConfig: Record<string, unknown> = {};
  // Gemini 3 官方強烈建議維持預設 temperature（1.0）；送非預設值在 Gemini 3 上
  // 可能導致品質退化/迴圈。新加的 gemini-3.1-pro-preview 依此不送 temperature；
  // 既有 flash 模型維持現行行為避免回歸（可另案評估是否一併對齊）。
  if (
    request.temperature !== undefined &&
    request.model !== "gemini-3.1-pro-preview"
  )
    generationConfig.temperature = request.temperature;
  if (request.maxTokens !== undefined)
    generationConfig.maxOutputTokens = request.maxTokens;
  // Gemini 3.x thinkingConfig（generateContent，enum 大寫，值出自 API 參考）：
  // 文字整理不需深度思考，壓低省延遲與 token。gemini-3.1-pro-preview 不支援
  // MINIMAL（送了會 400），改用 LOW（預設 HIGH 太慢）；其餘 gemini-3* 用 MINIMAL。
  const geminiThinkingLevel =
    request.model === "gemini-3.1-pro-preview"
      ? "LOW"
      : request.model.startsWith("gemini-3")
        ? "MINIMAL"
        : undefined;
  if (geminiThinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel: geminiThinkingLevel };
  }
  if (Object.keys(generationConfig).length > 0)
    body.generationConfig = generationConfig;

  return {
    url,
    init: {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  };
}

// ── Provider-aware response 解析 ──────────────────────────

interface OpenAiCompatibleResponse {
  choices?: {
    message?: { content?: string | null; reasoning_content?: string | null };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_time?: number;
    completion_time?: number;
    total_time?: number;
  };
}

interface AnthropicResponse {
  content?: { type: string; text: string }[];
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text: string }[] };
    finishReason?: string;
  }[];
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    totalTokenCount: number;
  };
}

export function parseProviderResponse(
  providerId: LlmProviderId,
  json: unknown,
): LlmChatResult {
  const data = json as Record<string, unknown>;
  // Anthropic 和 OpenAI 都可能在 200 body 中回傳 error
  if (data?.error || data?.type === "error") {
    const errMsg =
      typeof data.error === "object" && data.error !== null
        ? (data.error as Record<string, unknown>).message ?? "Unknown error"
        : data.error ?? "Unknown error";
    throw new Error(`LLM API error: ${errMsg}`);
  }

  if (providerId === "anthropic") {
    return parseAnthropicResponse(data as unknown as AnthropicResponse);
  }
  if (providerId === "gemini") {
    return parseGeminiResponse(data as unknown as GeminiResponse);
  }
  return parseOpenAiCompatibleResponse(
    providerId,
    data as unknown as OpenAiCompatibleResponse,
  );
}

function parseOpenAiCompatibleResponse(
  providerId: LlmProviderId,
  data: OpenAiCompatibleResponse,
): LlmChatResult {
  const text = data.choices?.[0]?.message?.content?.trim() ?? "";
  const finishReason = data.choices?.[0]?.finish_reason ?? undefined;
  let usage: LlmUsageData | null = null;

  if (data.usage) {
    usage = {
      promptTokens: data.usage.prompt_tokens,
      completionTokens: data.usage.completion_tokens,
      totalTokens: data.usage.total_tokens,
    };
    // Groq 才有時間欄位
    if (providerId === "groq" && data.usage.prompt_time !== undefined) {
      usage.promptTimeMs = Math.round(data.usage.prompt_time * 1000);
      usage.completionTimeMs = Math.round(
        (data.usage.completion_time ?? 0) * 1000,
      );
      usage.totalTimeMs = Math.round((data.usage.total_time ?? 0) * 1000);
    }
  }

  return finishReason ? { text, usage, finishReason } : { text, usage };
}

function parseAnthropicResponse(data: AnthropicResponse): LlmChatResult {
  const textBlock = data.content?.find((c) => c.type === "text");
  const text = textBlock?.text?.trim() ?? "";
  let usage: LlmUsageData | null = null;

  if (data.usage) {
    const inputTokens = data.usage.input_tokens;
    const outputTokens = data.usage.output_tokens;
    usage = {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  return { text, usage };
}

function parseGeminiResponse(data: GeminiResponse): LlmChatResult {
  const candidate = data.candidates?.[0];
  const finishReason = candidate?.finishReason;
  if (finishReason && finishReason !== "STOP" && finishReason !== "MAX_TOKENS") {
    throw new Error(`Gemini blocked response (reason: ${finishReason})`);
  }

  const text = candidate?.content?.parts?.[0]?.text?.trim() ?? "";
  let usage: LlmUsageData | null = null;

  if (data.usageMetadata) {
    const promptTokens = data.usageMetadata.promptTokenCount ?? 0;
    const completionTokens = data.usageMetadata.candidatesTokenCount ?? 0;
    usage = {
      promptTokens,
      completionTokens,
      totalTokens: data.usageMetadata.totalTokenCount ?? promptTokens + completionTokens,
    };
  }

  return { text, usage };
}
