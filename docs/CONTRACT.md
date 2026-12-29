# HISP 前後端契約（hr-ins-split）

系統顯示名稱：`HISP - 人事勞健保加退拆帳系統`。年度一律為**民國年**（`new Date().getFullYear() - 1911`）。
單一入口 Port **9090**：Express 提供 `/api/*` 並託管 `server/public`（Vue build 輸出，SPA History Fallback）。

## 目錄
```
pisp-app/
├─ package.json            根目錄腳本（dev / build / start / typecheck / version:bump）
├─ .env / .env.example     （放根目錄，server 以 dotenv 讀取 ../.env）
├─ shared/splitCalc.js     逐筆疊加拆帳純函式（ESM，前後端共用；勿複製邏輯）
├─ server/                 Express + Sequelize（ESM, "type":"module"）
│  ├─ src/index.js         入口
│  ├─ src/config/database.js  依 DB_DIALECT=sqlite|mssql 切換
│  ├─ src/models/          InsuranceBracket, MonthlyPayroll, MonthlyPayrollItem
│  ├─ src/routes/          auth, brackets, payrolls, reports
│  ├─ src/middleware/      auth（session 驗證）、rateLimit
│  ├─ src/services/        excel 解析/輸出
│  └─ public/              前端 build 輸出（勿手動編輯）
└─ client/                 Vue 3 + Vite + vue-router（JS + JSDoc，`// @ts-check`）
```

## 編碼規範
- 純 JavaScript + JSDoc 型別 + `// @ts-check`（不得改寫成 TypeScript）。外部輸入用 zod 驗證。
- Sequelize：禁止 Raw SQL、禁止 `DataTypes.ENUM`；狀態欄位 `STRING(20)`；字串欄位一律明確長度。
- 寫入操作需防重複送出（前端 loading 鎖；後端以交易＋唯一約束／狀態條件更新）。

## 資料模型
### InsuranceBracket
`roc_year INTEGER`, `salary_limit INTEGER`, `labor_emp`, `labor_school`, `labor_occupational`, `pension_school`, `health_emp`, `health_school`（皆 INTEGER）。唯一複合索引 `(roc_year, salary_limit)`。

### MonthlyPayroll（月度人員投保主檔）
`roc_year INTEGER`, `month INTEGER(1~12)`, `employee_no STRING(20)`, `name STRING(50)`, `id_number STRING(20)`, `birthday STRING(20)`（原樣保存，例：民國 `0750101`）, `insurance_type STRING(10)`（`勞健`/`公健`）, `base_salary INTEGER`（基準＝第一個薪資來源的金額）, `base_source_name STRING(50) NOT NULL DEFAULT '本薪'`（基準薪資來源名稱；舊資料由 migration 補「本薪」）, `pension_rate INTEGER NOT NULL DEFAULT 0`（勞退自提率 %，只允許 0~6）, `status STRING(20)`（`draft`/`confirmed`）, `source_order INTEGER`（Excel 中首次出現順序，用於排序）。
**人員識別鍵 = 身分證號 `id_number`**（職員編號可能被修改，身分證號不變）。
- `id_number` 必填、儲存前 trim + 轉大寫、長度 ≤ 20。
- 唯一索引 `uq_monthly_payrolls_year_month_idno (roc_year, month, id_number)`。
- `employee_no` 為一般欄位（可修改）；同月內仍不得與他人重複（應用層檢查，非 DB 約束）。
- **遷移**（啟動時，僅用 QueryInterface API）：`showIndex` 若有舊索引 `uq_monthly_payrolls_year_month_emp` → `removeIndex`；既有資料的 `id_number` 以 ORM 讀出後 trim+大寫寫回；檢查同月是否有重複或空白身分證號——有衝突則 console.warn 列出（只列年月與筆數，不印身分證）並**略過**建立新唯一索引，伺服器照常啟動；無衝突則 `addIndex` 新唯一索引（已存在則略過）。
- **既有資料庫遷移**：`sync()` 不會新增欄位，啟動時須以 `queryInterface.describeTable()` 檢查，缺 `pension_rate` 時以 `queryInterface.addColumn()` 補上（INTEGER, allowNull false, defaultValue 0）。只用 Sequelize QueryInterface API，不寫 Raw SQL。

### MonthlyPayrollItem（逐筆疊加項目）
`payroll_id`（FK → MonthlyPayroll, onDelete CASCADE）, `source_name STRING(50)`, `amount INTEGER`, `sort_order INTEGER`（1, 2, 3…）。

## Excel 格式
### 級距表（7 欄，表頭在第 1 列）
`月投保金額`、`勞保費-自付`、`勞保費(不含職災)-校付`、`勞保費(職災)-校付`、`勞退金-校付`、`健保費-自付`、`健保費-校付`（匯出使用此名稱；舊表頭 `勞保費個人`、`勞保費學校(不含職災)`、`勞保費學校-職災`、`勞退金-學校`、`健保費-個人`、`健保費-學校` 仍可匯入）
- 表頭比對前先移除所有空白與換行（實際檔案中 `勞保費學校\n(不含職災)` 含換行），全形括號視為半形。
- 數值可能是 number 或 string（含千分位逗號），一律轉整數；空列略過。

### 個人所得明細（9 欄，直式）
`月份資料`、`職員編號`、`姓名`、`身分證號`、`生日`、`投保別`、`薪資來源`、`薪資`、`勞退自提率`
- `勞退自提率`（舊表頭 `勞退自提` 也可）：自提率數字（只允許 `0`~`6` 的整數，代表 %；可能是 number 或字串，可帶 `%` 符號）。
  - **空白 = 未填**，預設 0%。
  - 同一人多列：取**有填寫的列中最高值**；全部未填則為 0（使用 `shared/splitCalc.js` 的 `mergePensionRates()`）。
  - 有填但不是 0~6 → 400（列出列號）。
  - 舊版 8 欄檔（沒有 `勞退自提率` 欄）仍可匯入，全部視為 0，並回傳 warning「檔案沒有勞退自提率欄，已全部以 0% 計」。
- `月份資料` 形如 `11509`（民國年 + 2 位月份），`薪資` 可能為字串。
- 依 **`身分證號`**（trim + 大寫）歸戶。身分證號空白 → 400 列出列號。同一身分證號多列的職員編號／姓名／投保別不一致 → 以第一列為準並加 warning。不同身分證號使用同一職員編號 → 400（資料錯誤，列出職員編號與列號）。
- 歸戶後：**每人第一列 = 基準（Step 0）**：`base_source_name` = 該列薪資來源、`base_salary` = 該列薪資；其餘依出現順序成為 items（sort_order 1..N）。不再特別尋找名稱為「本薪」的列。
- 匯入月份以使用者在畫面選擇的 year/month 為準；檔案中 `月份資料` 不一致時不拒絕，回傳 warnings（因為「匯出上月 → 修改 → 匯入本月」是正常流程）。
- 匯出（上月資料）使用相同 9 欄格式，`月份資料` 寫該筆資料自己的年月（例 `11509`），基準一列（薪資來源 = base_source_name）+ 每個 item 一列，順序與工作臺相同（下載再上傳不會改變基準）；`勞退自提率` 每一列都寫該人員的 pension_rate。

