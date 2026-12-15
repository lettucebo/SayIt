import { describe, it, expect } from "vitest";
import {
  DECOMMISSIONED_MODEL_MAP,
  DEFAULT_LLM_MODEL_ID,
  getEffectiveLlmModelId,
  findLlmModelConfig,
  getEffectiveTranscriptionProviderId,
  GEMINI_TRANSCRIPTION_MODEL,
  DEFAULT_TRANSCRIPTION_PROVIDER_ID,
  WHISPER_MODEL_LIST,
  LLM_MODEL_LIST,
  GEMINI_TRANSCRIPTION_MODEL_LIST,
  getEffectiveGeminiTranscriptionModelId,
  getEffectiveGeminiTranscriptionRpd,
  getEffectiveMaiTranscribeStyle,
  MAI_TRANSCRIPTION_MODEL_LIST,
  DEFAULT_MAI_TRANSCRIPTION_MODEL_ID,
  RETIRED_MAI_TRANSCRIPTION_MODEL_ID,
  findMaiTranscriptionModelConfig,
  isMaiTranscriptionModelId,
  resolveInitialMaiTranscriptionModelId,
  TRANSCRIPTION_PROVIDER_ID_VALUES,
  TRANSCRIPTION_PROVIDER_GROUP,
  TRANSCRIPTION_PROVIDER_GROUP_VALUES,
  FOUNDRY_TRANSCRIPTION_PROVIDER_VALUES,
  DEFAULT_FOUNDRY_TRANSCRIPTION_PROVIDER,
  toTranscriptionProviderGroup,
  isTranscriptionProviderGroup,
  isFoundryTranscriptionProvider,
  AZURE_CHAT_MODEL_FAMILY_LIST,
  DEFAULT_AZURE_CHAT_MODEL_FAMILY_ID,
  getEffectiveAzureChatModelFamilyId,
  mapFoundryModelToFamily,
  resolveAzureFamilyFromDeployment,
  suggestAzureChatModelFamily,
} from "../../src/lib/modelRegistry";
import zhTW from "../../src/i18n/locales/zh-TW.json";
import zhCN from "../../src/i18n/locales/zh-CN.json";
import en from "../../src/i18n/locales/en.json";
import ja from "../../src/i18n/locales/ja.json";
import ko from "../../src/i18n/locales/ko.json";

/** 依 "a.b.c" 路徑取值，缺任一層回 undefined */
function resolveKey(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (acc, part) =>
        acc && typeof acc === "object"
          ? (acc as Record<string, unknown>)[part]
          : undefined,
      obj,
    );
}

const LOCALE_ENTRIES: [string, unknown][] = [
  ["zh-TW", zhTW],
  ["zh-CN", zhCN],
  ["en", en],
  ["ja", ja],
  ["ko", ko],
];

