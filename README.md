# HISP - 人事勞健保加退拆帳系統（hr-ins-split）

目前版本：**0.1.6**

學校人事單位用的勞健保級距「逐筆疊加拆帳」系統：匯入年度級距表與每月個人所得明細，系統依身分證號歸戶，對每位人員逐筆累加薪資來源、重新對照級距，把保費差額拆給每一個薪資來源，並產出 Excel 拆帳報表。

## 功能
- **登入**：使用校內帳號密碼（呼叫學校 portal 驗證 API）＋ 4 位數字驗證碼；只有在「帳號管理」中新增且啟用的帳號才能登入。失敗一律回同一訊息與狀態碼、固定最短回應時間、每 IP 速率限制，避免帳號列舉。登入狀態採 **JWT**（HS256，放在 httpOnly + SameSite=Strict cookie）；停用／刪除帳號時其 JWT 立即失效，角色變更即時生效。
- **帳號管理**（管理者）：新增／停用／刪除系統帳號、設定管理者或一般使用者。`BOOTSTRAP_ADMINS` 指定的帳號啟動時自動成為管理者。
- **年度級距維護**：匯入 7 欄級距表到任一民國年度（可直接上傳下年度，整年度覆蓋）；刪除整個年度；線上新增／修改／刪除單列；複製本年度到下年度；匯出 xlsx 修改後再上傳。
- **月度投保資料匯入**：匯入 9 欄直式明細，依**身分證號**歸戶（職員編號可能變動，身分證號不變）；或匯出上個月已存檔資料（同 9 欄格式）修改後匯入本月。
- **投保別**：`勞健` 計算勞保、勞退、健保全部 6 項；`公健` 只計算健保（健保費-自付、健保費-校付），勞保三項與勞退金-校付一律為 0，標示「公健（只計健保）」。兩者都採相同的逐筆疊加拆帳。
- **逐筆疊加拆帳**：Step 0 以每人**第一個薪資來源**（基準，保留實際名稱，例如「校內支付薪資」）算基準保費 → 每多一個薪資來源就累加、重算級距、與前一階段相減，差額歸屬該來源（未跨級距為 0）。
- **每月沿用與比對**：一鍵沿用上個月資料，或下載上個月基本資料（9 欄 xlsx）檢查、修改後上傳；清單自動標示與上月相比的「新進」「基準變動」「加項變動」，並列出上月有、本月無的人員；可新增／刪除人員，也可「刪除本月明細」整月清空後重新匯入（需輸入年月代碼確認；已確認月份需先重新開啟）。
- **統計報表**：工作台切到「統計報表」頁籤，即時顯示 ① 勞健人員依薪資來源的勞保（自付、校付不含職災、校付職災、校付合計）② 勞健人員依薪資來源的健保（自付、校付、合計）③ 公健人員依薪資來源的健保（自付、校付、合計），皆含總計；拆帳報表 xlsx 也有相同內容的「統計」工作表。
- **健保帳單對照**：工作台「健保帳單對照」頁籤匯入健保局「保費計算明細表」CSV（Big5，勞健、公健各一份），依**身分證號**逐人比對系統計算的健保費；眷屬依序號歸到前一位被保險人（只存金額，不存眷屬個資）。差額＝帳單 − 系統，**正數＝下月補扣、負數＝下月退還**，另列學校負擔差額，並可下載對照表 xlsx。匯入時會檢核明細加總與總表一致。
- **勞保帳單對照**：工作台「勞保帳單對照」頁籤匯入勞保局「投保單位被保險人名冊」（勞保局下載為 .xls，**請先在 Excel 另存為 .xlsx 再上傳**，只適用勞健）。匯入時檢核保費年月、身分證號不重複、金額為數字，並把帳單的**單位負擔拆成不含職災與職災**：職災＝級距表中「災保投保薪資」那一級的職災保費 × 計費天數 ÷ 30（當月月中加保者天數＝30 − 加保日 + 1，其餘 30 天），不含職災＝單位負擔 − 職災。依身分證號逐人比對個人負擔、不含職災、職災三項差額（帳單 − 系統，正數＝下月補扣），可下載對照表 xlsx；也可按「依帳單套用調整」把帳單金額寫成該人勞保三項的金額調整（保留其他項目的調整），之後拆帳與統計報表即依帳單金額累計分擔。勞退不在名冊內，仍由系統計算。不保存出生日期。
- **勞退帳單對照**：工作台「勞退帳單對照」頁籤匯入勞保局的「雇主提繳勞退金計算名冊檔」與「個人自願提繳勞退金計算名冊檔」（.txt，兩份從同一入口上傳，系統依檔案內容自動判斷種類；UTF-8 或 Big5 皆可）。依身分證號逐人比對**勞退金-校付**與**勞退金-自提**（帳單 − 系統，正數＝下月補扣），並列出帳單提繳工資與系統級距、帳單與系統自提率；月中開始提繳者帳單已按天數計算，匯入時逐列驗算金額。可下載對照表 xlsx。「依帳單套用」會把兩項寫成帳單金額的金額調整，並**把勞退自提率改成帳單比率**（不在自提帳單者改為 0%），下個月「沿用上個月」即帶入正確比率；系統有、帳單沒有的人可逐人套用為 0。
- **金額調整**：到職／離職未滿一個月等情況，可在人員編輯畫面把 7 項保費（勞保自付、勞保校付、職災、勞退校付、健保自付、健保校付、勞退金-自提）改成調整後金額，並填寫原因；可輸入計費天數按「天數 ÷ 30」試算勞保與勞退（健保依法按月計，不試算）。調整後差額依各薪資來源**累計比例分擔**，統計報表、拆帳報表、健保、勞保與勞退帳單對照都使用調整後金額；調整以身分證號保存，重新匯入明細不會遺失。
- **線上工作台**：審視每人拆帳階梯，修改投保別與薪資來源清單（新增／刪除／調整順序，**含 Step 0 基準**，例如 Step 0 與 Step 1 互換），即時重算。
- **確認歸檔與報表**：確認本月資料（供下月沿用），下載拆帳報表（逐筆拆帳明細、依**實際薪資來源名稱**分組的薪資來源彙總、人員彙總、統計）。