## 計算
- `勞健`：6 項保費全部計算。
- `公健`：只計健保（`health_emp`、`health_school`）；`labor_emp`、`labor_school`、`labor_occupational`、`pension_school` 一律為 0（`SplitResult.healthOnly = true`）。級距對照與逐筆疊加方式相同。
- **勞退金-自提** `pension_emp`（顯示名稱；拆帳明細表頭直接顯示金額，不加註 %） = `Math.round(對照級距 salary_limit × pension_rate / 100)`，每一步依新級距重算、差額歸屬該薪資來源；計入 `emp_total`（個人合計）。公健一律 0。
- 顯示拆帳欄位用 `SPLIT_FEE_KEYS`（6 項 + `pension_emp`）；`FEE_KEYS` 僅指級距表 6 項（級距維護頁用）。

使用 `shared/splitCalc.js` 的 `computeSplit(person, sortBrackets(brackets))`，前端即時重算、後端報表重算，兩邊必須呼叫同一份程式。

## 認證（校內 portal API + 系統帳號白名單 + 4 位數字驗證碼）
舊的硬帳密（`ADMIN_USERNAME` / `ADMIN_PASSWORD`）**停用並移除程式碼**。

### 校內驗證 API（廠商 portal，REST）
- `POST ${PORTAL_AUTH_URL}`，Headers：`Content-Type: application/json`、`X-Auth-Key: ${PORTAL_API_KEY}`；body `{ "Account": "...", "Password": "..." }`。
- 回應：`{ Ok: boolean, Result: string, Code: string, DisplayName: string, Vendor, Timestamp }`（用 zod 驗證）。成功 = HTTP 200 且 `Ok === true`；`Code === 'INVALID_CREDENTIALS'`（或 Ok false 且 HTTP 200）= 帳密錯誤。
- 其他狀況（逾時 `PORTAL_TIMEOUT_MS` 預設 8000、網路錯誤、HTTP 400/401 API_KEY_INVALID/403 IP_DENIED/429/500/503、回應格式不符）→ 視為**服務故障**，登入回 503「服務暫時無法使用」，console.error 只記錄 HTTP 狀態與 Code（**不得記錄密碼、不得記錄 API 金鑰**）。
- `PORTAL_AUTH_URL` 或 `PORTAL_API_KEY` 未設定 → 登入回 503。API 金鑰只在後端使用，絕不送到前端。

### 系統帳號（白名單）
Model `SystemUser`（table `system_users`）：`account STRING(50)`（儲存前 trim + 轉小寫，唯一索引）、`display_name STRING(100)`（登入成功時以 portal DisplayName 更新）、`role STRING(20)`（`admin` / `user`）、`is_active BOOLEAN`（預設 true）、`created_by STRING(50)`、`last_login_at DATE`（可 null）。
- 只有存在且 `is_active` 的帳號能登入。
- 啟動時依 `BOOTSTRAP_ADMINS`（逗號分隔，例 `admin01`）確保這些帳號存在且為 active admin（已存在則升級為 admin 並啟用）。
- 管理 API 僅 `admin` 可用（非 admin → 403「權限不足」）。不可停用／刪除／降級自己；不可讓系統沒有任何 active admin（409「至少需保留一位啟用中的管理者」）。帳號被停用、刪除時，該帳號既有的 JWT 立即失效；角色變更於下一個請求立即生效（見下方 JWT 說明）。

### 驗證碼
- `GET /api/auth/captcha` → `{ captchaId, image }`（`image` 為 `data:image/svg+xml;base64,...`），`Cache-Control: no-store`。
- 4 位數字（0000–9999，crypto 隨機）；答案只存在伺服器記憶體 Map（captchaId = 16 bytes 隨機 hex），有效 `CAPTCHA_TTL_SECONDS`（預設 120）秒，**一次性**：登入時無論對錯都立即作廢。Map 定期清理並設上限（例如 5000 筆，超過先刪最舊）。
- SVG：數字以 `<path>` 畫出（不得用 `<text>`、不得在任何屬性／註解出現答案），每個字元隨機位移與旋轉，加干擾線與雜點。
- 速率限制：取驗證碼每 IP 每分鐘 `CAPTCHA_RATE_LIMIT`（預設 30）次 → 429。

### 登入流程 `POST /api/auth/login`
body `{ account, password, captchaId, captchaCode }`（zod 驗證；格式錯誤視同帳密錯誤回 401，但 captchaId/captchaCode 缺漏視同驗證碼錯誤）。
1. 速率限制（每 IP 每 15 分鐘 `LOGIN_RATE_LIMIT`）→ 429「嘗試次數過多，請稍後再試」。
2. **先驗驗證碼**（取出即刪除）：錯誤／過期／不存在 → 400 `{ message: '驗證碼錯誤或已過期', code: 'CAPTCHA_INVALID' }`。
3. 呼叫 portal 驗證帳密（**無論帳號是否在白名單都呼叫**，讓成本一致）。服務故障 → 503。
4. portal 失敗 **或** 帳號不在白名單／已停用 → 一律 401 `{ message: '帳號或密碼錯誤，或無此系統使用權限', code: 'INVALID_CREDENTIALS' }`。
5. 所有失敗回應（400/401/503）統一延遲到 `LOGIN_MIN_DELAY_MS`（預設 1500）下限。
6. 成功：更新 display_name、last_login_at，建立 session → 200 `{ account, displayName, role }`。
- **登入狀態採 JWT**（`jose`，HS256，金鑰 `JWT_SECRET` ≥ 32 字元；未設定則啟動時產生臨時金鑰並警告，重啟後需重新登入）。
  - 以 httpOnly + SameSite=Strict cookie `hisp_sid` 傳遞（`COOKIE_SECURE=true` 加 Secure），前端 JS 不接觸 token。
  - Claims：`sub`=帳號、`uid`=system_users.id、`tv`=token_version、`name`=顯示名稱、`jti`、`iss`=`hisp`、`aud`=`hisp-web`、`iat`、`exp`（`SESSION_TTL_HOURS`）。不放角色、不放任何機密。
  - 每次請求：驗章（只允許 HS256）、iss/aud/exp → jti 不在撤銷清單 → 查 `system_users`：帳號存在、啟用、`id === uid`、`token_version === tv`。**角色一律以資料庫為準**（升降級立即生效）。
  - 撤銷：停用帳號 → `token_version + 1`（重新啟用也不會讓舊 token 復活）；刪除帳號 → 查無帳號即失效（同名重建會有新 id）；登出 → jti 加入記憶體撤銷清單至到期。
  - `system_users` 新增 `token_version INTEGER NOT NULL DEFAULT 0`（啟動時以 QueryInterface 補欄位）。
