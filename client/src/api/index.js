// @ts-check
/**
 * 後端 API 呼叫（端點定義見 docs/CONTRACT.md）。
 */
import { requestJson, downloadFile } from './http.js';
import {
  UserSchema,
  CaptchaSchema,
  SystemUserSchema,
  SystemUserListSchema,
  BracketListSchema,
  YearListSchema,
  BracketImportResultSchema,
  MonthDataSchema,
  PayrollImportResultSchema,
  PayrollSchema,
  StatusResultSchema,
  BracketSchema,
  BracketYearDeleteResultSchema,
  PayrollMonthDeleteResultSchema,
  OkResultSchema,
  CopyResultSchema,
  NhiBillSummarySchema,
  NhiBillSummaryListSchema,
  NhiCompareResultSchema,
  LaborBillSummarySchema,
  LaborBillSummaryOrNullSchema,
  LaborCompareResultSchema,
  LaborApplyResultSchema,
  PensionBillSummaryListSchema,
  PensionImportResultSchema,
  PensionCompareResultSchema,
  PensionApplyResultSchema,
} from './schemas.js';
import { pad2 } from '../utils/format.js';

const OkSchema = OkResultSchema;
/** @typedef {import('./schemas.js').BracketYearDeleteResult} BracketYearDeleteResult */
/** @typedef {import('./schemas.js').CopyResult} CopyResult */
/** @typedef {import('./schemas.js').PayrollMonthDeleteResult} PayrollMonthDeleteResult */

/** @typedef {import('./schemas.js').User} User */
/** @typedef {import('./schemas.js').Role} Role */
/** @typedef {import('./schemas.js').Captcha} Captcha */
/** @typedef {import('./schemas.js').SystemUser} SystemUser */
/** @typedef {import('./schemas.js').BracketRow} BracketRow */
/** @typedef {import('./schemas.js').MonthData} MonthData */
/** @typedef {import('./schemas.js').Payroll} Payroll */
/** @typedef {import('./schemas.js').PayrollImportResult} PayrollImportResult */
/** @typedef {import('./schemas.js').BracketImportResult} BracketImportResult */
/** @typedef {import('./schemas.js').StatusResult} StatusResult */
/** @typedef {import('./schemas.js').InsuranceType} InsuranceType */
/** @typedef {import('./schemas.js').NhiBillSummary} NhiBillSummary */
/** @typedef {import('./schemas.js').NhiCompareResult} NhiCompareResult */
/** @typedef {import('./schemas.js').LaborBillSummary} LaborBillSummary */
/** @typedef {import('./schemas.js').LaborCompareResult} LaborCompareResult */
/** @typedef {import('./schemas.js').LaborApplyResult} LaborApplyResult */
/** @typedef {import('./schemas.js').PensionBillKind} PensionBillKind */
/** @typedef {import('./schemas.js').PensionBillSummary} PensionBillSummary */
/** @typedef {import('./schemas.js').PensionImportResult} PensionImportResult */
/** @typedef {import('./schemas.js').PensionCompareResult} PensionCompareResult */
/** @typedef {import('./schemas.js').PensionApplyResult} PensionApplyResult */

/**
 * PUT /api/payrolls/:id 的 body。
 * 身分證號為人員識別鍵、不可修改，故不放入；職員編號可修改（同月與他人重複回 409）。
 * @typedef {Object} PayrollUpdateBody
 * @property {string} employee_no 職員編號（必填，≤ 20）
 * @property {string} name
 * @property {string} birthday
 * @property {string} base_source_name 基準（Step 0）薪資來源名稱（1~50 字）
 * @property {number} base_salary 基準薪資（第一個薪資來源金額，整數 ≥ 0）
 * @property {InsuranceType} insurance_type
 * @property {number} pension_rate 勞退自提率（%，0~6）
 * @property {{ source_name: string, amount: number }[]} items 順序即 sort_order
 */

/**
 * POST /api/payrolls 的人員資料（年月另傳）：PUT 欄位 + 身分證號（識別鍵，trim + 大寫）。
 * @typedef {PayrollUpdateBody & { id_number: string }} PayrollCreateBody
 */

/**
 * PUT /api/payrolls/:id/adjustments 的 body：以 items 整組取代此人的調整（空陣列 = 清除）。
 * @typedef {Object} PayrollAdjustmentsBody
 * @property {string} reason 調整原因（items 非空時必填，1~200 字）
 * @property {{ fee_key: string, amount: number }[]} items amount = 調整後最終金額（≥ 0 整數）
 */