## 拆帳規則
- 級距對照：取「月投保金額 ≥ 累計薪資」的最小級距；超過最高級距取最高級距。
- 個人合計 = 勞保費-自付 + 健保費-自付 + 勞退金-自提；學校合計 = 勞保費(不含職災)-校付 + 勞保費(職災)-校付 + 勞退金-校付 + 健保費-校付。
- 勞退金-自提：金額 = 四捨五入(對照級距 × 自提率%)，階梯拆帳明細直接顯示金額（不顯示 %），自提率只允許 0~6（0~6 的整數；匯入其他值會被擋下）；與其他保費一樣逐步重算、差額歸屬該薪資來源，並計入個人合計。公健無勞退，自提為 0。
- 公健人員：級距照樣對照，但勞保個人、勞保學校、職災、勞退一律為 0，只拆健保兩項。
- 該年度沒有級距資料時無法產出報表（請先匯入級距表）。
- 演算法位於 `shared/splitCalc.js`，前端即時試算與後端報表共用同一份程式。

## 技術棧
- 後端：Node.js + Express、Sequelize（SQLite 預設，可切換 SQL Server 2022）、exceljs、multer（memoryStorage）、zod
- 前端：Vue 3 + Vite + vue-router
- 型別：純 JavaScript + JSDoc + `// @ts-check`，以 `npm run typecheck` 檢查
- 單一 Port **9090**：Express 同時提供 `/api/*` 與 `server/public`（Vue 編譯檔，SPA History Fallback）

## 目錄結構
```
pisp-app/
├─ package.json         根目錄腳本
├─ .env.example         環境變數範本（複製成 .env）
├─ ecosystem.config.cjs PM2 啟動設定（日誌輸出到 logs/）
├─ docs/CONTRACT.md     前後端契約（模型、API、Excel 格式、報表規格）
├─ shared/splitCalc.js  逐筆疊加拆帳演算法（前後端共用）
├─ shared/splitStats.js 依薪資來源統計（工作台統計報表與拆帳報表共用）
├─ scripts/bump-version.mjs  版本號遞增
├─ server/              Express 後端（public/ 為前端 build 輸出）
└─ client/              Vue 3 前端
```

