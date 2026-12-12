# Development Guide

> 本機開發、測試、除錯、常見任務
> 掃描日期：2026-05-08 · 版本：0.9.5

---

## 一、Prerequisites

| 項目        | 版本 / 說明                                          |
| ----------- | ---------------------------------------------------- |
| **Node.js** | **24**（鎖定於 `.nvmrc`）— 用 `nvm use` 自動切換     |
| **pnpm**    | **10.28.2**（鎖定於 `package.json#packageManager`）— 啟用方式：`corepack enable && corepack prepare` |
| **Rust**    | **stable** — `rustup default stable`                 |
| **Xcode CLT** | macOS only — `xcode-select --install`              |
| **MSVC** + Build Tools | Windows only — Visual Studio Installer 安裝 C++ build tools |

> 不可用 `npm` / `yarn` 安裝；CI 嚴格使用 pnpm `--frozen-lockfile`。

---

## 二、初次設置

```bash
# 1. clone repo
git clone https://github.com/chenjackle45/SayIt.git
cd SayIt

# 2. 切到正確 Node 版本
nvm use            # → Node 24

# 3. 啟用 pnpm（如果還沒）
corepack enable
corepack prepare

# 4. 安裝依賴（嚴格依照 lockfile）
pnpm install --frozen-lockfile

# 5. 確認 Rust toolchain
rustup default stable
```

---

## 三、開發指令

### 3.1 啟動開發環境

```bash
# 同時啟動 Vite dev server (1420) + Tauri runtime
pnpm tauri dev
```

啟動流程：
1. Vite dev server 在 `http://localhost:1420` 跑兩個 entry（HUD + Dashboard）
2. Tauri 編譯 Rust runtime（首次約 1-2 分鐘）
3. 開啟兩個視窗（HUD 預設不可見、Dashboard 可見）

### 3.2 純 frontend 開發（不啟動 Tauri runtime）

```bash
pnpm dev
# 只啟 Vite dev server 在 1420，Tauri Command 都會 timeout
```

> 適合單純改 UI / 純前端邏輯。但任何 Tauri Command 呼叫會卡住，最好還是用 `pnpm tauri dev`。

### 3.3 型別檢查

```bash
pnpm exec vue-tsc --noEmit    # 一次性
```

> 型別檢查**不會**自動執行。要在編輯後手動觸發可用 `scripts/hooks/typecheck.sh <file>`（選用 handler，未註冊為自動 hook）。

### 3.4 測試

```bash
pnpm test                     # Vitest unit + component
pnpm test:watch               # watch mode
pnpm test:coverage            # 覆蓋率報告（@vitest/coverage-v8）
pnpm test:e2e                 # Playwright E2E
pnpm test:e2e:ui              # Playwright UI mode
```

Rust 測試：
```bash
cd src-tauri
cargo test --workspace        # 全部 Rust tests
cargo test find_monitor       # 跑特定函式測試
```

### 3.5 Lint / Format

```bash
pnpm exec eslint src                                   # ESLint（CI 用的範圍；--fix 才會改檔）
cargo fmt --manifest-path src-tauri/Cargo.toml         # rustfmt
```

> Lint / format **不會**自動執行。`cargo clippy` 已在 CI 的 macOS + Windows job 執行（`--workspace --all-targets -- -D warnings`），本機可用相同命令先跑一次。

### 3.6 Build（不打 binary）

```bash
pnpm build                    # vue-tsc --noEmit && vite build → dist/
```

### 3.7 Build 桌面 binary

```bash
pnpm tauri build              # release 模式，產出 macOS .dmg / Windows .exe
pnpm tauri build --debug      # debug 模式（保留 symbols，產出較大但可 debug）
```

> ⚠️ 安全相關功能（CSP、AX 權限、自動更新）必須用 `--debug` 模式測，因為 dev mode 不受 CSP 影響。

---

## 四、常見開發任務

### 4.1 加一個設定欄位

```
1. src/types/settings.ts          ── 加欄位型別
2. src/stores/useSettingsStore.ts ── 加 state、loadSettings、saveSettings 路徑
3. src/views/SettingsView.vue     ── 加 UI（用 shadcn-vue 元件）
4. （若需通知）emit 'settings:updated'
```