- 除 `/api/auth/login`、`/api/auth/captcha`、`/api/auth/me`、`/api/health` 外，所有 `/api/*` 需登入，否則 401 `{ message: '登入逾時，請重新登入' }`。

### 前端登入頁規則
- Enter 只由 `<form @submit.prevent>` 送出；不綁 `@keyup.enter`；送出函式 `if (loading) return`；「換一張」「顯示密碼」按鈕 `type="button"`。
- 驗證碼欄：`inputmode="numeric"`、`maxlength="4"`、`autocomplete="off"`、只允許數字。
- 每次送出後（成功或失敗）都換新驗證碼圖。
- 400 CAPTCHA_INVALID：保留帳號密碼、清空驗證碼、焦點移到驗證碼。401：保留帳號密碼、清空驗證碼、焦點移到密碼並全選（可直接重打覆蓋）。任何失敗都不清除密碼。429/503：顯示後端 message。網路錯誤：「服務暫時無法使用」。
- 登入、取驗證碼請求標記略過全域 401 處理。
- 錯誤回應一律 `{ message: string }`，不得外洩例外內容（伺服器端 console.error 記錄即可）。

## API（皆以 JSON，除檔案上傳/下載）
| Method | Path | 說明 |
|---|---|---|
| GET | `/api/health` | `{ ok: true, name, version }` |
| GET | `/api/auth/captcha` | `{ captchaId, image }` / 429 |
| POST | `/api/auth/login` | body `{ account, password, captchaId, captchaCode }` → 200 `{ account, displayName, role }` / 400 CAPTCHA_INVALID / 401 / 429 / 503 |
| POST | `/api/auth/logout` | 200 `{ ok: true }` |
| GET | `/api/auth/me` | 200 `{ account, displayName, role }` / 401 |
| GET | `/api/users` | （admin）`SystemUser[]`：`{ id, account, display_name, role, is_active, created_by, last_login_at, createdAt }`，依 account 排序 |
| POST | `/api/users` | （admin）body `{ account, role }`（account 1~50 字，英數 `._-`，存小寫）；已存在 409「帳號已存在」→ 201 新帳號 |
| PUT | `/api/users/:id` | （admin）body `{ role?, is_active? }`；自我保護與最後一位管理者規則見上 → 更新後帳號 |
| DELETE | `/api/users/:id` | （admin）刪除帳號（同上保護）→ `{ ok: true }` |
| GET | `/api/brackets/years` | `number[]`（遞減） |
| GET | `/api/brackets?year=115` | `Bracket[]`（含 id、roc_year，依 salary_limit 遞增） |
| POST | `/api/brackets/import` | multipart: `file`, `year` → 交易內整年度覆蓋 → `{ year, count }`（可匯入任意年度，例如下年度 116） |
| DELETE | `/api/brackets?year=115` | 刪除整個年度級距 → `{ year, deleted }` |
| POST | `/api/brackets` | 新增單列 body `{ roc_year, salary_limit, labor_emp, labor_school, labor_occupational, pension_school, health_emp, health_school }`（皆非負整數）；同年度同 salary_limit 已存在回 409 `{ message: '該年度已有相同月投保金額' }` → 回傳新列 |
| PUT | `/api/brackets/:id` | 修改單列（欄位同上，roc_year 不可改）；salary_limit 與同年度其他列重複回 409 → 回傳更新列 |
| DELETE | `/api/brackets/:id` | 刪除單列 → `{ ok: true }` |
| POST | `/api/brackets/copy` | body `{ fromYear, toYear }` 複製整年度（目標年度已有資料回 409，需先刪除）→ `{ year: toYear, count }` |
| GET | `/api/brackets/export?year=115` | 下載 7 欄 xlsx（與匯入格式相同），檔名 `勞健保級距表_115年.xlsx`；無資料 404 |
| GET | `/api/payrolls/months` | `{ roc_year, month, status, count }[]`（年月遞減） |
| GET | `/api/payrolls?year=115&month=9` | `{ year, month, status: 'none'|'draft'|'confirmed', payrolls: Payroll[] }` |
| POST | `/api/payrolls/import` | multipart: `file`, `year`, `month` → 若該月已 confirmed 回 409；否則交易內整月覆蓋 → `{ year, month, count, laborCount, publicCount, warnings: string[] }` |
| GET | `/api/payrolls/export?year=115&month=8` | 下載 9 欄 xlsx（含勞退自提率），檔名 `個人所得明細_115年08月.xlsx`（無資料回 404） |
| PUT | `/api/payrolls/:id` | body `{ employee_no, name, birthday, base_source_name, base_salary, insurance_type, pension_rate, items: [{ source_name, amount }] }`（base_source_name 必填 1~50 字；前端把「薪資來源清單」第一列拆成 base_source_name/base_salary，其餘為 items，故可任意調整含 Step 0 在內的順序）（employee_no 必填）（**身分證號不可改**，作為識別鍵；職員編號可改，與同月他人重複回 409「職員編號已被其他人員使用」）（items 順序即 sort_order）；該月 confirmed 回 409 → 回傳更新後 Payroll |
| POST | `/api/payrolls/copy` | body `{ fromYear, fromMonth, toYear, toMonth }`：把來源月份（不限狀態）所有人員與加項複製成目標月份 draft；目標月份已 confirmed 回 409；目標已有 draft 資料時需 body `overwrite: true` 否則 409 `{ message: '目標月份已有資料' }`；來源無資料 404 → `{ year, month, count }` |
| POST | `/api/payrolls` | 新增單一人員 body `{ year, month, employee_no, name, id_number, birthday, insurance_type, base_source_name, base_salary, pension_rate, items }`；該月 confirmed 回 409；同月身分證號重複回 409「本月已有此身分證號的人員」、職員編號與他人重複回 409「職員編號已被其他人員使用」 → 回傳 Payroll（source_order 取該月最大值 +1） |
| DELETE | `/api/payrolls/:id` | 刪除單一人員（含加項）；該月 confirmed 回 409 → `{ ok: true }` |
| DELETE | `/api/payrolls?year=115&month=9` | 刪除整月明細（含加項），以便重新匯入；該月無資料 404、confirmed 回 409（需先 reopen）→ `{ year, month, deleted }`（刪除人數） |
| POST | `/api/payrolls/confirm` | body `{ year, month }` → 條件更新 draft→confirmed（已 confirmed 也回 200，冪等）→ `{ status: 'confirmed' }` |
| POST | `/api/payrolls/reopen` | body `{ year, month }` → confirmed→draft → `{ status: 'draft' }` |
| GET | `/api/reports/split?year=115&month=9` | 下載拆帳報表 xlsx，檔名 `拆帳報表_115年09月.xlsx` |