## 安裝與執行
```powershell
npm run install:all
```
複製 `.env.example` 為 `.env`，**填入 `PORTAL_AUTH_URL`、`PORTAL_API_KEY`（向學校管理者索取）與 `BOOTSTRAP_ADMINS`（第一位管理者的校內帳號）**；未設定 portal 時登入會回「服務暫時無法使用」。校內驗證 API 有 IP 白名單，伺服器需在允許的校內網段。

正式運行（單一入口 http://localhost:9090）：
```powershell
npm run build
```
```powershell
npm start
```

以 **PM2** 常駐運行（設定檔 `ecosystem.config.cjs`，程序名稱 `hisp`，日誌在 `logs/`）：
```powershell
npm install -g pm2
```
```powershell
npm run build
```
```powershell
npm run pm2:start
```
- 更新程式或修改 `.env` 後：`npm run pm2:restart`；查看日誌：`npm run pm2:logs`；停止：`npm run pm2:stop`。
- 只跑 **1 個 instance（fork 模式）**：驗證碼、登入速率限制、JWT 登出黑名單存在記憶體，不可改成 cluster 多 instance。
- 所有設定仍讀根目錄 `.env`，PM2 設定檔不放機密。
- 開機自動啟動：Linux 用 `pm2 save` + `pm2 startup`；Windows 的 `pm2 startup` 不支援，可用 `pm2 save` 搭配 `pm2-installer` 或工作排程器在開機時執行 `pm2 resurrect`。

開發模式（前端 Vite 會把 `/api` 代理到 9090）：
```powershell
npm run dev:server
```
```powershell
npm run dev:client
```

型別檢查：
```powershell
npm run typecheck
```

## 環境變數
| 鍵 | 說明 | 預設 |
|---|---|---|
| `PORT` | 伺服器 Port | `9090` |
| `DB_DIALECT` | `sqlite` 或 `mssql` | `sqlite` |
| `SQLITE_STORAGE` | SQLite 檔案（相對 server/） | `data/hisp.sqlite` |
| `MSSQL_HOST` / `MSSQL_PORT` / `MSSQL_DATABASE` / `MSSQL_USER` / `MSSQL_PASSWORD` | SQL Server 連線 | |
| `MSSQL_ENCRYPT` / `MSSQL_TRUST_SERVER_CERTIFICATE` | SQL Server 加密選項 | `true` |
| `SESSION_TTL_HOURS` | 登入（JWT）有效時數 | `8` |
| `JWT_SECRET` | JWT 簽章金鑰（機密，至少 32 字元隨機值；未設定時每次啟動產生臨時金鑰，重啟後需重新登入） | 空 |
| `COOKIE_SECURE` | HTTPS 部署時設 `true` | `false` |
| `LOGIN_MIN_DELAY_MS` | 登入失敗最短回應時間（毫秒） | `1500` |
| `LOGIN_RATE_LIMIT` | 每 IP 每 15 分鐘登入嘗試上限 | `10` |
| `PORTAL_AUTH_URL` | 校內驗證 REST 端點 | 空 |
| `PORTAL_API_KEY` | 校內驗證 API 金鑰（`X-Auth-Key`，機密） | 空 |
| `PORTAL_TIMEOUT_MS` | 呼叫校內 API 逾時（毫秒） | `8000` |
| `BOOTSTRAP_ADMINS` | 啟動時確保為管理者的帳號（逗號分隔） | 空 |
| `CAPTCHA_TTL_SECONDS` | 驗證碼有效秒數 | `120` |
| `CAPTCHA_RATE_LIMIT` | 每 IP 每分鐘取驗證碼上限 | `30` |
| `TRUST_PROXY` | 反向代理層數（IIS/nginx 後方設 `1`，速率限制才會依真實 IP） | `0` |

## Excel 格式
**年度級距表（7 欄）**：`月投保金額`、`勞保費-自付`、`勞保費(不含職災)-校付`、`勞保費(職災)-校付`、`勞退金-校付`、`健保費-自付`、`健保費-校付`（表頭中的換行與空白會自動忽略；舊表頭「勞保費個人」「勞保費學校(不含職災)」「勞保費學校-職災」「勞退金-學校」「健保費-個人」「健保費-學校」仍可匯入）。

