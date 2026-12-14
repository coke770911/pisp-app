// @ts-check
/**
 * 勞退帳單對照：以身分證號比對勞退金計算名冊（雇主提繳／個人自願提繳）與當月系統計算的
 * 勞退金-校付、勞退金-自提（套用金額調整），並輸出 xlsx。
 * 差額 = 帳單金額 − 系統計算金額；正數＝下月需補扣，負數＝下月需退還。
 * 只比對已匯入的種類：雇主帳單 → pension_school；自提帳單 → pension_emp。
 */
import ExcelJS from 'exceljs';
import { PensionBill, PensionBillItem } from '../models/index.js';
import { PENSION_BILL_KINDS } from '../models/PensionBill.js';
import { loadBrackets } from '../routes/brackets.js';
import { HttpError } from '../utils/http.js';
import { loadMonthPayrolls } from './payrollService.js';
import { styleHeader, workbookToBytes } from './excel.js';
import { computeSplit, sortBrackets } from '../../../shared/splitCalc.js';

const MONEY_FMT = '#,##0';

/** @typedef {import('../models/PensionBill.js').PensionBillKind} PensionBillKind */

/** 勞退兩項 fee_key（套用調整、判斷「已調整」用） */
export const PENSION_FEE_KEYS = Object.freeze(/** @type {const} */ (['pension_school', 'pension_emp']));

/** @typedef {(typeof PENSION_FEE_KEYS)[number]} PensionFeeKey */

/** 帳單種類 → 對應的 fee_key */
/** @type {Readonly<Record<PensionBillKind, PensionFeeKey>>} */
export const PENSION_KIND_FEE_KEY = Object.freeze({ employer: 'pension_school', voluntary: 'pension_emp' });

/** @type {Readonly<Record<PensionBillKind, string>>} */
export const PENSION_KIND_LABELS = Object.freeze({ employer: '雇主提繳', voluntary: '個人自願提繳' });

/** @typedef {'match' | 'diff' | 'bill_only' | 'system_only' | 'type_mismatch'} PensionCompareStatus */

/** 排序順序：diff、bill_only、type_mismatch、system_only、match */
export const PENSION_STATUS_ORDER = Object.freeze(
  /** @type {const} */ (['diff', 'bill_only', 'type_mismatch', 'system_only', 'match']),
);

/** @type {Readonly<Record<PensionCompareStatus, string>>} */
export const PENSION_STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/**
 * @typedef {Object} PensionBillSummary
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {PensionBillKind} kind
 * @property {string} kind_label        雇主提繳／個人自願提繳
 * @property {string} unit_code
 * @property {string} file_name
 * @property {number} person_count
 * @property {number} amount_total
 * @property {number} warning_count
 * @property {string} imported_by
 * @property {Date | null} updatedAt
 */

/**
 * @typedef {Object} PensionCompareRow
 * @property {string} id_number
 * @property {string | null} employee_no
 * @property {string} name                    系統姓名，無則帳單姓名
 * @property {PensionCompareStatus} status
 * @property {string | null} sys_insurance_type
 * @property {number | null} sys_limit
 * @property {number | null} sys_rate         系統勞退自提率（%）
 * @property {number} sys_school
 * @property {number} sys_emp
 * @property {number | null} bill_wage        雇主帳單工資，無則自提帳單工資
 * @property {number | null} bill_school      雇主帳單未匯入時 null；已匯入但不在帳單為 0
 * @property {number | null} bill_rate        自提帳單未匯入時 null；已匯入但不在帳單為 0
 * @property {number | null} bill_emp         自提帳單未匯入時 null；已匯入但不在帳單為 0
 * @property {number | null} days
 * @property {string} change_text
 * @property {boolean} rule_warning
 * @property {boolean} limit_mismatch         雙方都有時系統級距 ≠ bill_wage
 * @property {boolean} rate_mismatch          自提帳單已匯入且 sys_rate ≠ 帳單自提率（不在帳單視為 0）
 * @property {number} diff_school
 * @property {number} diff_emp
 * @property {boolean} adjusted               系統是否已有 pension_school／pension_emp 調整
 */

/**
 * @typedef {Object} PensionStatusCounts
 * @property {number} match
 * @property {number} diff
 * @property {number} bill_only
 * @property {number} system_only
 * @property {number} type_mismatch
 */