### 4.2 加一個 Tauri Command

詳見 `api-contracts-backend.md` §七的 checklist。摘要：

```
1. src-tauri/src/plugins/<module>.rs ── 寫 #[command] fn
2. src-tauri/src/lib.rs               ── 在 invoke_handler! 註冊
3. （若有 event）模組頂部加 pub const NAME = "..."
4. src/types/events.ts                ── 加 *Payload 介面
5. src/composables/useTauriEvents.ts  ── 加 event 常數
6. 用 ipc-review skill / tauri-reviewer agent 審查
```

### 4.3 加一個 SQLite 欄位

```
1. src/lib/database.ts ── 在 v8 之後追加 v9 migration block
   - DDL（ADD COLUMN）放 transaction 外
   - 用 addColumnIfNotExists() 確保冪等
   - 包 BEGIN/COMMIT 跑 INSERT OR REPLACE schema_version
2. src/types/transcription.ts（或對應檔）── 加欄位型別
3. mapRowToRecord 加映射（snake → camel + boolean conversion）
4. 對應 store 寫入 / 讀取邏輯加上新欄位
```

> ❌ **絕對不要**改舊 migration（v1～v8）— 已部署的使用者那邊已經跑過。

### 4.4 加一個 LLM Provider

```
1. src/lib/llmProvider.ts:
   - 在 LlmProviderId 型別加新值
   - 實作 buildFetchParams 對應 case
   - 實作 parseProviderResponse 對應 case
2. src/lib/modelRegistry.ts:
   - 在 LLM_MODEL_LIST 加新模型
   - 設定 providerId 欄位
   - 確認 getDefaultModelIdForProvider 有對應
3. src-tauri/capabilities/default.json ── http:default 加新 URL
4. src-tauri/tauri.conf.json ── connect-src CSP 加新 host（很容易漏！）
```

### 4.5 加一個自訂 i18n 字串

```
1. src/i18n/locales/{zh-TW,zh-CN,en,ja,ko}.json ── 五個語系都要加
2. 元件內：const { t } = useI18n(); t('your.key')
3. 全域場景（如 prompt）：i18n.global.t('your.key')
```

### 4.6 設定頁分類與服務連線

設定頁分成「AI 與文字」「服務連線」「一般與錄音」「資料與隱私」「關於與診斷」。轉錄與文字整理各自選服務與模型；憑證只在服務連線管理，Groq／Gemini 可由兩個用途共用，不要求使用者先設定 Groq。

完整「關於 SayIt」品牌卡片為設定頁共用第一張卡片，位於分類選單上方，所有分類僅共用一張；作者資訊、原作者 credit 與外部連結保留。側欄預設入口回到頂端先顯示品牌，即使已在預設設定頁再次點側欄也相同；明確分類、管理連線及返回工作階段的 query 不強制回頂，保留定位與焦點。

「AI 與文字」頂端固定為文字輸出偏好，輸出語言與複製開關沿用即時儲存。Azure／Microsoft Foundry 的資源與 Endpoint 進階覆寫初次載入一律收合，即使已有覆寫值；保留顯示／隱藏按鈕。展開狀態只由手動操作決定，載入、儲存或放棄連線不自動展開，也不清除隱藏欄位的值；重新進入設定頁才回到收合。

分類使用 `/settings?section=ai|connections|general|data|about` 的 hash route query；側欄 `/settings` 固定回 AI，無效分類也回 AI。`connection` 僅接受供應商 ID，`workflow` 僅接受 `transcription|enhancement`；URL 不可包含憑證或表單內容。未完成設定的啟動導引不覆蓋已在設定頁的分類深連結。

既有即時儲存的開關／選單維持原行為；連線文字、Azure 驗證方式及 Prompt 仍明確儲存。分類切換保留本頁記憶體草稿，不持久化。連線有草稿時暫停對應用途測試與部署載入，需儲存或放棄後再操作；Azure 開關不能夾帶草稿，登入按鈕明示「儲存連線並登入」。部署清單只讀已存配置，且忽略配置變更前的回應。停用 Azure 仍保留既有切回 Groq 的行為。