`Payroll` 物件：
```json
{ "id": 1, "roc_year": 115, "month": 9, "employee_no": "A001", "name": "王小明",
  "id_number": "A123456789", "birthday": "0750101", "insurance_type": "勞健",
  "base_source_name": "本薪", "base_salary": 45000, "pension_rate": 6, "status": "draft",
  "items": [{ "id": 3, "source_name": "助理加給", "amount": 5000, "sort_order": 1 }] }
```
payrolls 依 `source_order` 排序；items 依 `sort_order`。
下載檔名使用 `Content-Disposition: attachment; filename*=UTF-8''<encodeURIComponent(name)>`。

## 拆帳報表（xlsx）
1. **逐筆拆帳明細**：每位人員每個 step 一列：職員編號、姓名、投保別、步驟（`Step 0 基準` / `Step N`）、薪資來源、本筆金額、累計薪資、投保級距、6 項保費差額、勞退金-自提、勞退自提率、個人合計、學校合計。公健者同樣逐筆列出，投保別顯示「公健（只計健保）」，勞保三項與勞退欄為 0、健保兩項照算。每人之後加粗小計列。
2. **薪資來源彙總**：依**實際薪資來源名稱**分組（Step 0 歸入其 base_source_name，與加項同名者合併）：薪資來源、人次、薪資合計、6 項差額合計、個人合計、學校合計；最後一列總計。
3. **人員彙總**：每人一列：職員編號、姓名、投保別、基準來源、基準薪資、總薪資、最終級距、6 項保費（最終）。
4. **統計**（計算在 `shared/splitStats.js` 的 `buildMonthStats`，前端工作台「統計報表」頁籤共用）：三個表格，各含粗體總計列。
   - 表 1「勞健：依薪資來源統計勞保」（只含投保別＝勞健）：薪資來源、人次、薪資合計、勞保費-自付、勞保費(不含職災)-校付、勞保費(職災)-校付、校付勞保合計。
   - 表 2「勞健：依薪資來源統計健保」（只含投保別＝勞健）：薪資來源、人次、薪資合計、健保費-自付、健保費-校付、健保合計。
   - 表 3「公健：依薪資來源統計健保」（只含投保別＝公健）：欄位同表 2。
   - 薪資來源依實際名稱分組（Step 0 歸入基準來源名稱），金額為各步驟拆帳差額，故各來源加總＝該投保別的保費總額。
表頭粗體＋底色、凍結首列、金額千分位格式。

## 健保帳單對照（健保局「保費計算明細表」CSV）

用途：匯入健保局實際帳單，用**身分證號**與當月系統計算的健保費逐人核對，算出**差額**供會計作帳：
差額 = 帳單金額 − 系統計算（已扣）金額；**正數＝下月需補扣，負數＝下月需退還**。

### 檔案格式
- Big5（CP950）CSV（亦接受 UTF-8／UTF-8 BOM）；欄位值前後有空白需 trim；空列忽略。
- 第 1 列為明細表頭（23 欄，以表頭名稱定位欄位，不依賴欄序）：
  `計費年月, 單位代號, 序號, 投保金額/平均保險費, 身分證號, 出生日期, 身分別, 異動別, 計費註記, 本月保費(自付), 本月保費(單位負擔), 本月保費(合計), 追溯異動, 起始年月, 計費年月(第 2 個，略過), 追溯更調保費(自付), 追溯更調保費(單位負擔), 追溯更調保費(合計), 自付保費合計, 被保險人長姓名註記, 被保險人姓名, 眷屬長姓名註記, 眷屬姓名`
  （注意「計費年月」出現兩次，取第 1 個。）
- 明細列：**被保險人在前，其眷屬緊接在後**。「被保險人姓名」非空 → 被保險人列；否則（「眷屬姓名」非空）→ 眷屬列，歸屬到前一位被保險人。第一筆明細必須是被保險人。
  - 眷屬列的身分證號是眷屬本人的，**不保存眷屬身分證號與姓名**，只把金額與人數併入被保險人。
  - 眷屬列單位負擔為 0。
  - 明細依序號排序後，眷屬列歸屬到序號在它之前最近的被保險人（「序號」空白、非數字或重複 → 400）。
- 明細結束於第 2 個以「計費年月,」開頭的表頭列（總表表頭），下一列為總表數值：
  `本月計費人數-被保險人人數合計`、`本月計費人數-眷屬人數合計`、`免計費眷口數合計`、`本月保費-被保險人自付保費合計`、`本月保費-投保單位負擔合計`、`本月保費-合計`、`追溯更調保費-自付保費合計`、`追溯更調保費-投保單位負擔合計`、`追溯更調保費-合計`、…、`總計本月實際應繳保費`（以名稱定位）。
- 匯入檢核（任一不符 → 400，列出原因，不寫入）：
  - 必要表頭齊全；明細「計費年月」（例 `115/10`）全部相同且等於畫面選擇的年月。
  - 被保險人身分證號（trim + 大寫）不可重複、不可空白。
  - 每位被保險人：`自付保費合計 = 本人本月自付 + 眷屬本月自付合計 + 本人與眷屬追溯自付合計`。
  - 明細加總 = 總表：被保險人數、本月自付合計、本月單位負擔合計、追溯自付合計、追溯單位負擔合計。
  - 單位代號全部相同。

### 資料模型
**NhiBill**（帳單批次，unique `(roc_year, month, insurance_type)`；同鍵重新匯入＝交易內整批覆蓋）
`roc_year INTEGER`, `month INTEGER`, `insurance_type STRING(10)`（`勞健`/`公健`，由使用者選擇）, `unit_code STRING(20)`, `file_name STRING(200)`, `insured_count INTEGER`, `dependent_count INTEGER`（總表眷屬人數合計）, `emp_total INTEGER`（本月自付合計）, `unit_total INTEGER`（本月單位負擔合計）, `retro_emp_total INTEGER`, `retro_unit_total INTEGER`, `payable_total INTEGER`（總計本月實際應繳）, `imported_by STRING(50)`, timestamps。

**NhiBillItem**（每位被保險人一列，unique `(bill_id, id_number)`）
`bill_id INTEGER`（FK → NhiBill，刪除連動）, `id_number STRING(20)`, `insured_name STRING(50)`（只存被保險人姓名，供「帳單有、系統無」辨識）, `salary_limit INTEGER`（投保金額）, `emp INTEGER`（本人本月自付）, `unit INTEGER`（本人本月單位負擔）, `dependent_count INTEGER`, `dependent_emp INTEGER`（眷屬本月自付合計）, `retro_emp INTEGER`（本人＋眷屬追溯自付）, `retro_unit INTEGER`（本人＋眷屬追溯單位負擔）, `self_total INTEGER`（自付保費合計）, `billing_note STRING(50)`（計費註記，例「身心輕度」）, `change_type STRING(20)`（異動別）。