/* ---------- 認證 ---------- */

/**
 * 登入 body（校內帳號密碼 + 驗證碼）。
 * @typedef {Object} LoginBody
 * @property {string} account
 * @property {string} password
 * @property {string} captchaId
 * @property {string} captchaCode 4 位數字
 */

/**
 * 取得新驗證碼（不觸發全域登入逾時處理）。
 * @returns {Promise<Captcha>}
 */
export function fetchCaptcha() {
  return requestJson('/api/auth/captcha', CaptchaSchema, { skipAuthRedirect: true });
}

/**
 * 登入（401 不觸發全域登入逾時處理）。
 * @param {LoginBody} body
 * @returns {Promise<User>}
 */
export function login(body) {
  return requestJson('/api/auth/login', UserSchema, {
    method: 'POST',
    json: body,
    skipAuthRedirect: true,
  });
}

/** @returns {Promise<void>} */
export async function logout() {
  await requestJson('/api/auth/logout', OkSchema, { method: 'POST', skipAuthRedirect: true });
}

/**
 * 取得目前登入者（401 由路由守衛處理，不觸發全域處理）。
 * @returns {Promise<User>}
 */
export function fetchMe() {
  return requestJson('/api/auth/me', UserSchema, { skipAuthRedirect: true });
}

/* ---------- 系統帳號（admin） ---------- */

/** @returns {Promise<SystemUser[]>} */
export function fetchUsers() {
  return requestJson('/api/users', SystemUserListSchema);
}

/**
 * 新增系統帳號（已存在回 409）。
 * @param {string} account
 * @param {Role} role
 * @returns {Promise<SystemUser>}
 */
export function createUser(account, role) {
  return requestJson('/api/users', SystemUserSchema, { method: 'POST', json: { account, role } });
}

/**
 * 修改角色或啟用狀態。
 * @param {number} id
 * @param {{ role?: Role, is_active?: boolean }} body
 * @returns {Promise<SystemUser>}
 */
export function updateUser(id, body) {
  return requestJson(`/api/users/${id}`, SystemUserSchema, { method: 'PUT', json: body });
}

/**
 * 刪除系統帳號。
 * @param {number} id
 * @returns {Promise<void>}
 */
export async function deleteUser(id) {
  await requestJson(`/api/users/${id}`, OkResultSchema, { method: 'DELETE' });
}

/* ---------- 級距 ---------- */

/** @returns {Promise<number[]>} */
export function fetchBracketYears() {
  return requestJson('/api/brackets/years', YearListSchema);
}

/**
 * @param {number} year 民國年
 * @returns {Promise<BracketRow[]>}
 */
export function fetchBrackets(year) {
  return requestJson(`/api/brackets?year=${encodeURIComponent(String(year))}`, BracketListSchema);
}

/**
 * @param {number} year
 * @param {File} file
 * @returns {Promise<BracketImportResult>}
 */
export function importBrackets(year, file) {
  const fd = new FormData();
  fd.append('year', String(year));
  fd.append('file', file);
  return requestJson('/api/brackets/import', BracketImportResultSchema, { method: 'POST', formData: fd });
}

/**
 * 單列級距的可編輯欄位（皆非負整數）
 * @typedef {Object} BracketFields
 * @property {number} salary_limit
 * @property {number} labor_emp
 * @property {number} labor_school
 * @property {number} labor_occupational
 * @property {number} pension_school
 * @property {number} health_emp
 * @property {number} health_school
 */

/**
 * 刪除整個年度級距。
 * @param {number} year
 * @returns {Promise<BracketYearDeleteResult>}
 */
export function deleteBracketYear(year) {
  return requestJson(`/api/brackets?year=${encodeURIComponent(String(year))}`, BracketYearDeleteResultSchema, {
    method: 'DELETE',
  });
}

/**
 * 新增單列級距。
 * @param {number} year
 * @param {BracketFields} fields
 * @returns {Promise<BracketRow>}
 */
export function createBracket(year, fields) {
  return requestJson('/api/brackets', BracketSchema, { method: 'POST', json: { roc_year: year, ...fields } });
}

