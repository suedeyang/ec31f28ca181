# 高雄市 iPad 電量監控站（全市版）

每小時自動從 Jamf School 讀取高雄市各校 iPad 電量，依**上網 IP 自動顯示所屬學校**（無選校功能，網段對照表不公開），找出半夜沒充飽、連續低電量、很久沒回報的平板，協助保管平板的老師巡檢充電線。設定方式見 `README-設定步驟.md`；網段表只存 GitHub Secret 與 GAS 判定服務，不進 repo。

由龍華國小版（[longhua-battery-monitor](https://github.com/suedeyang/longhua-battery-monitor)）改版而來，判斷規則相同：

- **危險**：電量低於 20%
- **偏低**：電量 20–49%
- **半夜沒充飽**：00:00–07:30 回報時電量不到 80%，且之後未回升
- **連續低電量**：兩次回報（間隔 2 小時以上）都低於 50% 且未回升
- **沒回報**：超過 120 小時（5 天）沒有回報；3–5 天為淡色提醒

## 功能

- **依上網 IP 自動顯示所屬學校**：在校內網路開啟時，網頁向判定服務（GAS）查詢所屬學校，只載入該校平板；沒有選校功能，不在學校網段內不顯示任何學校資料
- **網段對照表不公開**：只存 GitHub Secret 與 GAS 判定服務，不進 repo 與網頁；各校資料檔名為不可猜測代號
- 本校檢視：今日巡檢任務（可打勾、複製清單）、群組總覽卡片、沒回報清單、裝置詳情（14 天每日最低電量圖）、列印巡檢單；判定到學校後另顯示全市彙總數字（學校數、裝置總數、要檢查台數、平均電量），不含學校清單；校外 IP 只看到判定提示
- **巡檢分組不取 Jamf 群組第一個**：Jamf 回傳的群組順序第一個常是「KH All Managed iPad」等全市通用群組。程式依序判定：裝置代號的充電車型態（111-A01 → A車）→ 最具體的 Jamf 群組（排除全市／全校通用群組，充電車字樣優先、成員最少者）→ 裝置代號前段（301-05 → 301）→ 未分組。各校分組方式不同（充電車、班級、年級）都能對應；裝置詳情仍列出完整 Jamf 群組清單，搜尋可用任一 Jamf 群組名或資產編號
- 資料最小化：只顯示裝置代號、電量、回報時間、機型與系統版本；不顯示序號、網路位址、使用者；不像代號的裝置名稱自動遮罩
- **不放任何 Jamf School 連結**：使用者是保管平板的老師，未必有 Jamf 帳號，頁面自給自足

## 架構

- `scripts/fetch_city.py`：向 Jamf School 唯讀 API 抓 `/locations` 與 `/devices`，彙總後輸出 `site/data/meta.json`（門檻與判定服務網址，不含統計）與各校 `site/data/schools/{代號}.json`（本校明細與全市彙總）；跨輪判斷狀態存 `site/data/state.json`；網段對照表輸出到 `private/`（不發布，由 workflow 同步到 GAS）
- `.github/workflows/monitor.yml`：每小時執行抓取並發布 GitHub Pages（可選配 `gas/` 的 Apps Script 鬧鐘準時觸發）
- `site/`：靜態網頁（PWA，可加到主畫面）

## 設定

見 [README-設定步驟.md](README-設定步驟.md)。金鑰與網段表只放 GitHub Secrets（共 6 個，見設定步驟），不要寫進程式碼或上傳 repo。

## 授權

MIT。原始專案：[cagoooo/ipad-battery-monitor](https://github.com/cagoooo/ipad-battery-monitor)（阿凱老師，桃園市龍潭區石門國民小學）。