### 對照規則（後端計算，`GET /api/nhi-bills/compare`）
- 只比對**已匯入帳單的投保別**；系統人員依 `insurance_type` 對應同投保別帳單。
- 系統金額：`computeSplit` 的 `total.health_emp`（系統自付）、`total.health_school`（系統校付）、最終級距。
- 每人：
  - `bill_emp_total = self_total`（本人＋眷屬＋追溯自付，即帳單上此人實際應負擔的自付額）
  - `bill_unit_total = unit + retro_unit`
  - `diff_emp = bill_emp_total − sys_emp`（**正＝下月補扣，負＝下月退還**）
  - `diff_unit = bill_unit_total − sys_school`（學校負擔差額）
- 狀態 `status`：
  - `match`：雙方都有，級距相同、`emp === sys_emp`、`unit === sys_school`（本人金額一致；眷屬與追溯另列，仍計入差額）
  - `diff`：雙方都有但上述任一不同
  - `bill_only`：帳單有、系統該月無此身分證號（系統金額視為 0，差額＝帳單全額）
  - `system_only`：系統該投保別有、帳單無（帳單金額視為 0，差額＝ −系統金額）
  - `type_mismatch`：帳單投保別與系統該人投保別不同（系統金額照算，另行標示）
- 排序：status 依 diff、bill_only、type_mismatch、system_only、match；同狀態依職員編號／身分證號。