/**
 * @typedef {Object} PensionCompareTotals
 * @property {PensionStatusCounts} counts
 * @property {number} sys_school
 * @property {number} bill_school
 * @property {number} diff_school
 * @property {number} sys_emp
 * @property {number} bill_emp
 * @property {number} diff_emp
 * @property {number} extra_charge  diff_emp > 0 加總（下月補扣）
 * @property {number} refund        diff_emp < 0 加總取絕對值（下月退還）
 */

/**
 * @typedef {Object} PensionCompareResult
 * @property {number} year
 * @property {number} month
 * @property {PensionBillSummary[]} bills
 * @property {PensionCompareRow[]} rows
 * @property {PensionCompareTotals | null} totals
 */

/**
 * 對照時保留的系統人員資料（apply-adjustments 需要原始 PayrollDto 以更新比率後重算）。
 * @typedef {Object} PensionSystemPerson
 * @property {import('./payrollService.js').PayrollDto} payroll
 * @property {number} sys_limit
 * @property {number} sys_school
 * @property {number} sys_emp
 * @property {boolean} adjusted
 */

/**
 * @param {import('../models/PensionBill.js').PensionBillInstance} row
 * @returns {PensionBillSummary}
 */
export function toPensionBillSummary(row) {
  const b = row.get({ plain: true });
  return {
    id: b.id,
    roc_year: b.roc_year,
    month: b.month,
    kind: b.kind,
    kind_label: PENSION_KIND_LABELS[b.kind] ?? b.kind,
    unit_code: b.unit_code,
    file_name: b.file_name,
    person_count: b.person_count,
    amount_total: b.amount_total,
    warning_count: b.warning_count,
    imported_by: b.imported_by,
    updatedAt: b.updatedAt ?? null,
  };
}

/**
 * 取得某月已匯入的勞退帳單摘要（0~2 筆，雇主提繳在前）。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<PensionBillSummary[]>}
 */
export async function loadMonthPensionBills(year, month, transaction) {
  const rows = await PensionBill.findAll({ where: { roc_year: year, month }, order: [['id', 'ASC']], transaction });
  return rows
    .map(toPensionBillSummary)
    .sort((a, b) => PENSION_BILL_KINDS.indexOf(a.kind) - PENSION_BILL_KINDS.indexOf(b.kind));
}

/**
 * 載入帳單明細，回傳 身分證號 → 明細。
 * @param {number} billId
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<Map<string, import('../models/PensionBillItem.js').PensionBillItemAttributes>>}
 */
async function loadPensionBillItems(billId, transaction) {
  const rows = await PensionBillItem.findAll({ where: { bill_id: billId }, order: [['id', 'ASC']], transaction });
  /** @type {Map<string, import('../models/PensionBillItem.js').PensionBillItemAttributes>} */
  const map = new Map();
  for (const r of rows) {
    const it = r.get({ plain: true });
    map.set(it.id_number, it);
  }
  return map;
}

/** @returns {PensionStatusCounts} */
function zeroCounts() {
  return { match: 0, diff: 0, bill_only: 0, system_only: 0, type_mismatch: 0 };
}

/**
 * @param {ReadonlyArray<PensionCompareRow>} rows
 * @returns {PensionCompareTotals}
 */
function sumRows(rows) {
  /** @type {PensionCompareTotals} */
  const t = {
    counts: zeroCounts(),
    sys_school: 0,
    bill_school: 0,
    diff_school: 0,
    sys_emp: 0,
    bill_emp: 0,
    diff_emp: 0,
    extra_charge: 0,
    refund: 0,
  };
  for (const r of rows) {
    t.counts[r.status] += 1;
    t.sys_school += r.sys_school;
    t.bill_school += r.bill_school ?? 0;
    t.diff_school += r.diff_school;
    t.sys_emp += r.sys_emp;
    t.bill_emp += r.bill_emp ?? 0;
    t.diff_emp += r.diff_emp;
    if (r.diff_emp > 0) t.extra_charge += r.diff_emp;
    if (r.diff_emp < 0) t.refund += -r.diff_emp;
  }
  return t;
}

const collator = new Intl.Collator('zh-Hant', { numeric: true });