/**
 * 修改單列級距（roc_year 不可改）。
 * @param {number} id
 * @param {BracketFields} fields
 * @returns {Promise<BracketRow>}
 */
export function updateBracket(id, fields) {
  return requestJson(`/api/brackets/${id}`, BracketSchema, { method: 'PUT', json: fields });
}

/**
 * 刪除單列級距。
 * @param {number} id
 * @returns {Promise<void>}
 */
export async function deleteBracket(id) {
  await requestJson(`/api/brackets/${id}`, OkResultSchema, { method: 'DELETE' });
}

/**
 * 複製整年度級距。
 * @param {number} fromYear
 * @param {number} toYear
 * @returns {Promise<BracketImportResult>}
 */
export function copyBrackets(fromYear, toYear) {
  return requestJson('/api/brackets/copy', BracketImportResultSchema, { method: 'POST', json: { fromYear, toYear } });
}

/**
 * 下載年度級距表 xlsx。
 * @param {number} year
 * @returns {Promise<string>} 檔名
 */
export function downloadBracketExport(year) {
  return downloadFile(`/api/brackets/export?year=${encodeURIComponent(String(year))}`, `勞健保級距表_${year}年.xlsx`);
}

/* ---------- 月度薪資 ---------- */

/**
 * @param {number} year
 * @param {number} month
 * @returns {Promise<MonthData>}
 */
export function fetchPayrolls(year, month) {
  return requestJson(`/api/payrolls?year=${year}&month=${month}`, MonthDataSchema);
}

/**
 * @param {number} year
 * @param {number} month
 * @param {File} file
 * @returns {Promise<PayrollImportResult>}
 */
export function importPayrolls(year, month, file) {
  const fd = new FormData();
  fd.append('year', String(year));
  fd.append('month', String(month));
  fd.append('file', file);
  return requestJson('/api/payrolls/import', PayrollImportResultSchema, { method: 'POST', formData: fd });
}

/**
 * @param {number} id
 * @param {PayrollUpdateBody} body
 * @returns {Promise<Payroll>}
 */
export function updatePayroll(id, body) {
  return requestJson(`/api/payrolls/${id}`, PayrollSchema, { method: 'PUT', json: body });
}

/**
 * 儲存（整組取代）人員的金額調整；已確認月份回 409。
 * @param {number} id
 * @param {PayrollAdjustmentsBody} body
 * @returns {Promise<Payroll>}
 */
export function updatePayrollAdjustments(id, body) {
  return requestJson(`/api/payrolls/${id}/adjustments`, PayrollSchema, { method: 'PUT', json: body });
}

/**
 * 新增單一人員（同月身分證號或職員編號重複回 409）。
 * @param {number} year
 * @param {number} month
 * @param {PayrollCreateBody} body
 * @returns {Promise<Payroll>}
 */
export function createPayroll(year, month, body) {
  return requestJson('/api/payrolls', PayrollSchema, {
    method: 'POST',
    json: { year, month, ...body },
  });
}

/**
 * 刪除單一人員（含加項）。
 * @param {number} id
 * @returns {Promise<void>}
 */
export async function deletePayroll(id) {
  await requestJson(`/api/payrolls/${id}`, OkResultSchema, { method: 'DELETE' });
}

/**
 * 複製來源月份所有人員與加項為目標月份 draft。
 * @param {{ year: number, month: number }} from
 * @param {{ year: number, month: number }} to
 * @param {boolean} overwrite 目標已有 draft 資料時是否覆蓋
 * @returns {Promise<CopyResult>}
 */
export function copyPayrolls(from, to, overwrite) {
  return requestJson('/api/payrolls/copy', CopyResultSchema, {
    method: 'POST',
    json: { fromYear: from.year, fromMonth: from.month, toYear: to.year, toMonth: to.month, overwrite },
  });
}

/**
 * @param {number} year
 * @param {number} month
 * @returns {Promise<StatusResult>}
 */
export function confirmMonth(year, month) {
  return requestJson('/api/payrolls/confirm', StatusResultSchema, { method: 'POST', json: { year, month } });
}

/**
 * @param {number} year
 * @param {number} month
 * @returns {Promise<StatusResult>}
 */
export function reopenMonth(year, month) {
  return requestJson('/api/payrolls/reopen', StatusResultSchema, { method: 'POST', json: { year, month } });
}