### API
| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/nhi-bills?year=115&month=10` | 該月已匯入帳單摘要 `NhiBillSummary[]`（不含明細） |
| POST | `/api/nhi-bills/import` | multipart：`file`, `year`, `month`, `insurance_type` → 檢核後整批覆蓋 → `NhiBillSummary` |
| DELETE | `/api/nhi-bills?year=115&month=10&insurance_type=勞健` | 刪除該帳單（無資料 404）→ `{ ok: true }` |
| GET | `/api/nhi-bills/compare?year=115&month=10` | `{ year, month, bills: NhiBillSummary[], rows: NhiCompareRow[], totals: NhiCompareTotals[] }`（無任何帳單時 rows 為空） |
| GET | `/api/nhi-bills/compare/export?year=115&month=10` | 下載 xlsx `健保帳單對照_115年10月.xlsx`（工作表：差額明細、彙總）；無帳單回 404 |

- `NhiBillSummary`：`{ id, roc_year, month, insurance_type, unit_code, file_name, insured_count, dependent_count, emp_total, unit_total, retro_emp_total, retro_unit_total, payable_total, imported_by, updatedAt }`
- `NhiCompareRow`：`{ id_number, insurance_type（帳單投保別；system_only 時為系統投保別）, employee_no|null, name（系統姓名，無則帳單被保險人姓名）, status, sys_limit|null, sys_emp, sys_school, bill_limit|null, bill_emp（本人自付）, dependent_count, dependent_emp, retro_emp, bill_emp_total, bill_unit（本人單位負擔）, retro_unit, bill_unit_total, billing_note, change_type, diff_emp, diff_unit }`（缺的一方金額為 0）
- `NhiCompareTotals`（每個已匯入的投保別一筆）：`{ insurance_type, counts: { match, diff, bill_only, system_only, type_mismatch }, sys_emp, sys_school, bill_emp, dependent_emp, retro_emp, bill_emp_total, bill_unit_total, diff_emp, diff_unit, extra_charge（diff_emp>0 加總＝下月補扣）, refund（diff_emp<0 加總取絕對值＝下月退還） }`
- 匯入不受月份確認狀態限制（不會修改薪資資料）。上傳檔案大小沿用現有 upload 中介層限制。

## 金額調整（到職未滿一個月等，對照後微調）

用途：照級距算出的是整月金額；職員月中到職／離職時，實際保費較少。工作台可逐人把某些保費項目改成「調整後最終金額」。

### 計算（`shared/splitCalc.js`，前後端共用）
- `computeSplit(person, brackets)` 的 `person.adjustments?: { fee_key, amount }[]`：`fee_key` 為 `SPLIT_FEE_KEYS` 之一（勞保費-自付、勞保費(不含職災)-校付、勞保費(職災)-校付、勞退金-校付、健保費-自付、健保費-校付、勞退金-自提），`amount` 為調整後最終金額。
- **調整後差額一樣累計分擔**：被調整項目的每一步累計保費依「調整後 ÷ 原最終金額」等比例縮放（四捨五入），最後一步固定等於調整後金額，各薪資來源拆帳金額＝相鄰步驟相減；原最終金額為 0 時全數歸 Step 0。個人／學校合計依調整後重算。
- `SplitResult` 增加 `adjusted: boolean`、`original: Fees`（未調整前的最終保費）。
- 所有使用 `computeSplit` 的地方（工作台清單、拆帳試算、統計報表、拆帳報表 xlsx、健保帳單對照的系統金額）只要把 `adjustments` 帶入 person 即自動套用調整後金額。

### 資料模型 PayrollAdjustment
unique `(roc_year, month, id_number, fee_key)`：`roc_year INTEGER`, `month INTEGER`, `id_number STRING(20)`（以身分證號為鍵，**重新匯入明細時調整保留**）, `fee_key STRING(30)`, `amount INTEGER`（調整後最終金額，≥0）, `original INTEGER`（存檔當下系統計算值，僅供參考）, `reason STRING(200)`（必填）, `adjusted_by STRING(50)`, timestamps。
- 刪除單一人員、「刪除本月明細」時一併刪除該人／該月的調整；「沿用上個月」不複製調整。
- 已確認月份不可修改調整（409）。

### API
| 方法 | 路徑 | 說明 |
|---|---|---|
| PUT | `/api/payrolls/:id/adjustments` | body `{ reason, items: [{ fee_key, amount }] }`：以 items **整組取代**此人的調整（items 為空＝清除全部調整，此時 reason 可空）；fee_key 不可重複、須為可調整項目；amount 為 ≥0 整數；reason 1~200 字（items 非空時必填）；該月 confirmed 回 409；後端以未調整的 computeSplit 計算 `original` 後寫入 → 回傳更新後 Payroll |

- `Payroll`（GET /api/payrolls 等回傳）增加 `adjustments: { fee_key, amount, original, reason, adjusted_by, updatedAt }[]`（無調整為 `[]`）。
- 拆帳報表 xlsx「人員彙總」增加「調整說明」欄（例「勞保費-自付 1145→573；原因：115/10/16 到職」，無調整空白）；逐筆拆帳明細與統計自動使用調整後金額。

### 前端
- 人員編輯畫面「金額調整」區：7 個可調整項目，各列顯示「系統計算（未調整）」、「調整後」輸入框（空白＝不調整）、「差額」；「計費天數」輸入（1~30）＋「依天數試算」按鈕：把勞保三項、勞退校付、勞退金-自提的建議值填為 `round(系統計算 × 天數 ÷ 30)`（健保依法按月計，不自動試算）；「調整原因」必填；「儲存調整」「清除調整」按鈕（防重複送出、type="button"）。人員資料有未儲存變更時，需先儲存人員資料才能儲存調整。
- 清單：有調整的人顯示「已調整」標籤（tooltip 顯示原因），變動篩選新增「已調整」。
## 勞保帳單對照（勞保局「投保單位被保險人名冊」xlsx，只適用勞健）

用途：匯入勞保局實際帳單（被保險人名冊），以**身分證號**與當月系統計算的勞保三項逐人核對，算出差額供會計作帳；差額＝帳單 − 系統，**正數＝下月補扣，負數＝下月退還**。勞退不在名冊內，照舊由系統計算。

### 檔案格式
- 勞保局下載的是舊版 `.xls`，**使用者需先在 Excel 另存為 `.xlsx` 再上傳**（只收 .xlsx；上傳 .xls 回 400「請先在 Excel 另存為 .xlsx 再上傳」）。讀第 1 張工作表。
- 第 1 列：標題（合併儲存格）。
- 第 2 列：`保險證號：01234567X`（A 欄）、`保費年月：115年10月`（C 欄起合併）。以「保險證號：」「保費年月：」前綴在第 1~3 列的儲存格中搜尋（全形或半形冒號皆可），不依賴欄位。
- 第 3 列：單位名稱、經辦人（不保存）。
- 第 4~5 列：兩列表頭（大多直向合併；「保費」橫跨兩欄，第 5 列為「個人負擔」「單位負擔」）。欄名含換行（例「勞保投\n保薪資」），比對前移除空白與換行。以表頭名稱定位欄位：`序號, 姓名, 身分證號, 出生日期（不保存）, 勞保投保薪資, 災保投保薪資, 最近異動別, 最近異動日期, 特殊身分別, 個人負擔, 單位負擔, 墊償提繳薪資（不保存）`。個人負擔／單位負擔取第 5 列的欄名；其他欄取第 4 列（或第 5 列，兩者相同）。
- 第 6 列起每人一列，直到「身分證號」空白的列為止（之後的列忽略）。**沒有總計列**。
- 儲存格值：金額與投保薪資為數字（或可轉為整數的字串）；`最近異動日期` 為民國年 7 碼字串，例 `1150801`（也接受數字 1150801）；`特殊身分別` 為多個以全形空白分隔的詞，例「不適用就業保險　年滿６５歲　勞保一般　部分工時　無異動」。
- 匯入檢核（任一不符 → 400，列出前 20 個原因，不寫入）：
  - 必要表頭齊全；保費年月存在且等於畫面選擇的年月；保險證號存在。
  - 至少 1 筆資料；身分證號（trim + 大寫）不可重複、不可空白；姓名不可空白。
  - 勞保投保薪資、災保投保薪資、個人負擔、單位負擔為 ≥0 整數；異動日期若非空須為 7 碼民國日期。

### 單位負擔拆分（職災／不含職災）
帳單的「單位負擔」＝勞保(不含職災)單位負擔＋職災保費，需在匯入時拆開：
- `days`（計費天數）：`最近異動別` 為「加保」且異動日期的年月＝保費年月 → `days = 30 − 日 + 1`（日 ≥ 31 視為 1 天）；其他一律 30。
- `occupational`（職災）＝ `round(findBracket(級距表, 災保投保薪資).labor_occupational × days ÷ 30)`；級距表為空時為 0。
- `unit_ex_occ`（不含職災）＝ `單位負擔 − occupational`；若結果 < 0，則 `occupational = 單位負擔`、`unit_ex_occ = 0`，並在該列 `split_warning = true`。
- 拆分在匯入時計算並存入資料庫（之後修改級距表不影響已匯入帳單；重新匯入才重算）。

### 資料模型
**LaborBill**（unique `(roc_year, month)`；重新匯入同月＝交易內整批覆蓋）
`roc_year INTEGER`, `month INTEGER`, `unit_code STRING(20)`（保險證號）, `file_name STRING(200)`, `insured_count INTEGER`, `emp_total INTEGER`（個人負擔合計）, `unit_total INTEGER`（單位負擔合計）, `unit_ex_occ_total INTEGER`, `occupational_total INTEGER`, `imported_by STRING(50)`, timestamps。

**LaborBillItem**（unique `(bill_id, id_number)`）
`bill_id INTEGER`（FK → LaborBill，刪除時先刪明細）, `seq INTEGER`（序號）, `id_number STRING(20)`, `insured_name STRING(50)`, `labor_salary INTEGER`（勞保投保薪資）, `occ_salary INTEGER`（災保投保薪資）, `change_type STRING(20)`, `change_date STRING(7)`（民國 7 碼，可空）, `special_status STRING(100)`（特殊身分別，可空）, `days INTEGER`, `emp INTEGER`（個人負擔）, `unit INTEGER`（單位負擔）, `unit_ex_occ INTEGER`, `occupational INTEGER`, `split_warning BOOLEAN`。
**不保存出生日期、墊償提繳薪資。**

### 對照規則（`GET /api/labor-bills/compare`）
- 系統金額：當月系統人員以 `computeSplit`（**套用金額調整**）的 `total.labor_emp`、`total.labor_school`、`total.labor_occupational` 與最終級距 `salary_limit`。
- 每人：
  - `diff_emp = bill_emp − sys_emp`（個人負擔差額；正＝下月補扣，負＝下月退還）
  - `diff_school = bill_unit_ex_occ − sys_school`（勞保不含職災，校付差額）
  - `diff_occ = bill_occupational − sys_occ`（職災，校付差額）
- 狀態 `status`：
  - `match`：雙方都有，三項金額都相同（**投保薪資不同不影響狀態**，另以 `limit_mismatch: boolean` 標示）
  - `diff`：雙方都有，任一金額不同
  - `bill_only`：帳單有，系統該月無此身分證號（系統金額 0）
  - `system_only`：系統該月投保別＝勞健，帳單無（帳單金額 0）
  - `type_mismatch`：帳單有，系統該人投保別為公健（系統勞保金額為 0，照算差額）
- 排序：diff、bill_only、type_mismatch、system_only、match；同狀態依職員編號、身分證號。

### 依帳單套用調整
`POST /api/labor-bills/apply-adjustments`，body `{ year, month, id_numbers?: string[] }`：
- 對象：未指定 `id_numbers` 時為狀態 `diff` 的全部人員；指定時只處理清單中狀態為 `diff` 或 `match` 的人（其他狀態略過）。
- 對每個對象，以帳單金額寫入 PayrollAdjustment：`labor_emp = bill_emp`、`labor_school = bill_unit_ex_occ`、`labor_occupational = bill_occupational`；`original` 為未調整的系統計算值；`reason = "依 115/10 勞保帳單"`（年月依當月）；`adjusted_by` 為目前帳號。**只取代這三個 fee_key 的調整，保留此人其他項目的調整。**
- 交易內完成；該月已確認回 409；該月沒有勞保帳單回 404。
- 回傳 `{ applied: number, skipped: number }`。

### API
| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/labor-bills?year=115&month=10` | 該月帳單摘要 `LaborBillSummary`，沒有時為 `null` |
| POST | `/api/labor-bills/import` | multipart：`file`（.xlsx）, `year`, `month` → 檢核、拆分、整批覆蓋 → `LaborBillSummary` |
| DELETE | `/api/labor-bills?year=115&month=10` | 刪除該月帳單（無資料 404）→ `{ ok: true }` |
| GET | `/api/labor-bills/compare?year=115&month=10` | `{ year, month, bill: LaborBillSummary|null, rows: LaborCompareRow[], totals: LaborCompareTotals|null }`（無帳單時 rows 為空、totals 為 null） |
| GET | `/api/labor-bills/compare/export?year=115&month=10` | 下載 `勞保帳單對照_115年10月.xlsx`（工作表：差額明細、彙總）；無帳單 404 |
| POST | `/api/labor-bills/apply-adjustments` | 見上 |