/**
 * @param {PensionCompareRow} a
 * @param {PensionCompareRow} b
 * @returns {number}
 */
function compareRows(a, b) {
  const s = PENSION_STATUS_ORDER.indexOf(a.status) - PENSION_STATUS_ORDER.indexOf(b.status);
  if (s !== 0) return s;
  // 有職員編號者在前（依職員編號），其餘依身分證號
  if (a.employee_no !== null && b.employee_no === null) return -1;
  if (a.employee_no === null && b.employee_no !== null) return 1;
  if (a.employee_no !== null && b.employee_no !== null) {
    const e = collator.compare(a.employee_no, b.employee_no);
    if (e !== 0) return e;
  }
  return collator.compare(a.id_number, b.id_number);
}

/**
 * @typedef {Object} PensionComparisonDetail
 * @property {PensionCompareResult} result
 * @property {Map<string, PensionSystemPerson>} people  身分證號 → 系統人員
 * @property {ReadonlyArray<import('../../../shared/splitCalc.js').Bracket>} sortedBrackets
 * @property {{ employer: boolean, voluntary: boolean }} imported  各種類是否已匯入
 */

/**
 * 產生某月的勞退帳單對照結果（含系統人員明細，供套用使用）。
 * 無帳單時 rows 為空、totals 為 null；有帳單但該年度無級距資料 → 400。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<PensionComparisonDetail>}
 */