/**
 * 刪除整月明細（已確認月份回 409，需先重新開啟）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<PayrollMonthDeleteResult>}
 */
export function deletePayrollMonth(year, month) {
  return requestJson(
    `/api/payrolls?year=${encodeURIComponent(String(year))}&month=${encodeURIComponent(String(month))}`,
    PayrollMonthDeleteResultSchema,
    { method: 'DELETE' },
  );
}

/**
 * 下載指定月份的 9 欄明細（含勞退自提率）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<string>} 檔名
 */
export function downloadPayrollExport(year, month) {
  return downloadFile(`/api/payrolls/export?year=${year}&month=${month}`, `個人所得明細_${year}年${pad2(month)}月.xlsx`);
}

/**
 * 下載拆帳報表。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<string>} 檔名
 */
export function downloadSplitReport(year, month) {
  return downloadFile(`/api/reports/split?year=${year}&month=${month}`, `拆帳報表_${year}年${pad2(month)}月.xlsx`);
}

/* ---------- 健保帳單對照 ---------- */

/**
 * 年月 query 字串。
 * @param {number} year
 * @param {number} month
 * @returns {string}
 */
function periodQuery(year, month) {
  return `year=${encodeURIComponent(String(year))}&month=${encodeURIComponent(String(month))}`;
}

/**
 * 該月已匯入的健保帳單摘要。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<NhiBillSummary[]>}
 */
export function fetchNhiBills(year, month) {
  return requestJson(`/api/nhi-bills?${periodQuery(year, month)}`, NhiBillSummaryListSchema);
}

/**
 * 匯入健保局「保費計算明細表」CSV（同年月同投保別整批覆蓋；檢核失敗回 400）。
 * @param {number} year
 * @param {number} month
 * @param {InsuranceType} insuranceType
 * @param {File} file
 * @returns {Promise<NhiBillSummary>}
 */
export function importNhiBill(year, month, insuranceType, file) {
  const fd = new FormData();
  fd.append('year', String(year));
  fd.append('month', String(month));
  fd.append('insurance_type', insuranceType);
  fd.append('file', file);
  return requestJson('/api/nhi-bills/import', NhiBillSummarySchema, { method: 'POST', formData: fd });
}

/**
 * 刪除該月某投保別的帳單（無資料回 404）。
 * @param {number} year
 * @param {number} month
 * @param {InsuranceType} insuranceType
 * @returns {Promise<void>}
 */
export async function deleteNhiBill(year, month, insuranceType) {
  await requestJson(
    `/api/nhi-bills?${periodQuery(year, month)}&insurance_type=${encodeURIComponent(insuranceType)}`,
    OkResultSchema,
    { method: 'DELETE' },
  );
}

/**
 * 帳單與系統計算逐人對照。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<NhiCompareResult>}
 */
export function fetchNhiCompare(year, month) {
  return requestJson(`/api/nhi-bills/compare?${periodQuery(year, month)}`, NhiCompareResultSchema);
}

/**
 * 下載健保帳單對照表 xlsx（無帳單回 404）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<string>} 檔名
 */
export function downloadNhiCompareExport(year, month) {
  return downloadFile(
    `/api/nhi-bills/compare/export?${periodQuery(year, month)}`,
    `健保帳單對照_${year}年${pad2(month)}月.xlsx`,
  );
}

/* ---------- 勞保帳單對照 ---------- */

/**
 * 該月已匯入的勞保帳單摘要（沒有時為 null）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<LaborBillSummary | null>}
 */
export function fetchLaborBill(year, month) {
  return requestJson(`/api/labor-bills?${periodQuery(year, month)}`, LaborBillSummaryOrNullSchema);
}

/**
 * 匯入勞保局「投保單位被保險人名冊」.xlsx（同年月整批覆蓋；檢核失敗回 400）。
 * @param {number} year
 * @param {number} month
 * @param {File} file
 * @returns {Promise<LaborBillSummary>}
 */
export function importLaborBill(year, month, file) {
  const fd = new FormData();
  fd.append('year', String(year));
  fd.append('month', String(month));
  fd.append('file', file);
  return requestJson('/api/labor-bills/import', LaborBillSummarySchema, { method: 'POST', formData: fd });
}

/**
 * 刪除該月勞保帳單（無資料回 404）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<void>}
 */
export async function deleteLaborBill(year, month) {
  await requestJson(`/api/labor-bills?${periodQuery(year, month)}`, OkResultSchema, { method: 'DELETE' });
}