- `LaborBillSummary`：`{ id, roc_year, month, unit_code, file_name, insured_count, emp_total, unit_total, unit_ex_occ_total, occupational_total, imported_by, updatedAt }`
- `LaborCompareRow`：`{ id_number, employee_no|null, name（系統姓名，無則帳單姓名）, status, sys_insurance_type|null, sys_limit|null, bill_labor_salary|null, bill_occ_salary|null, limit_mismatch, change_type, change_date, special_status, days, split_warning, sys_emp, sys_school, sys_occ, bill_emp, bill_unit, bill_unit_ex_occ, bill_occupational, diff_emp, diff_school, diff_occ, adjusted（系統是否已有勞保三項任一調整） }`（缺的一方金額為 0、字串為 ''、數值欄 null 照上述）
- `LaborCompareTotals`：`{ counts: { match, diff, bill_only, system_only, type_mismatch }, sys_emp, sys_school, sys_occ, bill_emp, bill_unit, bill_unit_ex_occ, bill_occupational, diff_emp, diff_school, diff_occ, extra_charge（diff_emp>0 加總）, refund（diff_emp<0 加總的絕對值） }`
- 匯出 xlsx「差額明細」欄：狀態、職員編號、姓名、身分證號、系統級距、帳單勞保投保薪資、帳單災保投保薪資、異動別、異動日期、計費天數、特殊身分別、系統/帳單/差額 × 個人負擔、不含職災、職災；「彙總」：各狀態人數與各項合計、下月補扣、下月退還。表頭粗體＋底色、凍結表頭、千分位。
- 匯入、刪除不受月份確認狀態限制（不修改薪資資料）；套用調整受限制。

### 前端（工作台新增頁籤「勞保帳單對照」，元件 `LaborBillPanel.vue`）
- 上方：提示「請先在 Excel 將勞保局名冊另存為 .xlsx」、上傳（選檔＋匯入，防重複送出）、已匯入摘要（保險證號、人數、個人負擔合計、單位負擔合計＝不含職災＋職災、匯入者與時間）、刪除帳單（ConfirmDialog）、匯出對照 xlsx。
- 彙總卡：各狀態人數、三項差額合計、下月補扣／退還。
- 明細表：狀態篩選、姓名／身分證號／職員編號搜尋；欄位同匯出；差額正數／負數用既有 diff 色彩 class；`limit_mismatch` 時級距欄標示；`split_warning` 顯示警示；`adjusted` 顯示「已調整」標籤；計費天數 < 30 標示。
- 「依帳單套用調整」：全部（所有 diff）按鈕，以及每列（diff／match）的「套用」按鈕；先以 ConfirmDialog 說明會覆蓋此人勞保三項的調整；送出中 disabled；完成後重新載入對照並提示套用人數。月份已確認時按鈕 disabled。

## 勞退帳單對照（勞保局「雇主提繳／個人自願提繳勞退金計算名冊檔」txt，只適用勞健）

用途：匯入勞退實際帳單，以**身分證號**逐人核對「勞退金-校付」（雇主提繳）與「勞退金-自提」（個人自願提繳）；差額＝帳單 − 系統，**正數＝下月補扣，負數＝下月退還**。

### 檔案格式
- 兩種檔案：`…雇主提繳勞退金計算名冊檔….txt`（類別 91）、`…個人自願提繳勞退金計算名冊檔….txt`（類別 92）。同一個上傳入口，**依第 4 欄自動判斷種類**（檔名不作判斷依據）。只收 `.txt`。
- 編碼：先以嚴格 UTF-8 解碼（去 BOM），失敗再以 CP950（iconv-lite）解碼。
- 每列一人，以半形逗號分隔（至少 14 欄，實際 17 欄，最後一欄常為空），**沒有表頭、沒有總計列**；空白列忽略。每欄 trim（含全形空白 U+3000）。
  | 欄 | 內容 |
  |---|---|
  | 1＋2 | 保險證號（例 `P01234567` + `X` → `P01234567X`） |
  | 3 | 提繳年月（民國 5 碼，例 `11510`） |
  | 4 | 類別：`91` 雇主提繳、`92` 個人自願提繳 |
  | 5 | 姓名（全形空白補齊，需 trim） |
  | 6 | 意義未確認（1／2），**不使用、不保存** |
  | 7 | 身分證號（trim + 大寫） |
  | 8 | 月提繳工資（整數） |
  | 9 | 提繳率（例 `6.0`、`3.0`；%） |
  | 10 | 提繳金額（整數，**帳單實際金額**） |
  | 11 | 費用年月（同第 3 欄） |
  | 13 | 異動日期（民國 7 碼，可空） |
  | 14 | 異動說明（`全月提繳`／`提繳`／`調整提繳工資`…） |
  | 16 | 調整提繳工資時的另一工資值（不保存） |
- 計費天數 `days`：異動說明＝`提繳` 且異動日期的年月＝提繳年月 → `30 − 日 + 1`（日 ≥ 31 視為 1）；其他一律 30。
- 金額驗算：`expected = round(round(工資 × 提繳率 ÷ 100) × days ÷ 30)`（days＝30 時即 `round(工資 × 提繳率 ÷ 100)`）。**不符不擋匯入**，該列 `rule_warning = true`，匯入回應附 `warnings`（最多 20 筆，只寫第幾列與金額，不含個資）。
- 匯入檢核（任一不符 → 400，列出前 20 個原因，不寫入）：
  - 至少 1 列；每列欄數 ≥ 14。
  - 第 4 欄全部相同且為 91 或 92。
  - 第 3 欄全部等於畫面選擇的年月（民國年 3 碼＋月 2 碼）；保險證號全部相同。
  - 身分證號不可空白、不可重複；姓名不可空白。
  - 工資、金額為 ≥0 整數；提繳率為 0~100 的數字（最多 1 位小數）；異動日期若非空須為 7 碼數字。

### 資料模型
**PensionBill**（unique `(roc_year, month, kind)`；同鍵重新匯入＝交易內整批覆蓋）
`roc_year INTEGER`, `month INTEGER`, `kind STRING(10)`（`employer`／`voluntary`）, `unit_code STRING(20)`, `file_name STRING(200)`, `person_count INTEGER`, `amount_total INTEGER`, `warning_count INTEGER`, `imported_by STRING(50)`, timestamps。