export async function buildPensionComparisonDetail(year, month, transaction) {
  const bills = await loadMonthPensionBills(year, month, transaction);
  /** @type {Map<string, PensionSystemPerson>} */
  const people = new Map();
  const empBill = bills.find((b) => b.kind === 'employer') ?? null;
  const volBill = bills.find((b) => b.kind === 'voluntary') ?? null;
  const imported = { employer: empBill !== null, voluntary: volBill !== null };
  if (bills.length === 0) {
    return { result: { year, month, bills, rows: [], totals: null }, people, sortedBrackets: [], imported };
  }

  const brackets = await loadBrackets(year, transaction);
  if (brackets.length === 0) throw new HttpError(400, `${year} 年度尚無投保級距資料，請先匯入級距表`);
  const sorted = sortBrackets(brackets);

  for (const p of await loadMonthPayrolls(year, month, transaction)) {
    const split = computeSplit(p, sorted);
    const last = split.steps[split.steps.length - 1];
    people.set(p.id_number, {
      payroll: p,
      sys_limit: last ? last.salary_limit : 0,
      sys_school: split.total.pension_school,
      sys_emp: split.total.pension_emp,
      adjusted: p.adjustments.some((a) => /** @type {ReadonlyArray<string>} */ (PENSION_FEE_KEYS).includes(a.fee_key)),
    });
  }

  /** @typedef {Map<string, import('../models/PensionBillItem.js').PensionBillItemAttributes>} ItemMap */
  /** @type {ItemMap} */
  const empItems = empBill ? await loadPensionBillItems(empBill.id, transaction) : new Map();
  /** @type {ItemMap} */
  const volItems = volBill ? await loadPensionBillItems(volBill.id, transaction) : new Map();

  /** @type {Set<string>} 出現在任一帳單的身分證號（雇主帳單順序在前） */
  const billIds = new Set([...empItems.keys(), ...volItems.keys()]);

  /** @type {PensionCompareRow[]} */
  const rows = [];

  for (const idNumber of billIds) {
    const sys = people.get(idNumber) ?? null;
    const emp = empItems.get(idNumber) ?? null;
    const vol = volItems.get(idNumber) ?? null;
    const sysSchool = sys ? sys.sys_school : 0;
    const sysEmp = sys ? sys.sys_emp : 0;
    const billSchool = imported.employer ? (emp ? emp.amount : 0) : null;
    const billEmp = imported.voluntary ? (vol ? vol.amount : 0) : null;
    const billRateX10 = imported.voluntary ? (vol ? vol.rate_x10 : 0) : null;
    const diffSchool = billSchool === null ? 0 : billSchool - sysSchool;
    const diffEmp = billEmp === null ? 0 : billEmp - sysEmp;
    const billWage = emp ? emp.wage : vol ? vol.wage : null;
    const first = emp ?? vol;

    /** @type {PensionCompareStatus} */
    let status;
    if (!sys) status = 'bill_only';
    else if (sys.payroll.insurance_type !== '勞健') status = 'type_mismatch';
    else if (diffSchool === 0 && diffEmp === 0) status = 'match';
    else status = 'diff';

    rows.push({
      id_number: idNumber,
      employee_no: sys ? sys.payroll.employee_no : null,
      name: sys && sys.payroll.name !== '' ? sys.payroll.name : first ? first.insured_name : '',
      status,
      sys_insurance_type: sys ? sys.payroll.insurance_type : null,
      sys_limit: sys ? sys.sys_limit : null,
      sys_rate: sys ? sys.payroll.pension_rate : null,
      sys_school: sysSchool,
      sys_emp: sysEmp,
      bill_wage: billWage,
      bill_school: billSchool,
      bill_rate: billRateX10 === null ? null : billRateX10 / 10,
      bill_emp: billEmp,
      days: first ? first.days : null,
      change_text: first ? first.change_text : '',
      rule_warning: (emp !== null && emp.rule_warning) || (vol !== null && vol.rule_warning),
      limit_mismatch: sys !== null && billWage !== null && sys.sys_limit !== billWage,
      rate_mismatch: sys !== null && billRateX10 !== null && sys.payroll.pension_rate * 10 !== billRateX10,
      diff_school: diffSchool,
      diff_emp: diffEmp,
      adjusted: sys ? sys.adjusted : false,
    });
  }

  // 系統勞健、不在任何已匯入帳單：已匯入種類的系統金額全為 0 → match，否則 system_only
  for (const sys of people.values()) {
    if (billIds.has(sys.payroll.id_number) || sys.payroll.insurance_type !== '勞健') continue;
    const billSchool = imported.employer ? 0 : null;
    const billEmp = imported.voluntary ? 0 : null;
    const diffSchool = billSchool === null ? 0 : -sys.sys_school;
    const diffEmp = billEmp === null ? 0 : -sys.sys_emp;
    rows.push({
      id_number: sys.payroll.id_number,
      employee_no: sys.payroll.employee_no,
      name: sys.payroll.name,
      status: diffSchool === 0 && diffEmp === 0 ? 'match' : 'system_only',
      sys_insurance_type: sys.payroll.insurance_type,
      sys_limit: sys.sys_limit,
      sys_rate: sys.payroll.pension_rate,
      sys_school: sys.sys_school,
      sys_emp: sys.sys_emp,
      bill_wage: null,
      bill_school: billSchool,
      bill_rate: imported.voluntary ? 0 : null,
      bill_emp: billEmp,
      days: null,
      change_text: '',
      rule_warning: false,
      limit_mismatch: false,
      rate_mismatch: imported.voluntary && sys.payroll.pension_rate !== 0,
      diff_school: diffSchool,
      diff_emp: diffEmp,
      adjusted: sys.adjusted,
    });
  }

  rows.sort(compareRows);
  return { result: { year, month, bills, rows, totals: sumRows(rows) }, people, sortedBrackets: sorted, imported };
}

/**
 * 產生某月的勞退帳單對照結果。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<PensionCompareResult>}
 */
export async function buildPensionComparison(year, month) {
  return (await buildPensionComparisonDetail(year, month)).result;
}

// ───────────────────────── xlsx 匯出 ─────────────────────────

/** 差額明細欄位 */
const DETAIL_COLUMNS = Object.freeze([
  { header: '狀態', key: 'status', width: 14 },
  { header: '職員編號', key: 'employee_no', width: 12 },
  { header: '姓名', key: 'name', width: 12 },
  { header: '身分證號', key: 'id_number', width: 14 },
  { header: '系統級距', key: 'sys_limit', width: 11, money: true },
  { header: '帳單提繳工資', key: 'bill_wage', width: 12, money: true },
  { header: '計費天數', key: 'days', width: 9, money: true },
  { header: '異動說明', key: 'change_text', width: 14 },
  { header: '系統勞退金-校付', key: 'sys_school', width: 14, money: true },
  { header: '帳單勞退金-校付', key: 'bill_school', width: 14, money: true },
  { header: '勞退金-校付差額', key: 'diff_school', width: 14, money: true },
  { header: '系統自提率(%)', key: 'sys_rate', width: 12 },
  { header: '帳單自提率(%)', key: 'bill_rate', width: 12 },
  { header: '系統勞退金-自提', key: 'sys_emp', width: 14, money: true },
  { header: '帳單勞退金-自提', key: 'bill_emp', width: 14, money: true },
  { header: '勞退金-自提差額(正=下月補扣)', key: 'diff_emp', width: 18, money: true },
]);