describe("modelRegistry — Azure Foundry 模型類型", () => {
  it("[P0] 每個 profile 都有正向 timeout、deadline 與 token 上限", () => {
    for (const family of AZURE_CHAT_MODEL_FAMILY_LIST) {
      expect(family.timeoutMs, `${family.id} 缺 timeout`).toBeGreaterThan(0);
      expect(
        family.totalDeadlineMs,
        `${family.id} 缺 total deadline`,
      ).toBeGreaterThanOrEqual(family.timeoutMs);
      expect(
        family.defaultMaxTokens,
        `${family.id} 缺 default max tokens`,
      ).toBe(8_192);
      expect(
        family.maxCompletionTokens,
        `${family.id} 缺 max completion tokens`,
      ).toBeGreaterThan(0);
    }
  });

  it("[P0] profile 的 descriptionKey 在五語系都存在", () => {
    for (const family of AZURE_CHAT_MODEL_FAMILY_LIST) {
      for (const [localeName, messages] of LOCALE_ENTRIES) {
        const value = resolveKey(messages, family.descriptionKey);
        expect(
          typeof value === "string" && value.length > 0,
          `${localeName} 缺少 ${family.descriptionKey}（${family.id}）`,
        ).toBe(true);
      }
    }
  });

  it("[P0] 未知或空設定 fail-closed 回 Azure OpenAI profile", () => {
    expect(getEffectiveAzureChatModelFamilyId("not-a-family")).toBe(
      DEFAULT_AZURE_CHAT_MODEL_FAMILY_ID,
    );
    expect(getEffectiveAzureChatModelFamilyId(null)).toBe(
      DEFAULT_AZURE_CHAT_MODEL_FAMILY_ID,
    );
  });

  it("[P0] Foundry publisher 與模型名稱應映射到正確 family", () => {
    expect(mapFoundryModelToFamily("DeepSeek", "DeepSeek-V4-Flash")).toBe(
      "deepseek",
    );
    expect(mapFoundryModelToFamily("Moonshot AI", "Kimi-K2.6")).toBe("kimi");
    expect(mapFoundryModelToFamily("xAI", "grok-4-20-reasoning")).toBe(
      "grok-reasoning",
    );
    expect(mapFoundryModelToFamily("OpenAI", "gpt-5.4-mini")).toBe(
      "azure-openai-reasoning",
    );
  });

  it("[P1] 部署名稱啟發式只回傳建議，不會處理未知名稱", () => {
    expect(suggestAzureChatModelFamily("team-deepseek-chat")).toBe(
      "deepseek",
    );
    expect(suggestAzureChatModelFamily("my-chat")).toBeUndefined();
  });

  it("[P0] Foundry metadata 無法映射時必須使用保守 profile，不得沿用前一個部署", () => {
    expect(
      resolveAzureFamilyFromDeployment({
        modelPublisher: "Contoso",
        modelName: "chat-v1",
      }),
    ).toEqual({ familyId: "other", confidence: "low" });
    expect(
      resolveAzureFamilyFromDeployment({
        modelPublisher: "Contoso",
        modelName: "contoso-thinking-r1",
      }),
    ).toEqual({ familyId: "other-reasoning", confidence: "low" });
  });

  it("[P0] Foundry metadata 映射到已知 family 時必須為高信心", () => {
    expect(
      resolveAzureFamilyFromDeployment({
        modelPublisher: "DeepSeek",
        modelName: "DeepSeek-V4-Flash",
      }),
    ).toEqual({ familyId: "deepseek", confidence: "high" });
  });
});

describe("modelRegistry — Gemini 轉錄模型", () => {
  it("[P0] 預設模型必須在清單內且被標為 isDefault", () => {
    const def = GEMINI_TRANSCRIPTION_MODEL_LIST.find((m) => m.isDefault);
    expect(def).toBeDefined();
    expect(GEMINI_TRANSCRIPTION_MODEL).toBe(def?.id);
  });

  it("[P0] 未知/舊值一律退回預設（避免打到不存在的模型端點）", () => {
    expect(getEffectiveGeminiTranscriptionModelId("whisper-large-v3")).toBe(
      GEMINI_TRANSCRIPTION_MODEL,
    );
    // 官方公告 2027-05-07 停用，刻意不提供
    expect(getEffectiveGeminiTranscriptionModelId("gemini-3.1-flash-lite")).toBe(
      GEMINI_TRANSCRIPTION_MODEL,
    );
    expect(getEffectiveGeminiTranscriptionModelId(null)).toBe(
      GEMINI_TRANSCRIPTION_MODEL,
    );
  });

  it("[P0] 清單內的模型原樣保留", () => {
    for (const model of GEMINI_TRANSCRIPTION_MODEL_LIST) {
      expect(getEffectiveGeminiTranscriptionModelId(model.id)).toBe(model.id);
    }
  });

  it("[P0] 每個模型的 badgeKey / descriptionKey 在五語系都要有字串", () => {
    for (const model of GEMINI_TRANSCRIPTION_MODEL_LIST) {
      for (const key of [model.badgeKey, model.descriptionKey]) {
        for (const [localeName, messages] of LOCALE_ENTRIES) {
          const value = resolveKey(messages, key);
          expect(
            typeof value === "string" && value.length > 0,
            `${localeName} 缺少 ${key}（模型 ${model.id}）`,
          ).toBe(true);
        }
      }
    }
  });

  it("[P0] 每個模型都要有內建免費額度預設值（選模型時就有分母可用）", () => {
    for (const model of GEMINI_TRANSCRIPTION_MODEL_LIST) {
      expect(
        model.typicalFreeRpd,
        `${model.id} 缺少 typicalFreeRpd`,
      ).toBeGreaterThan(0);
    }
  });

  it("[P0] 未覆寫時採用該模型的內建額度", () => {
    for (const model of GEMINI_TRANSCRIPTION_MODEL_LIST) {
      expect(getEffectiveGeminiTranscriptionRpd(0, model.id)).toBe(
        model.typicalFreeRpd,
      );
    }
  });

  it("[P0] 使用者覆寫優先於內建預設", () => {
    expect(getEffectiveGeminiTranscriptionRpd(1234, "gemini-3.6-flash")).toBe(
      1234,
    );
  });

  it("[P1] 未知模型且未覆寫 → 0（呼叫端據此隱藏額度條，不捏造分母）", () => {
    expect(getEffectiveGeminiTranscriptionRpd(0, "not-a-model")).toBe(0);
  });
});