**PensionBillItem**（unique `(bill_id, id_number)`）
`bill_id INTEGER`（刪除時先刪明細）, `id_number STRING(20)`, `insured_name STRING(50)`, `wage INTEGER`, `rate_x10 INTEGER`（提繳率 × 10，例 6.0 → 60）, `amount INTEGER`, `change_date STRING(7)`（可空）, `change_text STRING(20)`（可空）, `days INTEGER`, `rule_warning BOOLEAN`。

### 對照規則（`GET /api/pension-bills/compare`）
- 系統：當月人員 `computeSplit`（**套用金額調整**）的 `total.pension_school`、`total.pension_emp`、最終級距、`pension_rate`。
- 只比對**已匯入的種類**：雇主帳單已匯入 → 比 `school`；自提帳單已匯入 → 比 `emp`。某人不在該種類帳單 → 該項帳單金額 0。
- 每人：`diff_school = bill_school − sys_school`、`diff_emp = bill_emp − sys_emp`（未匯入的種類兩者皆 0、欄位以 null 表示帳單值）。
- 狀態：
  - `bill_only`：在任一帳單，系統該月沒有此人。
  - `type_mismatch`：在任一帳單，系統該人為公健。
  - `system_only`：系統勞健，但不在任何已匯入帳單（若其已匯入種類的系統金額全為 0 → 視為 `match`，不列為 system_only）。
  - `match`：系統勞健、在帳單，所有已匯入種類的金額相同。
  - `diff`：其他。
- 排序：diff、bill_only、type_mismatch、system_only、match；同狀態依職員編號、身分證號。

### 依帳單套用（調整＋自提率）
`POST /api/pension-bills/apply-adjustments`，body `{ year, month, id_numbers?: string[] }`：
- 對象：未指定 `id_numbers` → 狀態 `diff` 的全部人員；指定時只處理清單中狀態為 `diff`、`match`、`system_only` 的人（system_only 只在明確指定時處理），其餘略過。
- 每位對象，**先更新自提率，再寫調整**，同一交易內完成：
  1. 若自提帳單已匯入：`pension_rate` 改為帳單提繳率（不在自提帳單 → 0）。帳單比率不是 0~6 的整數時不改比率，計入 `rate_skipped`。比率有變才更新，計入 `rate_updated`。
  2. 以**更新比率後、未調整**的 `computeSplit` 得到 `original`。
  3. 對每個已匯入種類的 fee_key（雇主 → `pension_school`、自提 → `pension_emp`）：目標金額＝帳單金額（不在該帳單 → 0）。若目標＝original → 刪除此人該 fee_key 的調整；否則寫入／取代調整 `{ amount: 目標, original, reason: "依 115/10 勞退帳單", adjusted_by }`。**不動其他 fee_key 的調整。**
- 該月已確認 → 409；該月沒有任何勞退帳單 → 404。
- 回傳 `{ applied, skipped, rate_updated, rate_skipped }`。

### API
| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/pension-bills?year=115&month=10` | 該月已匯入帳單 `PensionBillSummary[]`（0~2 筆） |
| POST | `/api/pension-bills/import` | multipart：`file`（.txt）, `year`, `month` → 自動判斷種類、整批覆蓋 → `{ bill: PensionBillSummary, warnings: string[] }` |
| DELETE | `/api/pension-bills?year=115&month=10&kind=employer` | 刪除該種類帳單（無資料 404）→ `{ ok: true }` |
| GET | `/api/pension-bills/compare?year=115&month=10` | `{ year, month, bills: PensionBillSummary[], rows: PensionCompareRow[], totals: PensionCompareTotals|null }` |
| GET | `/api/pension-bills/compare/export?year=115&month=10` | 下載 `勞退帳單對照_115年10月.xlsx`（工作表：差額明細、彙總）；無帳單 404 |
| POST | `/api/pension-bills/apply-adjustments` | 見上 |

- `PensionBillSummary`：`{ id, roc_year, month, kind, kind_label（雇主提繳／個人自願提繳）, unit_code, file_name, person_count, amount_total, warning_count, imported_by, updatedAt }`
- `PensionCompareRow`：`{ id_number, employee_no|null, name（系統姓名，無則帳單姓名）, status, sys_insurance_type|null, sys_limit|null, sys_rate|null, sys_school, sys_emp, bill_wage|null（雇主帳單工資，無則自提帳單工資）, bill_school|null, bill_rate|null（自提率，數字，例 6）, bill_emp|null, days|null, change_text, rule_warning, limit_mismatch（系統級距 ≠ bill_wage，雙方都有時）, rate_mismatch（自提帳單已匯入且 sys_rate ≠ 帳單自提率或 0）, diff_school, diff_emp, adjusted（系統是否已有 pension_school／pension_emp 調整） }`
- `PensionCompareTotals`：`{ counts: { match, diff, bill_only, system_only, type_mismatch }, sys_school, bill_school, diff_school, sys_emp, bill_emp, diff_emp, extra_charge（diff_emp>0 加總）, refund（diff_emp<0 加總絕對值） }`（校付差額為學校負擔，不計入補扣／退還）
- 匯出「差額明細」欄：狀態、職員編號、姓名、身分證號、系統級距、帳單提繳工資、計費天數、異動說明、系統/帳單/差額 勞退金-校付、系統自提率、帳單自提率、系統/帳單/差額 勞退金-自提；末列粗體合計。「彙總」：各帳單摘要、各狀態人數、各項合計、下月補扣／退還。
- 匯入、刪除不受月份確認狀態限制；套用受限制。

### 前端（工作台頁籤「勞退帳單對照」，元件 `PensionBillPanel.vue`）
- 上傳（只收 .txt，提示「雇主提繳與個人自願提繳名冊檔都從這裡上傳，系統自動判斷」），同種類已存在時先確認覆蓋；匯入後若有 warnings 以提示顯示。
- 已匯入帳單卡片（每種一張）：種類、保險證號、人數、金額合計、驗算不符筆數、匯入者與時間、刪除（ConfirmDialog）。匯出對照 xlsx。
- 彙總卡：各狀態人數、兩項差額、下月補扣／退還；「依帳單套用（全部金額不同）」按鈕。
- 明細表：狀態篩選、搜尋；欄位同匯出；limit_mismatch、rate_mismatch、rule_warning、days<30、adjusted 標示；diff／match／system_only 列有「套用」按鈕。
- 套用前 ConfirmDialog 說明：「會把勞退金-校付／勞退金-自提寫成帳單金額的調整，並把勞退自提率改成帳單比率（不在自提帳單者改為 0%）；其他項目的調整保留」。完成後提示 applied／rate_updated，重新載入對照並 emit `applied` 讓人員清單重新整理。月份已確認時按鈕 disabled。
