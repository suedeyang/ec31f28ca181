# 高雄市全市版設定步驟（v2.0.3）

## 上線前確認

全市版會彙總其他學校的裝置電量資料。公開部署前，請先取得教育局同意（部署方式、權限分級、金鑰範圍、判定服務由誰持有）；未取得同意前，建議先在本機或校內主機試行，不要公開上線。

## 這一版怎麼運作（先看懂再動手）

- 網頁**沒有選校功能**。老師在校內開啟頁面 → 系統查上網 IP → 向判定服務（Google Apps Script）問「我屬於哪一校」→ 只載入該校的巡檢清單。不在任何學校網段內時，顯示「無法判定你所在的學校」，不顯示任何學校資料。
- **網段對照表不公開**：它不在網頁裡，也不在 GitHub repo 裡。它只存在兩個地方——GitHub Secret（`IP_RANGES_JSON`）與 GAS 判定服務的指令碼屬性。公開網頁只問得到「我這一校」的資料位置，拿不到整份對照表；各校資料檔名是不可猜測的代號（HMAC），無法用學校編號逐一試出他校資料。
- 已知限制：IP 判定是便利功能、不是存取控制。GAS 讀不到訪客真實來源 IP，懂技術的人可改參數試出各校檔案位置，VPN 也能偽裝網段。真正限制各校只能看本校，需要局端主機判定（看得到真實 IP）或登入機制——這點已寫進局端提案，請局端決定。

## 1. 建立 repo 並上傳

1. 在 GitHub 建立新 repo（例如 `kaohsiung-battery-monitor`）。
2. 把本專案全部檔案上傳。注意 `.github/workflows/monitor.yml` 在隱藏資料夾裡，網頁拖放容易漏掉——請用該資料夾的 upload 頁面逐一上傳，上傳後檢查 repo 檔案樹，確認 `.github/workflows/monitor.yml`、`gas/Code.gs`、`scripts/fetch_city.py` 都在。
3. **不要上傳網段表**：正式網段表是另外交付的私密檔（`ip-ranges-私密-只貼進Secrets.json`），只貼進下一步的 Secret，絕不上傳 repo。repo 裡只有格式範例 `scripts/ip-ranges.example.json`。

## 2. 設定 Secrets（共 6 個）

repo → Settings → Secrets and variables → Actions → New repository secret，逐一建立：

- `JAMF_NETWORK_ID`：教育局租戶 Network ID
- `JAMF_API_KEY`：局端核發的唯讀 API 金鑰
- `SCHOOL_FILE_SECRET`：自己想一組長隨機字串（用來產生各校不可猜測的資料檔名；設定後不要再改，改了所有學校檔名會一起換）
- `IP_RANGES_JSON`：開啟私密檔 `ip-ranges-私密-只貼進Secrets.json`，全選複製，整份貼上（約 22KB，含 378 個網段）
- `GAS_LOOKUP_URL`：第 3 步 GAS 部署後得到的網頁應用程式網址（先做第 3 步再回來填）
- `GAS_ADMIN_TOKEN`：自己想一組長隨機字串（要與 GAS 指令碼屬性 `ADMIN_TOKEN` 填同一組）

金鑰只放 Secrets，不要貼在程式碼、commit 訊息或聊天裡。

## 3. 部署 GAS 判定服務

1. 開 script.google.com 新增專案，把 `gas/Code.gs` 全部貼上（`REPO` 改成你的 repo：`帳號/kaohsiung-battery-monitor`）。
2. 專案設定 → 指令碼屬性，新增兩項：`ADMIN_TOKEN`（與 Secret `GAS_ADMIN_TOKEN` 同一組）、`GITHUB_TOKEN`（Fine-grained PAT，只授權這個 repo、只給 Actions Read and write）。
3. 部署 → 新增部署作業 → 網頁應用程式（執行身分：我；存取權：所有人）→ 複製網址。
4. 把網址填進 repo 的 `config.json` 的 `lookupUrl`，並填進 Secret `GAS_LOOKUP_URL`。
5. 在 GAS 編輯器執行一次 `setup()`（建立每小時觸發器並試跑）。

## 4. 開啟 GitHub Pages

repo → Settings → Pages → Build and deployment → Source 選 **GitHub Actions**。

## 5. 首次執行

repo → Actions → 「高雄市 iPad 電量監控（每小時）」→ Run workflow，勾選 **initialize_history** 後執行。完成後網站網址為 `https://你的帳號.github.io/kaohsiung-battery-monitor/`。