describe("modelRegistry — 轉錄模型說明文案", () => {
  it("[P0] 每個 LLM 模型都有 badgeKey 與 descriptionKey，且五語系齊全", () => {
    for (const model of LLM_MODEL_LIST) {
      expect(model.badgeKey, `${model.id} 缺 badgeKey`).toBeTruthy();
      expect(model.descriptionKey, `${model.id} 缺 descriptionKey`).toBeTruthy();
      for (const key of [model.badgeKey, model.descriptionKey]) {
        for (const [localeName, messages] of LOCALE_ENTRIES) {
          const value = resolveKey(messages, key);
          expect(
            typeof value === "string" && value.length > 0,
            `${localeName} 缺少 ${key}（模型 ${model.id}）`,
          ).toBe(true);
        }
      }
    }
  });

  it("[P0] 每個 Whisper 模型都有 badgeKey 與 descriptionKey", () => {
    for (const model of WHISPER_MODEL_LIST) {
      expect(model.badgeKey, `${model.id} 缺 badgeKey`).toBeTruthy();
      expect(model.descriptionKey, `${model.id} 缺 descriptionKey`).toBeTruthy();
    }
  });

  it("[P0] badgeKey / descriptionKey 在五個語系都要有對應字串", () => {
    for (const model of WHISPER_MODEL_LIST) {
      for (const key of [model.badgeKey, model.descriptionKey]) {
        for (const [localeName, messages] of LOCALE_ENTRIES) {
          const value = resolveKey(messages, key);
          expect(
            typeof value === "string" && value.length > 0,
            `${localeName} 缺少 ${key}（模型 ${model.id}）`,
          ).toBe(true);
        }
      }
    }
  });
});

describe("modelRegistry — 轉錄 provider", () => {
  it("[P0] display group 對應涵蓋所有既有 provider wire value", () => {
    expect(Object.keys(TRANSCRIPTION_PROVIDER_GROUP).sort()).toEqual(
      [...TRANSCRIPTION_PROVIDER_ID_VALUES].sort(),
    );
    expect(TRANSCRIPTION_PROVIDER_GROUP_VALUES).toEqual([
      "foundry",
      "groq",
      "gemini",
    ]);
    expect(FOUNDRY_TRANSCRIPTION_PROVIDER_VALUES).toEqual(["mai", "azure"]);
    expect(DEFAULT_FOUNDRY_TRANSCRIPTION_PROVIDER).toBe("mai");
  });

  it("[P0] Azure OpenAI 與 MAI 合併顯示為 Foundry，其餘 provider 保持獨立", () => {
    expect(toTranscriptionProviderGroup("groq")).toBe("groq");
    expect(toTranscriptionProviderGroup("azure")).toBe("foundry");
    expect(toTranscriptionProviderGroup("gemini")).toBe("gemini");
    expect(toTranscriptionProviderGroup("mai")).toBe("foundry");
  });

  it("[P0] Foundry provider guard 只接受既有 azure/mai wire value", () => {
    expect(isFoundryTranscriptionProvider("mai")).toBe(true);
    expect(isFoundryTranscriptionProvider("azure")).toBe(true);
    expect(isFoundryTranscriptionProvider("groq")).toBe(false);
    expect(isFoundryTranscriptionProvider("gemini")).toBe(false);
    expect(isFoundryTranscriptionProvider(null)).toBe(false);
  });

  it("[P0] 顯示群組 guard 拒絕非字串與未知值", () => {
    expect(isTranscriptionProviderGroup("foundry")).toBe(true);
    expect(isTranscriptionProviderGroup("groq")).toBe(true);
    expect(isTranscriptionProviderGroup("gemini")).toBe(true);
    expect(isTranscriptionProviderGroup("azure")).toBe(false);
    expect(isTranscriptionProviderGroup(null)).toBe(false);
  });

  it("[P0] 已知 provider 原樣回傳", () => {
    expect(getEffectiveTranscriptionProviderId("groq")).toBe("groq");
    expect(getEffectiveTranscriptionProviderId("azure")).toBe("azure");
    expect(getEffectiveTranscriptionProviderId("gemini")).toBe("gemini");
    expect(getEffectiveTranscriptionProviderId("mai")).toBe("mai");
  });

  it("[P0] 未知/空值 fail-closed 退回預設（避免金鑰送到非預期服務）", () => {
    expect(getEffectiveTranscriptionProviderId("openai")).toBe(
      DEFAULT_TRANSCRIPTION_PROVIDER_ID,
    );
    expect(getEffectiveTranscriptionProviderId("")).toBe(
      DEFAULT_TRANSCRIPTION_PROVIDER_ID,
    );
    expect(getEffectiveTranscriptionProviderId(null)).toBe(
      DEFAULT_TRANSCRIPTION_PROVIDER_ID,
    );
    expect(getEffectiveTranscriptionProviderId(undefined)).toBe(
      DEFAULT_TRANSCRIPTION_PROVIDER_ID,
    );
  });

  it("[P0] Gemini 轉錄模型不得是 Whisper 模型 id（會打到不存在的端點）", () => {
    expect(GEMINI_TRANSCRIPTION_MODEL).toMatch(/^gemini-/);
    expect(GEMINI_TRANSCRIPTION_MODEL).not.toMatch(/whisper/);
  });

  it("[P0] MAI 逐字稿風格只接受 verbatim，未知值安全退回 default", () => {
    expect(getEffectiveMaiTranscribeStyle("verbatim")).toBe("verbatim");
    expect(getEffectiveMaiTranscribeStyle("default")).toBe("default");
    expect(getEffectiveMaiTranscribeStyle("unexpected")).toBe("default");
    expect(getEffectiveMaiTranscribeStyle(null)).toBe("default");
  });
});