`ConnectionTestButton` 的 `contextKey` 是不含敏感資訊的本地世代，配置變動清除舊結果；等待中的請求鎖定到原 Promise 結束。`SettingsAudioInput` 只在一般分類掛載並持有預聽，離開分類即清理；備份匯入不會在資料分類啟動麥克風。新增設定時應同步分類、五語系與對應測試，不新增另一個憑證入口或草稿 owner。

---

## 五、Debugging

### 5.1 Webview DevTools

- macOS：右鍵點 webview → Inspect Element（dev mode 預設啟用）
- Windows：相同操作
- Production：DevTools 預設關閉

### 5.2 Rust Console

`pnpm tauri dev` 終端會顯示 Rust 端 `println!` / `eprintln!` 輸出。

前端記錄請用 `src/lib/logger.ts`（`console.*` 已自動轉送到 `tauri-plugin-log`）或直接呼叫 `@tauri-apps/plugin-log` 的 `info()`/`error()`；是否寫入檔案由設定頁「除錯記錄」開關（`set_file_logging_enabled`）控制。

### 5.3 Sentry

production / staging 環境自動上報；dev 模式不上報（`get_sentry_environment()` 檢查）。

### 5.4 Database 查看

```bash
# macOS
sqlite3 ~/Library/Application\ Support/com.sayit.app/app.db

# Windows
sqlite3 %APPDATA%\com.sayit.app\app.db

# 範例查詢
> .tables
> SELECT * FROM transcriptions ORDER BY timestamp DESC LIMIT 10;
> SELECT version FROM schema_version;
```

⚠️ 開發 dev 模式時 SQLite 仍會用同一個 OS 路徑，**dev 與 production data 共用** — 測試破壞性 migration 前先備份 `app.db`。

### 5.5 Tauri Log

已採用官方 `tauri-plugin-log`：Rust 用 `log::info!`/`log::warn!`/`log::error!`，前端 `console.*` 由 `src/lib/logger.ts` 的 `installConsoleForwarding()` 轉送到同一 pipeline。輸出目標為 Stdout（dev 永遠開）＋ `LogDir`（`app_log_dir()/sayit*.log`）。是否寫檔由 `set_file_logging_enabled` command 控制的 `FILE_LOG_ENABLED` 旗標 + builder `.filter` 決定（設定頁「除錯記錄」開關，預設關閉）。舊的自訂 `debug_log` command 已移除。Log 資料夾可由 `open_log_folder` command 開啟，舊檔由 `cleanup_old_logs(days)` 依保留天數清理（與錄音清理獨立）。

### 5.6 AI 整理 429 排查

失敗 log 僅記安全的 `provider`、已知模型 ID（自訂部署顯示 `custom`）、`status=429`、`limitType`、`limit`、白名單內的 `errorType`／`errorCode`、`retryAfterMs`、`remainingTokens`、`remainingRequests` 及 `retried`；不記回應 body、組織識別字、逐字稿或金鑰。Groq 的 `x-ratelimit-remaining-tokens` 是總每分鐘 Token 配額，`x-ratelimit-remaining-requests` 是每日請求配額；另外可能有獨立的 ITPM／OTPM，限制種類以 429 回應訊息解析結果為準，不能用總 TPM 剩餘量排除 OTPM。OTPM 的 `Requested > Limit` 且服務端限值小於目前 `max_tokens` 時，依帳號金鑰與模型記住限值，於原有 deadline 內降低輸出上限立即重試一次；不預設壓低付費帳號限額，截斷輸出不會貼上。整理結果若因輸出長度上限而截斷，正常／重送轉錄均貼原文，HUD 顯示輸出上限警示 6 秒；其他空輸出維持原有提示。其他有限且不超過 2 秒的短暫限流只重試一次，整個 Groq 整理流程共用 5 秒時限；每日額度或無法判定等待時間時不重試。Sentry 僅在 production/staging 上報，因此 dev log 次數不等於 Sentry 事件次數；切勿根據兩者差距直接推斷 SDK 丟事件。

### 5.7 字典提示候選優先序

轉錄與文字整理共用 `getTopTermListByWeight(50)`：候選先排 `source="manual"` 的詞，再依同來源的 weight、created_at 降序選取。手動新增與來源為 manual 的匯入詞同等處理，不改寫已儲存權重，也不改字典頁的顯示排序；手動詞超過名額時，AI 詞可能不會入選。