**個人所得明細（9 欄）**：`月份資料`、`職員編號`、`姓名`、`身分證號`、`生日`、`投保別`、`薪資來源`、`薪資`、`勞退自提率`
- 每人**第一列為基準（Step 0）**，保留其實際薪資來源名稱；其餘依 Excel 出現順序成為 Step 1、2、3…。匯出的明細依工作臺順序寫出，下載再上傳基準不變。舊資料的基準名稱一律為「本薪」。
- **身分證號是人員識別鍵**：必填，自動去空白並轉大寫；同月不可重複。職員編號可在工作台修改（同月不可與他人重複），與上月比對時以身分證號配對並標示「職員編號變動」。
- 表頭寫「身份證號」的舊檔也能匯入（視同「身分證號」）；系統畫面與匯出一律使用「身分證號」。
- 匯入月份以畫面選擇為準；檔案的 `月份資料` 不同時只提示警告。
- `勞退自提率` 填數字（0~6，代表 %，可寫 `6%`；舊表頭「勞退自提」也可匯入）；**留空＝0%**。同一人多列時，取有填寫的列中**最高值**。舊版 8 欄檔仍可匯入（全部以 0% 計）。

## API 摘要
詳見 [docs/CONTRACT.md](docs/CONTRACT.md)。

| Method | Path | 說明 |
|---|---|---|
| GET/POST | `/api/auth/captcha`、`/api/auth/login`、`/api/auth/logout`、GET `/api/auth/me` | 驗證碼／登入／登出／目前使用者 |
| GET/POST/PUT/DELETE | `/api/users`、`/api/users/:id` | 帳號管理（管理者） |
| GET/POST | `/api/brackets`、`/api/brackets/years`、`/api/brackets/import` | 級距查詢、新增單列、匯入 |
| PUT/DELETE | `/api/brackets/:id`、DELETE `/api/brackets?year=` | 修改／刪除單列、刪除整年度 |
| POST/GET | `/api/brackets/copy`、`/api/brackets/export` | 複製年度、匯出 xlsx |
| GET | `/api/payrolls`、`/api/payrolls/months`、`/api/payrolls/export` | 月度資料查詢與匯出 |
| POST | `/api/payrolls/import`、`/api/payrolls/confirm`、`/api/payrolls/reopen` | 匯入、確認、重新開啟 |
| PUT | `/api/payrolls/:id` | 修改投保別、基準薪資來源（名稱＋金額）、加項 |
| DELETE | `/api/payrolls?year=&month=` | 刪除整月明細以便重新匯入（已確認月份需先重新開啟） |
| GET／POST／DELETE | `/api/nhi-bills`、`/api/nhi-bills/import` | 健保帳單查詢、匯入（CSV）、刪除 |
| GET | `/api/nhi-bills/compare`、`/api/nhi-bills/compare/export` | 健保帳單逐人對照與差額、匯出 xlsx |
| GET／POST／DELETE | `/api/labor-bills`、`/api/labor-bills/import` | 勞保帳單（名冊 xlsx）查詢、匯入、刪除 |
| GET | `/api/labor-bills/compare`、`/api/labor-bills/compare/export` | 勞保帳單逐人對照（個人負擔、不含職災、職災差額）、匯出 xlsx |
| POST | `/api/labor-bills/apply-adjustments` | 依帳單金額寫入勞保三項金額調整（已確認月份 409） |
| GET／POST／DELETE | `/api/pension-bills`、`/api/pension-bills/import` | 勞退帳單（雇主提繳／個人自願提繳 txt）查詢、匯入、刪除 |
| GET | `/api/pension-bills/compare`、`/api/pension-bills/compare/export` | 勞退帳單逐人對照（勞退金-校付、勞退金-自提差額）、匯出 xlsx |
| POST | `/api/pension-bills/apply-adjustments` | 依帳單寫入勞退兩項金額調整並更新勞退自提率（已確認月份 409） |
| PUT | `/api/payrolls/:id/adjustments` | 設定／清除個人保費金額調整（需填原因） |
| GET | `/api/reports/split` | 下載拆帳報表 |

## 年度
全系統採民國年（`西元年 - 1911`，2026 年 = 115 年）。

## 版本號
```powershell
npm run version:bump
```
規則：`z` 每次 +1，超過 30 歸零並 `y` +1；`y` 超過 20 歸零並 `x` +1。
