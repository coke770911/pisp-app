// @ts-check
/**
 * 勞保帳單對照：以身分證號比對勞保局名冊與當月系統計算的勞保三項（套用金額調整），並輸出 xlsx。
 * 差額 = 帳單金額 − 系統計算金額；正數＝下月需補扣，負數＝下月需退還。
 */
import ExcelJS from 'exceljs';
import { LaborBill, LaborBillItem } from '../models/index.js';
import { loadBrackets } from '../routes/brackets.js';
import { HttpError } from '../utils/http.js';
import { loadMonthPayrolls } from './payrollService.js';
import { styleHeader, workbookToBytes } from './excel.js';
import { computeSplit, sortBrackets } from '../../../shared/splitCalc.js';

const MONEY_FMT = '#,##0';

/** 勞保三項 fee_key（套用調整、判斷「已調整」用） */
export const LABOR_FEE_KEYS = Object.freeze(/** @type {const} */ (['labor_emp', 'labor_school', 'labor_occupational']));

/** @typedef {'match' | 'diff' | 'bill_only' | 'system_only' | 'type_mismatch'} LaborCompareStatus */

/** 排序順序：diff、bill_only、type_mismatch、system_only、match */
export const LABOR_STATUS_ORDER = Object.freeze(
  /** @type {const} */ (['diff', 'bill_only', 'type_mismatch', 'system_only', 'match']),
);

/** @type {Readonly<Record<LaborCompareStatus, string>>} */
export const LABOR_STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/**
 * @typedef {Object} LaborBillSummary
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} unit_code
 * @property {string} file_name
 * @property {number} insured_count
 * @property {number} emp_total
 * @property {number} unit_total
 * @property {number} unit_ex_occ_total
 * @property {number} occupational_total
 * @property {string} imported_by
 * @property {Date | null} updatedAt
 */

/**
 * @typedef {Object} LaborCompareRow
 * @property {string} id_number
 * @property {string | null} employee_no
 * @property {string} name                    系統姓名，無則帳單姓名
 * @property {LaborCompareStatus} status
 * @property {string | null} sys_insurance_type
 * @property {number | null} sys_limit
 * @property {number | null} bill_labor_salary
 * @property {number | null} bill_occ_salary
 * @property {boolean} limit_mismatch         系統勞健且級距 ≠ 帳單勞保投保薪資
 * @property {string} change_type
 * @property {string} change_date
 * @property {string} special_status
 * @property {number} days                    計費天數（系統有帳單無為 0）
 * @property {boolean} split_warning
 * @property {number} sys_emp
 * @property {number} sys_school
 * @property {number} sys_occ
 * @property {number} bill_emp
 * @property {number} bill_unit
 * @property {number} bill_unit_ex_occ
 * @property {number} bill_occupational
 * @property {number} diff_emp
 * @property {number} diff_school
 * @property {number} diff_occ
 * @property {boolean} adjusted               系統是否已有勞保三項任一調整
 */

/**
 * @typedef {Object} LaborStatusCounts
 * @property {number} match
 * @property {number} diff
 * @property {number} bill_only
 * @property {number} system_only
 * @property {number} type_mismatch
 */

/**
 * @typedef {Object} LaborCompareTotals
 * @property {LaborStatusCounts} counts
 * @property {number} sys_emp
 * @property {number} sys_school
 * @property {number} sys_occ
 * @property {number} bill_emp
 * @property {number} bill_unit
 * @property {number} bill_unit_ex_occ
 * @property {number} bill_occupational
 * @property {number} diff_emp
 * @property {number} diff_school
 * @property {number} diff_occ
 * @property {number} extra_charge  diff_emp > 0 加總（下月補扣）
 * @property {number} refund        diff_emp < 0 加總取絕對值（下月退還）
 */

/**
 * @typedef {Object} LaborCompareResult
 * @property {number} year
 * @property {number} month
 * @property {LaborBillSummary | null} bill
 * @property {LaborCompareRow[]} rows
 * @property {LaborCompareTotals | null} totals
 */

/**
 * 對照時保留的系統人員資料（apply-adjustments 需要未調整的系統值）。
 * @typedef {Object} LaborSystemPerson
 * @property {string} employee_no
 * @property {string} name
 * @property {string} id_number
 * @property {string} insurance_type
 * @property {number} sys_limit
 * @property {number} sys_emp
 * @property {number} sys_school
 * @property {number} sys_occ
 * @property {{ labor_emp: number, labor_school: number, labor_occupational: number }} original  未調整的系統計算值
 * @property {boolean} adjusted
 */

/**
 * @param {import('../models/LaborBill.js').LaborBillInstance} row
 * @returns {LaborBillSummary}
 */