Whisper formatter 沿用現有 50 詞、200 估算 token 及長詞保護，選取後反轉讓高優先序詞落在提示尾端。不額外擴大預算，也不保證各 provider 一定採用候選詞。

### 5.8 自訂 Prompt 與文字輸出語言

`getAiPrompt()` 提供未加工的 Prompt，供設定畫面編輯與儲存；一般 AI 整理請求使用 `getAiPromptForEnhancement()`。自訂模式會在執行時附加由「文字輸出語言」設定導出的繁體／簡體字形政策，不改寫已儲存的 Prompt，也不翻譯英文或替換地區用語。精簡與積極模式維持原有 Prompt。

---

## 六、Copilot Hook 與選用檢查腳本

`.github/hooks/protect-config.json` 是本 repo 唯一的 Copilot 原生 hook 設定（`version: 1`），只註冊一個 `PreToolUse` hook（matcher `Edit|Write`）：

| Hook | 行為 |
| ---- | ---- |
| `scripts/hooks/protect-config.sh`（Bash）<br>`scripts/hooks/protect-config.ps1`（PowerShell） | 🔴 直接修改 `Cargo.lock` / `pnpm-lock.yaml` / `package-lock.json` / `yarn.lock` → 回 `permissionDecision: deny` 並附理由；🟡 `tauri.conf.json` / `Cargo.toml` 送出提醒但放行；其他檔案不輸出、走預設權限流程 |

判定細節：兩支 handler 都同時支援 PascalCase（`tool_input`）與 camelCase（`toolArgs`）payload、物件型 `path` / `file_path`，以及 freeform `apply_patch`／unified diff。判定順序為：

1. 蒐集候選路徑 =「明確 path 欄位」∪「patch / diff header 路徑」（含 rename 目的地 `*** Move to:` 與 Windows 絕對路徑）。掃 patch header 前會先清空 `old_str` / `new_str` / `file_text` 等**內容欄位**，所以文件裡的 ```` ```diff ```` 範例不會被誤判成真的要改 lockfile。
2. 任一候選的 basename 是 lockfile → deny（`docs/my-pnpm-lock.yaml.md` 這種不同檔名不會誤判）。
3. `tauri.conf.json` / `Cargo.toml` → 送出提醒後放行。
4. **候選為空、payload 為空、stdin 讀取失敗，或候選路徑含無法還原的 `\uXXXX` 跳脫 → fail-closed（deny + exit 2）**。

兩支 handler 對同一組合成 payload 的判定必須完全一致（已用 25 組 payload 交叉驗證）。

`scripts/hooks/` 另有三支**選用、預設不啟用**的檢查 handler：

| Handler | 行為 |
| ------- | ---- |
| `typecheck.sh` | `pnpm exec vue-tsc --noEmit`（全專案檢查） |
| `eslint.sh` | `pnpm exec eslint <file>`（**不帶 `--fix`**，不改工作樹） |
| `rustfmt.sh` | `rustfmt --check --edition 2021 <file>`（只回報差異） |

三支都接受「檔案路徑當第一個參數」或「hook JSON 從 stdin」兩種輸入，並保留底層工具的原始 exit code。`typecheck.sh` / `eslint.sh` 會先找 `pnpm`，找不到時改用 `corepack pnpm`；必要工具、repository root 或目標檔案不存在時會明確回傳非零，不會把「未執行」誤報為通過。刻意**不**註冊為自動 PostToolUse hook：每次編輯都跑全專案型別檢查太昂貴，而自動 `--fix` / 格式化會在使用者不知情下改動工作樹。

---

## 七、Code Style

### 7.1 命名

| 類型              | 慣例                       |
| ----------------- | -------------------------- |
| 變數 / 函式       | `camelCase`                |
| Vue 元件 / class  | `PascalCase`               |
| 不可變常數        | `UPPER_SNAKE_CASE`         |
| 資料夾            | `kebab-case`               |
| 型別介面後綴      | `*Props` / `*Dto` / `*Model` / `*Record` / `*Payload` / `*Config` / `*Entry` / `*Handle` |

### 7.2 函式語意

- 4-6 字、動詞 + 受詞（`generateMonthlySalesReport()` 而非 `genReport()`）
- Boolean 用 `is/has/can/should` 前綴
- 責任後綴：`*Service` / `*Repository` / `*Adapter` / `*Util` / `*Helper`

### 7.3 註解

- 預設不寫 — 只在「為什麼非顯而易見」時加（隱性限制、邊界 case、特殊解法）
- 不寫「做什麼」（識別字已說明）
- 不寫「current task / fix / callers」（屬於 PR description）

### 7.4 Vue 規範

- `<script setup lang="ts">` only
- 不用 Options API
- 不用 `defineComponent`（改用 setup syntax）

### 7.5 Rust 規範

- 沿用 `rustfmt` 預設 + `cargo clippy` 建議
- macOS / Windows 平台特化用 `#[cfg(target_os = "...")]`
- 不要 panic — 用 `Result<T, E>` 或 `Result<T, String>`