/**
 * 勞保帳單與系統計算逐人對照。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<LaborCompareResult>}
 */
export function fetchLaborCompare(year, month) {
  return requestJson(`/api/labor-bills/compare?${periodQuery(year, month)}`, LaborCompareResultSchema);
}

/**
 * 下載勞保帳單對照表 xlsx（無帳單回 404）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<string>} 檔名
 */
export function downloadLaborCompareExport(year, month) {
  return downloadFile(
    `/api/labor-bills/compare/export?${periodQuery(year, month)}`,
    `勞保帳單對照_${year}年${pad2(month)}月.xlsx`,
  );
}

/**
 * 依帳單金額寫入勞保三項的金額調整。
 * 未指定 idNumbers 時套用全部「金額不同」者；指定時只處理其中 diff／match 的人。
 * 該月已確認回 409；沒有勞保帳單回 404。
 * @param {number} year
 * @param {number} month
 * @param {string[]} [idNumbers]
 * @returns {Promise<LaborApplyResult>}
 */
export function applyLaborAdjustments(year, month, idNumbers) {
  /** @type {{ year: number, month: number, id_numbers?: string[] }} */
  const body = { year, month };
  if (idNumbers !== undefined) body.id_numbers = idNumbers;
  return requestJson('/api/labor-bills/apply-adjustments', LaborApplyResultSchema, { method: 'POST', json: body });
}

/* ---------- 勞退帳單對照 ---------- */

/**
 * 該月已匯入的勞退帳單摘要（0~2 筆：雇主提繳／個人自願提繳）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<PensionBillSummary[]>}
 */
export function fetchPensionBills(year, month) {
  return requestJson(`/api/pension-bills?${periodQuery(year, month)}`, PensionBillSummaryListSchema);
}

/**
 * 匯入勞保局勞退金計算名冊檔 .txt（依內容自動判斷種類；同年月同種類整批覆蓋；檢核失敗回 400）。
 * @param {number} year
 * @param {number} month
 * @param {File} file
 * @returns {Promise<PensionImportResult>}
 */
export function importPensionBill(year, month, file) {
  const fd = new FormData();
  fd.append('year', String(year));
  fd.append('month', String(month));
  fd.append('file', file);
  return requestJson('/api/pension-bills/import', PensionImportResultSchema, { method: 'POST', formData: fd });
}

/**
 * 刪除該月指定種類的勞退帳單（無資料回 404）。
 * @param {number} year
 * @param {number} month
 * @param {PensionBillKind} kind
 * @returns {Promise<void>}
 */
export async function deletePensionBill(year, month, kind) {
  await requestJson(
    `/api/pension-bills?${periodQuery(year, month)}&kind=${encodeURIComponent(kind)}`,
    OkResultSchema,
    { method: 'DELETE' },
  );
}

/**
 * 勞退帳單與系統計算逐人對照。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<PensionCompareResult>}
 */
export function fetchPensionCompare(year, month) {
  return requestJson(`/api/pension-bills/compare?${periodQuery(year, month)}`, PensionCompareResultSchema);
}

/**
 * 下載勞退帳單對照表 xlsx（無帳單回 404）。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<string>} 檔名
 */
export function downloadPensionCompareExport(year, month) {
  return downloadFile(
    `/api/pension-bills/compare/export?${periodQuery(year, month)}`,
    `勞退帳單對照_${year}年${pad2(month)}月.xlsx`,
  );
}

/**
 * 依帳單寫入勞退金-校付／勞退金-自提的金額調整，並把勞退自提率改為帳單比率。
 * 未指定 idNumbers 時套用全部「金額不同」者；指定時只處理其中 diff／match／system_only 的人。
 * 該月已確認回 409；沒有任何勞退帳單回 404。
 * @param {number} year
 * @param {number} month
 * @param {string[]} [idNumbers]
 * @returns {Promise<PensionApplyResult>}
 */
export function applyPensionAdjustments(year, month, idNumbers) {
  /** @type {{ year: number, month: number, id_numbers?: string[] }} */
  const body = { year, month };
  if (idNumbers !== undefined) body.id_numbers = idNumbers;
  return requestJson('/api/pension-bills/apply-adjustments', PensionApplyResultSchema, { method: 'POST', json: body });
}