之後每小時自動更新（workflow 內建排程＋GAS 鬧鐘）。每一輪 Actions 會把最新網段表同步到 GAS 判定服務（官方網段＋裝置 IP 推導補齊）。

## 6. 驗證（照順序打勾）

- [ ] Actions 最新一輪日誌出現「網段表 OK：378 個網段」與「完成」
- [ ] Actions 日誌出現「GAS 同步回應：{"ok":true...}」
- [ ] 在校內網路開啟頁面，自動顯示本校裝置（無選校選單、無 Jamf 按鈕）
- [ ] 用手機行動網路（校外）開啟，顯示「無法判定你所在的學校」，不顯示任何學校資料
- [ ] 點一台裝置看詳情、列印巡檢單都正常
- [ ] repo 檔案樹裡**沒有** `scripts/ip-ranges.json`（只有 `.example` 範例）

## 可調整項目（config.json）

- `thresholds`：危險／偏低門檻、半夜門檻、沒回報時數
- `night`：半夜時段（預設 00:00–07:30）
- `lookupUrl`：GAS 判定服務網址
- `schoolIpPrefixes`：裝置 IP 推導備援網段時認定的教育網路前綴

## 網段表怎麼更新

官方網段以 TANet WHOIS 公開查詢掃描 163.32、163.16、163.28、163.31（含子網段探測）取得，共 378 個網段、涵蓋教育局學校名單 383 校中的 362 校（94.5%）；其餘學校由裝置回報 IP 每小時自動推導補齊。網段有異動時，重新掃描 WHOIS 產出新表，更新 Secret `IP_RANGES_JSON` 即可，下一輪自動生效。學校行政區與學制分類以教育局學校資料 Open Data 快照（`scripts/schools-kh.json`，公開資料，可進 repo）為準。

## 版本紀錄

- v2.0.3（2026-12-19）：修正巡檢分組——Jamf 群組順序第一個常是「KH All Managed iPad」等全市通用群組（2026-12-19 龍華裝置實測），舊版取第一個會把全校擠成一組。改為：裝置代號充電車型態 → 最具體 Jamf 群組（排除全市／全校通用群組）→ 裝置代號前段 → 未分組；裝置詳情分開顯示巡檢分組與完整 Jamf 群組，搜尋可用任一 Jamf 群組名或資產編號。全市彙總改只在判定到學校後顯示（meta.json 不再含統計，校外 IP 只看到判定提示）。v2.0.2 的分組備援（僅群組為空時推導）已被本版取代。
- v2.0.2（2026-12-19）：新增群組為空時的代號推導備援（已被 v2.0.3 取代）。
- v2.0.1（2026-12-19）：網段表移出公開 repo——改存 GitHub Secret `IP_RANGES_JSON`，workflow 執行時還原、缺失時停跑示警；新增 `.gitignore`；設定步驟全面更新為 IP 判定版（6 個 Secrets＋GAS 部署）；GAS 註明判定參數限制。網頁功能與 v2.0.0 相同。
- v2.0.0（2026-12-19）：移除選校功能與全市總覽，改為純 IP 判定；網段表改存 GAS 判定服務、各校檔名改 HMAC 代號、公開資料只剩全市彙總。
- v1.2.2（2026-12-19）：修正手動換校後 IP 提示條未隱藏的缺陷。
- v1.2.1（2026-12-19）：補掃 163.31 與子網段探測，網段表 378 個、涵蓋 362/383 校。
- v1.2.0（2026-12-19）：IP 判校改用 TANet WHOIS 官方網段＋教育局 Open Data 分類。
- v1.1.0（2026-12-19）：移除所有 Jamf School 連結；新增 IP 自動判校。
- v1.0.1（2026-12-19）：修正回訪自動選校與巡檢打勾跨校洗掉兩處問題。
- v1.0.0（2026-12-19）：首版（三層選單版，已被 v2 取代）。

## 本機測試

```bash
python3 scripts/fetch_city.py --mock mock.json --prev prev-state.json --outdir site/data --privatedir private
cd site && python3 -m http.server 8000
```

mock 格式：`{"locations": [...], "devices": [...]}`（Jamf API 原始回傳格式）。本機測試時把私密網段表複製為 `scripts/ip-ranges.json` 即可（該檔已被 `.gitignore` 排除，不會誤傳 repo）；沒有它也能跑，只是判定只用裝置 IP 推導。