export function toLaborBillSummary(row) {
  const b = row.get({ plain: true });
  return {
    id: b.id,
    roc_year: b.roc_year,
    month: b.month,
    unit_code: b.unit_code,
    file_name: b.file_name,
    insured_count: b.insured_count,
    emp_total: b.emp_total,
    unit_total: b.unit_total,
    unit_ex_occ_total: b.unit_ex_occ_total,
    occupational_total: b.occupational_total,
    imported_by: b.imported_by,
    updatedAt: b.updatedAt ?? null,
  };
}

/**
 * 取得某月已匯入的勞保帳單摘要；沒有時為 null。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<LaborBillSummary | null>}
 */
export async function loadMonthLaborBill(year, month, transaction) {
  const row = await LaborBill.findOne({ where: { roc_year: year, month }, order: [['id', 'DESC']], transaction });
  return row ? toLaborBillSummary(row) : null;
}

/**
 * @param {number} billId
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<import('../models/LaborBillItem.js').LaborBillItemAttributes[]>}
 */
async function loadLaborBillItems(billId, transaction) {
  const rows = await LaborBillItem.findAll({
    where: { bill_id: billId },
    order: [
      ['seq', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction,
  });
  return rows.map((r) => r.get({ plain: true }));
}

/** @returns {LaborStatusCounts} */
function zeroCounts() {
  return { match: 0, diff: 0, bill_only: 0, system_only: 0, type_mismatch: 0 };
}

/**
 * @param {ReadonlyArray<LaborCompareRow>} rows
 * @returns {LaborCompareTotals}
 */
function sumRows(rows) {
  /** @type {LaborCompareTotals} */
  const t = {
    counts: zeroCounts(),
    sys_emp: 0,
    sys_school: 0,
    sys_occ: 0,
    bill_emp: 0,
    bill_unit: 0,
    bill_unit_ex_occ: 0,
    bill_occupational: 0,
    diff_emp: 0,
    diff_school: 0,
    diff_occ: 0,
    extra_charge: 0,
    refund: 0,
  };
  for (const r of rows) {
    t.counts[r.status] += 1;
    t.sys_emp += r.sys_emp;
    t.sys_school += r.sys_school;
    t.sys_occ += r.sys_occ;
    t.bill_emp += r.bill_emp;
    t.bill_unit += r.bill_unit;
    t.bill_unit_ex_occ += r.bill_unit_ex_occ;
    t.bill_occupational += r.bill_occupational;
    t.diff_emp += r.diff_emp;
    t.diff_school += r.diff_school;
    t.diff_occ += r.diff_occ;
    if (r.diff_emp > 0) t.extra_charge += r.diff_emp;
    if (r.diff_emp < 0) t.refund += -r.diff_emp;
  }
  return t;
}

const collator = new Intl.Collator('zh-Hant', { numeric: true });

/**
 * @param {LaborCompareRow} a
 * @param {LaborCompareRow} b
 * @returns {number}
 */
function compareRows(a, b) {
  const s = LABOR_STATUS_ORDER.indexOf(a.status) - LABOR_STATUS_ORDER.indexOf(b.status);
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
 * @typedef {Object} LaborComparisonDetail
 * @property {LaborCompareResult} result
 * @property {Map<string, LaborSystemPerson>} people  身分證號 → 系統人員（含未調整值）
 */

/**
 * 產生某月的勞保帳單對照結果（含系統人員明細，供套用調整使用）。
 * 無帳單時 rows 為空、totals 為 null；有帳單但該年度無級距資料 → 400。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<LaborComparisonDetail>}
 */
export async function buildLaborComparisonDetail(year, month, transaction) {
  const bill = await loadMonthLaborBill(year, month, transaction);
  /** @type {Map<string, LaborSystemPerson>} */
  const people = new Map();
  if (!bill) return { result: { year, month, bill: null, rows: [], totals: null }, people };

  const brackets = await loadBrackets(year, transaction);
  if (brackets.length === 0) throw new HttpError(400, `${year} 年度尚無投保級距資料，請先匯入級距表`);
  const sorted = sortBrackets(brackets);

  for (const p of await loadMonthPayrolls(year, month, transaction)) {
    const split = computeSplit(p, sorted);
    const last = split.steps[split.steps.length - 1];
    people.set(p.id_number, {
      employee_no: p.employee_no,
      name: p.name,
      id_number: p.id_number,
      insurance_type: p.insurance_type,
      sys_limit: last ? last.salary_limit : 0,
      sys_emp: split.total.labor_emp,
      sys_school: split.total.labor_school,
      sys_occ: split.total.labor_occupational,
      original: {
        labor_emp: split.original.labor_emp,
        labor_school: split.original.labor_school,
        labor_occupational: split.original.labor_occupational,
      },
      adjusted: p.adjustments.some((a) => /** @type {ReadonlyArray<string>} */ (LABOR_FEE_KEYS).includes(a.fee_key)),
    });
  }

  /** @type {LaborCompareRow[]} */
  const rows = [];
  /** @type {Set<string>} */
  const matched = new Set();

  for (const it of await loadLaborBillItems(bill.id, transaction)) {
    const sys = people.get(it.id_number) ?? null;
    if (sys) matched.add(sys.id_number);
    const sysEmp = sys ? sys.sys_emp : 0;
    const sysSchool = sys ? sys.sys_school : 0;
    const sysOcc = sys ? sys.sys_occ : 0;
    /** @type {LaborCompareStatus} */
    let status;
    if (!sys) status = 'bill_only';
    else if (sys.insurance_type !== '勞健') status = 'type_mismatch';
    else if (it.emp === sysEmp && it.unit_ex_occ === sysSchool && it.occupational === sysOcc) status = 'match';
    else status = 'diff';
    rows.push({
      id_number: it.id_number,
      employee_no: sys ? sys.employee_no : null,
      name: sys && sys.name !== '' ? sys.name : it.insured_name,
      status,
      sys_insurance_type: sys ? sys.insurance_type : null,
      sys_limit: sys ? sys.sys_limit : null,
      bill_labor_salary: it.labor_salary,
      bill_occ_salary: it.occ_salary,
      limit_mismatch: sys !== null && sys.insurance_type === '勞健' && sys.sys_limit !== it.labor_salary,
      change_type: it.change_type,
      change_date: it.change_date,
      special_status: it.special_status,
      days: it.days,
      split_warning: it.split_warning,
      sys_emp: sysEmp,
      sys_school: sysSchool,
      sys_occ: sysOcc,
      bill_emp: it.emp,
      bill_unit: it.unit,
      bill_unit_ex_occ: it.unit_ex_occ,
      bill_occupational: it.occupational,
      diff_emp: it.emp - sysEmp,
      diff_school: it.unit_ex_occ - sysSchool,
      diff_occ: it.occupational - sysOcc,
      adjusted: sys ? sys.adjusted : false,
    });
  }

  // 系統有、帳單無：只看系統投保別＝勞健者
  for (const sys of people.values()) {
    if (matched.has(sys.id_number) || sys.insurance_type !== '勞健') continue;
    rows.push({
      id_number: sys.id_number,
      employee_no: sys.employee_no,
      name: sys.name,
      status: 'system_only',
      sys_insurance_type: sys.insurance_type,
      sys_limit: sys.sys_limit,
      bill_labor_salary: null,
      bill_occ_salary: null,
      limit_mismatch: false,
      change_type: '',
      change_date: '',
      special_status: '',
      days: 0,
      split_warning: false,
      sys_emp: sys.sys_emp,
      sys_school: sys.sys_school,
      sys_occ: sys.sys_occ,
      bill_emp: 0,
      bill_unit: 0,
      bill_unit_ex_occ: 0,
      bill_occupational: 0,
      diff_emp: -sys.sys_emp,
      diff_school: -sys.sys_school,
      diff_occ: -sys.sys_occ,
      adjusted: sys.adjusted,
    });
  }

  rows.sort(compareRows);
  return { result: { year, month, bill, rows, totals: sumRows(rows) }, people };
}

/**
 * 產生某月的勞保帳單對照結果。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<LaborCompareResult>}
 */
export async function buildLaborComparison(year, month) {
  return (await buildLaborComparisonDetail(year, month)).result;
}

// ───────────────────────── xlsx 匯出 ─────────────────────────

/** 差額明細欄位 */
const DETAIL_COLUMNS = Object.freeze([
  { header: '狀態', key: 'status', width: 14 },
  { header: '職員編號', key: 'employee_no', width: 12 },
  { header: '姓名', key: 'name', width: 12 },
  { header: '身分證號', key: 'id_number', width: 14 },
  { header: '系統級距', key: 'sys_limit', width: 11, money: true },
  { header: '帳單勞保投保薪資', key: 'bill_labor_salary', width: 12, money: true },
  { header: '帳單災保投保薪資', key: 'bill_occ_salary', width: 12, money: true },
  { header: '異動別', key: 'change_type', width: 10 },
  { header: '異動日期', key: 'change_date', width: 10 },
  { header: '計費天數', key: 'days', width: 9, money: true },
  { header: '特殊身分別', key: 'special_status', width: 30 },
  { header: '系統個人負擔', key: 'sys_emp', width: 12, money: true },
  { header: '帳單個人負擔', key: 'bill_emp', width: 12, money: true },
  { header: '個人負擔差額(正=下月補扣)', key: 'diff_emp', width: 16, money: true },
  { header: '系統不含職災', key: 'sys_school', width: 12, money: true },
  { header: '帳單不含職災', key: 'bill_unit_ex_occ', width: 12, money: true },
  { header: '不含職災差額', key: 'diff_school', width: 12, money: true },
  { header: '系統職災', key: 'sys_occ', width: 11, money: true },
  { header: '帳單職災', key: 'bill_occupational', width: 11, money: true },
  { header: '職災差額', key: 'diff_occ', width: 11, money: true },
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
 * 勞保帳單對照 xlsx：差額明細、彙總。
 * @param {LaborCompareResult} result
 * @returns {Promise<Uint8Array>}
 */
export async function buildLaborCompareWorkbook(result) {
  const wb = new ExcelJS.Workbook();
  const totals = result.totals;

  // ── 工作表 1：差額明細（最後加合計列） ──
  const ws1 = wb.addWorksheet('差額明細');
  ws1.columns = DETAIL_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  for (const c of DETAIL_COLUMNS) if ('money' in c && c.money) ws1.getColumn(c.key).numFmt = MONEY_FMT;
  ws1.getColumn('employee_no').numFmt = '@';
  ws1.getColumn('id_number').numFmt = '@';
  ws1.getColumn('change_date').numFmt = '@';
  styleHeader(ws1);

  for (const r of result.rows) {
    ws1.addRow({
      status: LABOR_STATUS_LABELS[r.status],
      employee_no: r.employee_no ?? '',
      name: r.name,
      id_number: r.id_number,
      sys_limit: r.sys_limit ?? '',
      bill_labor_salary: r.bill_labor_salary ?? '',
      bill_occ_salary: r.bill_occ_salary ?? '',
      change_type: r.change_type,
      change_date: r.change_date,
      days: r.bill_labor_salary === null ? '' : r.days,
      special_status: r.special_status,
      sys_emp: r.sys_emp,
      bill_emp: r.bill_emp,
      diff_emp: r.diff_emp,
      sys_school: r.sys_school,
      bill_unit_ex_occ: r.bill_unit_ex_occ,
      diff_school: r.diff_school,
      sys_occ: r.sys_occ,
      bill_occupational: r.bill_occupational,
      diff_occ: r.diff_occ,
    });
  }
  if (totals) {
    const totalRow = ws1.addRow({
      status: '合計',
      name: `${result.rows.length} 人`,
      sys_emp: totals.sys_emp,
      bill_emp: totals.bill_emp,
      diff_emp: totals.diff_emp,
      sys_school: totals.sys_school,
      bill_unit_ex_occ: totals.bill_unit_ex_occ,
      diff_school: totals.diff_school,
      sys_occ: totals.sys_occ,
      bill_occupational: totals.bill_occupational,
      diff_occ: totals.diff_occ,
    });
    boldRow(totalRow);
  }

  // ── 工作表 2：彙總 ──
  const ws2 = wb.addWorksheet('彙總');
  ws2.columns = [
    { header: '項目', key: 'label', width: 30 },
    { header: '數值', key: 'value', width: 14 },
  ];
  ws2.getColumn('value').numFmt = MONEY_FMT;
  styleHeader(ws2);

  /**
   * @param {string} label
   * @param {number} value
   * @param {boolean} [bold]
   */
  const addLine = (label, value, bold = false) => {
    const row = ws2.addRow({ label, value });
    if (bold) boldRow(row);
  };

  if (totals) {
    for (const s of LABOR_STATUS_ORDER) addLine(`人數：${LABOR_STATUS_LABELS[s]}`, totals.counts[s]);
    addLine('系統個人負擔合計', totals.sys_emp);
    addLine('帳單個人負擔合計', totals.bill_emp);
    addLine('個人負擔差額（正=下月補扣）', totals.diff_emp, true);
    addLine('系統勞保(不含職災)校付合計', totals.sys_school);
    addLine('帳單單位負擔(不含職災)合計', totals.bill_unit_ex_occ);
    addLine('不含職災差額', totals.diff_school, true);
    addLine('系統職災校付合計', totals.sys_occ);
    addLine('帳單職災合計', totals.bill_occupational);
    addLine('職災差額', totals.diff_occ, true);
    addLine('帳單單位負擔合計', totals.bill_unit);
    addLine('下月補扣合計', totals.extra_charge, true);
    addLine('下月退還合計', totals.refund, true);
  }
  if (result.bill) {
    addLine('帳單：被保險人人數', result.bill.insured_count);
    addLine('帳單：個人負擔合計', result.bill.emp_total);
    addLine('帳單：單位負擔合計', result.bill.unit_total);
  }

  return workbookToBytes(wb);
}