---

## 八、Pre-commit Checklist

```
□ pnpm test                                    全部單元測試通過
□ pnpm exec vue-tsc --noEmit                   無型別錯誤
□ pnpm exec eslint src                         ESLint 無錯
□ cargo fmt --manifest-path src-tauri/Cargo.toml --check
□ cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets -- -D warnings
□ cargo test --manifest-path src-tauri/Cargo.toml --workspace
□ 若改 IPC：用 ipc-review skill / tauri-reviewer agent 雙端對齊審查
□ 若改 UI：先在 design.pen 完成設計稿
□ 若改 SQL schema：寫 v(N+1) migration 不改舊 migration
```

> 也可以直接用 `verify` skill，它就是上面這組權威命令的清單。

---

## 九、Copilot Custom Agents

| Agent | 位置 | 用途 |
| ----- | ---- | ---- |
| `tauri-reviewer` | `.github/agents/tauri-reviewer.agent.md` | 唯讀審查 Rust↔Vue IPC 一致性（Command 註冊、Event 名稱、Payload 型別、錯誤處理） |

同名功能也有 skill 版本：`.github/skills/ipc-review/`。兩者都只做唯讀審查，不修改程式碼。

---

## 十、Common Pitfalls

| 陷阱                                                                  | 解法                                                                                |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 用 `fetch()` 直接呼叫 API → CORS 錯誤                                 | 改用 `import { fetch } from "@tauri-apps/plugin-http"`                              |
| `views/` 直接 `import` lib → 違反依賴規則                              | 改用 Pinia store 包裝                                                               |
| dev 模式測 CSP 沒問題、prod build 出錯                                 | 用 `pnpm tauri build --debug` 測                                                    |
| 改了 `tauri.conf.json` CSP 但忘了改 `capabilities/default.json`        | 兩處要同步                                                                          |
| 改了 SQLite migration 寫到 v9，但漏了 schema_version INSERT           | 下次啟動會重跑（無害但日誌會抱怨）                                                  |
| 加 Rust Command 忘記在 `invoke_handler!` 註冊                          | Rust 編譯通過但前端 `invoke()` 會 timeout 或回 "command not found"                  |
| Cmd+V 在 Fn 按住期間執行 → 輸入 "c" 字元                                | 已知 issue #25，避開即可                                                            |
| 開兩個 dev session（兩個 .app） → 全域熱鍵廣播                          | v0.9.5 已導入 `tauri-plugin-single-instance` 防止                                   |
| 開機自動啟動跑到 debug 建置、每次登入冒出 console 黑視窗                | autostart 登錄值名稱取自 productName、**與 identifier 無關**（Windows 為 `HKCU\...\Run\SayIt`），任何建置呼叫 `enable()` 都會覆寫同一把。現由 `is_debug_build` 擋掉 debug 的首次自動註冊，且 debug 改用獨立名稱 `SayIt (dev)`；若已被搶走，手動把該值改回正式版路徑 |
| 改 identifier 做診斷建置後，行為與正式版不一致                          | 換 identifier 會得到**獨立的** store／SQLite／single-instance 鎖，等同全新安裝（會被視為「首次啟動」），且能與正式版同時執行；診斷完記得清掉 `%APPDATA%\<identifier>` 與殘留的自啟動登錄值 |