/**
 * @param {ExcelJS.Row} row
 */
function boldRow(row) {
  row.font = { bold: true };
  row.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
  });
}

/**
 * 勞退帳單對照 xlsx：差額明細、彙總。
 * @param {PensionCompareResult} result
 * @returns {Promise<Uint8Array>}
 */
export async function buildPensionCompareWorkbook(result) {
  const wb = new ExcelJS.Workbook();
  const totals = result.totals;

  // ── 工作表 1：差額明細（最後加合計列） ──
  const ws1 = wb.addWorksheet('差額明細');
  ws1.columns = DETAIL_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  for (const c of DETAIL_COLUMNS) if ('money' in c && c.money) ws1.getColumn(c.key).numFmt = MONEY_FMT;
  ws1.getColumn('employee_no').numFmt = '@';
  ws1.getColumn('id_number').numFmt = '@';
  styleHeader(ws1);

  for (const r of result.rows) {
    ws1.addRow({
      status: PENSION_STATUS_LABELS[r.status],
      employee_no: r.employee_no ?? '',
      name: r.name,
      id_number: r.id_number,
      sys_limit: r.sys_limit ?? '',
      bill_wage: r.bill_wage ?? '',
      days: r.days ?? '',
      change_text: r.change_text,
      sys_school: r.sys_school,
      bill_school: r.bill_school ?? '',
      diff_school: r.diff_school,
      sys_rate: r.sys_rate ?? '',
      bill_rate: r.bill_rate ?? '',
      sys_emp: r.sys_emp,
      bill_emp: r.bill_emp ?? '',
      diff_emp: r.diff_emp,
    });
  }
  if (totals) {
    const totalRow = ws1.addRow({
      status: '合計',
      name: `${result.rows.length} 人`,
      sys_school: totals.sys_school,
      bill_school: totals.bill_school,
      diff_school: totals.diff_school,
      sys_emp: totals.sys_emp,
      bill_emp: totals.bill_emp,
      diff_emp: totals.diff_emp,
    });
    boldRow(totalRow);
  }

  // ── 工作表 2：彙總 ──
  const ws2 = wb.addWorksheet('彙總');
  ws2.columns = [
    { header: '項目', key: 'label', width: 34 },
    { header: '數值', key: 'value', width: 16 },
  ];
  ws2.getColumn('value').numFmt = MONEY_FMT;
  styleHeader(ws2);

  /**
   * @param {string} label
   * @param {number | string} value
   * @param {boolean} [bold]
   */
  const addLine = (label, value, bold = false) => {
    const row = ws2.addRow({ label, value });
    if (bold) boldRow(row);
  };

  for (const b of result.bills) {
    addLine(`帳單（${b.kind_label}）：保險證號`, b.unit_code);
    addLine(`帳單（${b.kind_label}）：人數`, b.person_count);
    addLine(`帳單（${b.kind_label}）：金額合計`, b.amount_total);
    addLine(`帳單（${b.kind_label}）：驗算不符筆數`, b.warning_count);
  }
  if (totals) {
    for (const s of PENSION_STATUS_ORDER) addLine(`人數：${PENSION_STATUS_LABELS[s]}`, totals.counts[s]);
    addLine('系統勞退金-校付合計', totals.sys_school);
    addLine('帳單勞退金-校付合計', totals.bill_school);
    addLine('勞退金-校付差額（學校負擔）', totals.diff_school, true);
    addLine('系統勞退金-自提合計', totals.sys_emp);
    addLine('帳單勞退金-自提合計', totals.bill_emp);
    addLine('勞退金-自提差額（正=下月補扣）', totals.diff_emp, true);
    addLine('下月補扣合計', totals.extra_charge, true);
    addLine('下月退還合計', totals.refund, true);
  }

  return workbookToBytes(wb);
}