describe("modelRegistry — 模型遷移", () => {
  describe("DECOMMISSIONED_MODEL_MAP 不變量", () => {
    // 根因守衛：qwen3.6 曾同時是 DEFAULT_LLM_MODEL_ID 與 registry 成員，
    // 卻已被 Groq 下架，導致新安裝與所有遷移過來的使用者都撞 404。
    // 「預設模型不得出現在下架表」可在下次下架時直接把問題擋在 CI。
    it("[P0] 預設模型必須存活，且不得是已下架 ID", () => {
      expect(findLlmModelConfig(DEFAULT_LLM_MODEL_ID)).toBeDefined();
      expect(DEFAULT_LLM_MODEL_ID in DECOMMISSIONED_MODEL_MAP).toBe(false);
    });

    it("[P0] registry 內不得有任何已下架 ID", () => {
      for (const model of LLM_MODEL_LIST) {
        expect(
          model.id in DECOMMISSIONED_MODEL_MAP,
          `${model.id} 同時存在於 LLM_MODEL_LIST 與 DECOMMISSIONED_MODEL_MAP`,
        ).toBe(false);
      }
    });

    // 刻意不斷言「預設不得為 preview」：現行預設 qwen3.8 即為 preview，
    // 這是維持既有模型族與遷移行為的產品決策，不再依賴已消失的額度差異。
    // 上面兩條守衛仍能擋住真正的失效——把模型加進下架表卻忘了換預設——
    // 那正是 qwen3.6 事件的形狀。

    it("[P0] 每個 map value 是存活模型或另一個 map key（結構不變量，抓 typo）", () => {
      for (const [key, value] of Object.entries(DECOMMISSIONED_MODEL_MAP)) {
        const isLiveModel = findLlmModelConfig(value) !== undefined;
        const isAnotherKey = value in DECOMMISSIONED_MODEL_MAP;
        expect(
          isLiveModel || isAnotherKey,
          `${key} → ${value}: value 既非存活模型也非另一個 map key（可能是 typo）`,
        ).toBe(true);
      }
    });

    it("[P0] 每條遷移鏈無環且終點為存活模型", () => {
      for (const startKey of Object.keys(DECOMMISSIONED_MODEL_MAP)) {
        const seen = new Set<string>();
        let cur: string | undefined = startKey;
        while (cur && !findLlmModelConfig(cur)) {
          expect(seen.has(cur), `遷移鏈出現環：${startKey} … ${cur}`).toBe(
            false,
          );
          seen.add(cur);
          cur = DECOMMISSIONED_MODEL_MAP[cur];
        }
        expect(
          cur ? findLlmModelConfig(cur) : undefined,
          `${startKey} 的遷移鏈終點不是存活模型`,
        ).toBeDefined();
      }
    });

    it("[P0] 預設模型本身存在於 registry", () => {
      expect(findLlmModelConfig(DEFAULT_LLM_MODEL_ID)).toBeDefined();
    });

    it("[P1] gemini-3.1-pro-preview（新增 Pro 級）存在且 providerId=gemini", () => {
      const config = findLlmModelConfig("gemini-3.1-pro-preview");
      expect(config).toBeDefined();
      expect(config?.providerId).toBe("gemini");
    });

    it("[P0] qwen3.8-27b 使用官方免費額度與價格", () => {
      const config = findLlmModelConfig("qwen/qwen3.8-27b");
      expect(config).toMatchObject({
        providerId: "groq",
        badgeKey: "settings.modelBadge.default",
        inputCostPerMillion: 0.8,
        outputCostPerMillion: 4,
        freeQuotaRpd: 1_000,
        freeQuotaTpd: 200_000,
        isDefault: true,
      });
    });

    it("[P0] GPT OSS 模型使用 Groq 官方目前單價與額度", () => {
      expect(findLlmModelConfig("openai/gpt-oss-120b")).toMatchObject({
        providerId: "groq",
        inputCostPerMillion: 0.33,
        outputCostPerMillion: 0.71,
        freeQuotaRpd: 1_000,
        freeQuotaTpd: 200_000,
      });
      expect(findLlmModelConfig("openai/gpt-oss-20b")).toMatchObject({
        providerId: "groq",
        inputCostPerMillion: 0.17,
        outputCostPerMillion: 0.36,
        freeQuotaRpd: 1_000,
        freeQuotaTpd: 200_000,
      });
    });

    it("[P0] 五語系不得殘留已失真的高 token 額度 badge", () => {
      for (const [localeName, messages] of LOCALE_ENTRIES) {
        expect(
          resolveKey(messages, "settings.modelBadge.highTokenQuota"),
          `${localeName} 仍保留已失真的 highTokenQuota`,
        ).toBeUndefined();
      }
    });
  });

  describe("getEffectiveLlmModelId", () => {
    it("[P0] registry 內的 id 原樣返回", () => {
      expect(getEffectiveLlmModelId(DEFAULT_LLM_MODEL_ID)).toBe(
        DEFAULT_LLM_MODEL_ID,
      );
      expect(getEffectiveLlmModelId("openai/gpt-oss-120b")).toBe(
        "openai/gpt-oss-120b",
      );
    });

    it("[P0] 已下架的舊預設 llama-3.3-70b 遷移到新預設", () => {
      // 該 entry 仍指向 qwen3.6，由迴圈解析續跳到現役的 qwen3.8
      expect(getEffectiveLlmModelId("llama-3.3-70b-versatile")).toBe(
        "qwen/qwen3.8-27b",
      );
    });

    it("[P0] 2026-09 下架的 qwen3.6 遷移到 qwen3.8", () => {
      expect(getEffectiveLlmModelId("qwen/qwen3.6-27b")).toBe(
        "qwen/qwen3.8-27b",
      );
    });

    it("[P0] 07-17 下架的 scout / qwen3-32b 遷移到存活模型", () => {
      expect(
        findLlmModelConfig(
          getEffectiveLlmModelId("meta-llama/llama-4-scout-17b-16e-instruct"),
        ),
      ).toBeDefined();
      expect(
        findLlmModelConfig(getEffectiveLlmModelId("qwen/qwen3-32b")),
      ).toBeDefined();
    });

    it("[P0] null（舊版升級）→ 預設", () => {
      expect(getEffectiveLlmModelId(null)).toBe(DEFAULT_LLM_MODEL_ID);
    });

    it("[P0] 完全未知的 id → 預設", () => {
      expect(getEffectiveLlmModelId("totally-made-up-model")).toBe(
        DEFAULT_LLM_MODEL_ID,
      );
    });
  });

  // 這些是真正的實作（settingsStore.test.ts 把此模組整包 mock 掉，
  // 那裡跑的是 mock 的複製品，無法證明本體正確）。
  describe("MAI 轉錄模型 registry", () => {
    it("[P0] 模型 ID 必須是小寫 kebab 且以 mai- 開頭", () => {
      // 用量統計以 SQL `model LIKE 'mai-%'` 分桶；不符者會被誤算進 Groq 免費額度
      for (const model of MAI_TRANSCRIPTION_MODEL_LIST) {
        expect(model.id).toBe(model.id.toLowerCase());
        expect(model.id.startsWith("mai-")).toBe(true);
      }
    });

    it("[P0] 只提供 2.5 與 2，並帶正確費率、詞彙上限與預設旗標", () => {
      expect(MAI_TRANSCRIPTION_MODEL_LIST).toEqual([
        {
          id: "mai-transcribe-2.5",
          displayName: "MAI-Transcribe 2.5",
          descriptionKey: "settings.azure.maiModelDescription.v25",
          costPerHour: 0.1,
          maxVocabularyTerms: 10_000,
          isDefault: true,
        },
        {
          id: "mai-transcribe-2",
          displayName: "MAI-Transcribe 2",
          descriptionKey: "settings.azure.maiModelDescription.v2",
          costPerHour: 0.1,
          maxVocabularyTerms: 200,
          isDefault: false,
        },
      ]);

      const ids = MAI_TRANSCRIPTION_MODEL_LIST.map((m) => m.id);
      expect(DEFAULT_MAI_TRANSCRIPTION_MODEL_ID).toBe("mai-transcribe-2.5");
      expect(RETIRED_MAI_TRANSCRIPTION_MODEL_ID).toBe("mai-transcribe-1.5");
      expect(ids).toContain(DEFAULT_MAI_TRANSCRIPTION_MODEL_ID);
      expect(DEFAULT_MAI_TRANSCRIPTION_MODEL_ID).not.toBe(
        RETIRED_MAI_TRANSCRIPTION_MODEL_ID,
      );
      expect(ids).not.toContain(RETIRED_MAI_TRANSCRIPTION_MODEL_ID);
      expect(
        MAI_TRANSCRIPTION_MODEL_LIST.filter((m) => m.isDefault),
      ).toHaveLength(1);
    });

    it("[P0] isMaiTranscriptionModelId 只接受正規 ID", () => {
      expect(isMaiTranscriptionModelId("mai-transcribe-2.5")).toBe(true);
      expect(isMaiTranscriptionModelId("mai-transcribe-2")).toBe(true);
      // 大小寫變體是 wire 名稱，不是正規 ID
      for (const invalid of [
        RETIRED_MAI_TRANSCRIPTION_MODEL_ID,
        "MAI-Transcribe-2",
        "mai-transcribe-1",
        "mai-transcribe-3",
        "whisper-large-v3",
        "",
        null,
        undefined,
        42,
      ]) {
        expect(isMaiTranscriptionModelId(invalid)).toBe(false);
      }
    });

    it("[P0] findMaiTranscriptionModelConfig 只回傳現役模型", () => {
      expect(findMaiTranscriptionModelConfig("mai-transcribe-2.5")).toEqual(
        MAI_TRANSCRIPTION_MODEL_LIST[0],
      );
      expect(findMaiTranscriptionModelConfig("mai-transcribe-2")).toEqual(
        MAI_TRANSCRIPTION_MODEL_LIST[1],
      );
      expect(
        findMaiTranscriptionModelConfig(RETIRED_MAI_TRANSCRIPTION_MODEL_ID),
      ).toBeUndefined();
      expect(
        findMaiTranscriptionModelConfig("mai-transcribe-99"),
      ).toBeUndefined();
    });

    it("[P0] 2.5 為預設、2 保留、1.5 與未知值退回 2.5", () => {
      expect(resolveInitialMaiTranscriptionModelId("mai-transcribe-2.5")).toBe(
        "mai-transcribe-2.5",
      );
      expect(resolveInitialMaiTranscriptionModelId("mai-transcribe-2")).toBe(
        "mai-transcribe-2",
      );
      expect(
        resolveInitialMaiTranscriptionModelId(
          RETIRED_MAI_TRANSCRIPTION_MODEL_ID,
        ),
      ).toBe(DEFAULT_MAI_TRANSCRIPTION_MODEL_ID);
      expect(
        resolveInitialMaiTranscriptionModelId("mai-transcribe-99"),
      ).toBe(DEFAULT_MAI_TRANSCRIPTION_MODEL_ID);
      expect(resolveInitialMaiTranscriptionModelId(undefined)).toBe(
        DEFAULT_MAI_TRANSCRIPTION_MODEL_ID,
      );
    });

    it("[P0] 為純函式：同輸入同輸出，兩個視窗不會算出不同結果", () => {
      const inputs: unknown[] = [
        undefined,
        "mai-transcribe-2.5",
        "mai-transcribe-2",
        "bogus",
      ];
      for (const saved of inputs) {
        expect(resolveInitialMaiTranscriptionModelId(saved)).toBe(
          resolveInitialMaiTranscriptionModelId(saved),
        );
      }
    });
  });
});
