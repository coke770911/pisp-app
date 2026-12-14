// @ts-check
/**
 * 健保帳單對照：以身分證號比對健保局帳單與當月系統計算的健保費，並輸出 xlsx。
 * 差額 = 帳單金額 − 系統計算金額；正數＝下月需補扣，負數＝下月需退還。
 */
import ExcelJS from 'exceljs';
import { Op } from 'sequelize';
import { NhiBill, NhiBillItem } from '../models/index.js';
import { loadBrackets } from '../routes/brackets.js';
import { HttpError } from '../utils/http.js';
import { chunk, loadMonthPayrolls } from './payrollService.js';
import { styleHeader, workbookToBytes } from './excel.js';
import { computeSplit, sortBrackets } from '../../../shared/splitCalc.js';

const MONEY_FMT = '#,##0';
/** MSSQL 單一查詢參數上限約 2100，IN 條件分批查詢 */
const IN_CHUNK_SIZE = 1000;

/** @typedef {'match' | 'diff' | 'bill_only' | 'system_only' | 'type_mismatch'} NhiCompareStatus */

/** 排序順序：diff、bill_only、type_mismatch、system_only、match */
export const NHI_STATUS_ORDER = Object.freeze(
  /** @type {const} */ (['diff', 'bill_only', 'type_mismatch', 'system_only', 'match']),
);

/** @type {Readonly<Record<NhiCompareStatus, string>>} */
export const NHI_STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/**
 * @typedef {Object} NhiBillSummary
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} insurance_type
 * @property {string} unit_code
 * @property {string} file_name
 * @property {number} insured_count
 * @property {number} dependent_count
 * @property {number} emp_total
 * @property {number} unit_total
 * @property {number} retro_emp_total
 * @property {number} retro_unit_total
 * @property {number} payable_total
 * @property {string} imported_by
 * @property {Date | null} updatedAt
 */

/**
 * @typedef {Object} NhiCompareRow
 * @property {string} id_number
 * @property {string} insurance_type   帳單投保別；system_only 時為系統投保別
 * @property {string | null} employee_no
 * @property {string} name             系統姓名，無則帳單被保險人姓名
 * @property {NhiCompareStatus} status
 * @property {number | null} sys_limit
 * @property {number} sys_emp
 * @property {number} sys_school
 * @property {number | null} bill_limit
 * @property {number} bill_emp
 * @property {number} dependent_count
 * @property {number} dependent_emp
 * @property {number} retro_emp
 * @property {number} bill_emp_total
 * @property {number} bill_unit
 * @property {number} retro_unit
 * @property {number} bill_unit_total
 * @property {string} billing_note
 * @property {string} change_type
 * @property {number} diff_emp
 * @property {number} diff_unit
 */

/**
 * @typedef {Object} NhiStatusCounts
 * @property {number} match
 * @property {number} diff
 * @property {number} bill_only
 * @property {number} system_only
 * @property {number} type_mismatch
 */

/**
 * @typedef {Object} NhiCompareTotals
 * @property {string} insurance_type
 * @property {NhiStatusCounts} counts
 * @property {number} sys_emp
 * @property {number} sys_school
 * @property {number} bill_emp
 * @property {number} dependent_emp
 * @property {number} retro_emp
 * @property {number} bill_emp_total
 * @property {number} bill_unit_total
 * @property {number} diff_emp
 * @property {number} diff_unit
 * @property {number} extra_charge  diff_emp > 0 加總（下月補扣）
 * @property {number} refund        diff_emp < 0 加總取絕對值（下月退還）
 */

/**
 * @typedef {Object} NhiCompareResult
 * @property {number} year
 * @property {number} month
 * @property {NhiBillSummary[]} bills
 * @property {NhiCompareRow[]} rows
 * @property {NhiCompareTotals[]} totals
 */

/**
 * @param {import('../models/NhiBill.js').NhiBillInstance} row
 * @returns {NhiBillSummary}
 */
export function toBillSummary(row) {
  const b = row.get({ plain: true });
  return {
    id: b.id,
    roc_year: b.roc_year,
    month: b.month,
    insurance_type: b.insurance_type,
    unit_code: b.unit_code,
    file_name: b.file_name,
    insured_count: b.insured_count,
    dependent_count: b.dependent_count,
    emp_total: b.emp_total,
    unit_total: b.unit_total,
    retro_emp_total: b.retro_emp_total,
    retro_unit_total: b.retro_unit_total,
    payable_total: b.payable_total,
    imported_by: b.imported_by,
    updatedAt: b.updatedAt ?? null,
  };
}

/**
 * 取得某月已匯入的帳單摘要（依投保別排序：勞健、公健）。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<NhiBillSummary[]>}
 */
export async function loadMonthBills(year, month, transaction) {
  const rows = await NhiBill.findAll({ where: { roc_year: year, month }, transaction });
  const order = (/** @type {string} */ t) => (t === '勞健' ? 0 : t === '公健' ? 1 : 2);
  return rows.map(toBillSummary).sort((a, b) => order(a.insurance_type) - order(b.insurance_type));
}

/**
 * @param {ReadonlyArray<number>} billIds
 * @returns {Promise<Map<number, import('../models/NhiBillItem.js').NhiBillItemAttributes[]>>}
 */
async function loadBillItems(billIds) {
  /** @type {Map<number, import('../models/NhiBillItem.js').NhiBillItemAttributes[]>} */
  const map = new Map();
  for (const ids of chunk(billIds, IN_CHUNK_SIZE)) {
    const rows = await NhiBillItem.findAll({ where: { bill_id: { [Op.in]: ids } }, order: [['id', 'ASC']] });
    for (const row of rows) {
      const it = row.get({ plain: true });
      const list = map.get(it.bill_id) ?? [];
      list.push(it);
      map.set(it.bill_id, list);
    }
  }
  return map;
}

/** @returns {NhiStatusCounts} */
function zeroCounts() {
  return { match: 0, diff: 0, bill_only: 0, system_only: 0, type_mismatch: 0 };
}

/**
 * 依列計算單一投保別合計。
 * @param {string} insuranceType
 * @param {ReadonlyArray<NhiCompareRow>} rows
 * @returns {NhiCompareTotals}
 */
function sumRows(insuranceType, rows) {
  /** @type {NhiCompareTotals} */
  const t = {
    insurance_type: insuranceType,
    counts: zeroCounts(),
    sys_emp: 0,
    sys_school: 0,
    bill_emp: 0,
    dependent_emp: 0,
    retro_emp: 0,
    bill_emp_total: 0,
    bill_unit_total: 0,
    diff_emp: 0,
    diff_unit: 0,
    extra_charge: 0,
    refund: 0,
  };
  for (const r of rows) {
    t.counts[r.status] += 1;
    t.sys_emp += r.sys_emp;
    t.sys_school += r.sys_school;
    t.bill_emp += r.bill_emp;
    t.dependent_emp += r.dependent_emp;
    t.retro_emp += r.retro_emp;
    t.bill_emp_total += r.bill_emp_total;
    t.bill_unit_total += r.bill_unit_total;
    t.diff_emp += r.diff_emp;
    t.diff_unit += r.diff_unit;
    if (r.diff_emp > 0) t.extra_charge += r.diff_emp;
    if (r.diff_emp < 0) t.refund += -r.diff_emp;
  }
  return t;
}

const collator = new Intl.Collator('zh-Hant', { numeric: true });

/**
 * @param {NhiCompareRow} a
 * @param {NhiCompareRow} b
 * @returns {number}
 */
function compareRows(a, b) {
  const s = NHI_STATUS_ORDER.indexOf(a.status) - NHI_STATUS_ORDER.indexOf(b.status);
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
 * @typedef {Object} SystemPerson
 * @property {string} employee_no
 * @property {string} name
 * @property {string} id_number
 * @property {string} insurance_type
 * @property {number} sys_limit
 * @property {number} sys_emp
 * @property {number} sys_school
 */

/**
 * 產生某月的健保帳單對照結果。無任何帳單時 rows/totals 為空。
 * 有帳單但該年度無級距資料 → 400。
 * @param {number} year
 * @param {number} month
 * @returns {Promise<NhiCompareResult>}
 */
export async function buildNhiComparison(year, month) {
  const bills = await loadMonthBills(year, month);
  if (bills.length === 0) return { year, month, bills, rows: [], totals: [] };

  const brackets = await loadBrackets(year);
  if (brackets.length === 0) throw new HttpError(400, `${year} 年度尚無投保級距資料，請先匯入級距表`);
  const sorted = sortBrackets(brackets);

  /** @type {Map<string, SystemPerson>} */
  const people = new Map();
  for (const p of await loadMonthPayrolls(year, month)) {
    const split = computeSplit(p, sorted);
    const last = split.steps[split.steps.length - 1];
    people.set(p.id_number, {
      employee_no: p.employee_no,
      name: p.name,
      id_number: p.id_number,
      insurance_type: p.insurance_type,
      sys_limit: last ? last.salary_limit : 0,
      sys_emp: split.total.health_emp,
      sys_school: split.total.health_school,
    });
  }

  const itemMap = await loadBillItems(bills.map((b) => b.id));
  /** @type {NhiCompareRow[]} */
  const rows = [];
  /** @type {Set<string>} 已與任一帳單配對的系統身分證號 */
  const matched = new Set();

  for (const bill of bills) {
    for (const it of itemMap.get(bill.id) ?? []) {
      const sys = people.get(it.id_number) ?? null;
      if (sys) matched.add(sys.id_number);
      const billEmpTotal = it.self_total;
      const billUnitTotal = it.unit + it.retro_unit;
      const sysEmp = sys ? sys.sys_emp : 0;
      const sysSchool = sys ? sys.sys_school : 0;
      /** @type {NhiCompareStatus} */
      let status;
      if (!sys) status = 'bill_only';
      else if (sys.insurance_type !== bill.insurance_type) status = 'type_mismatch';
      else if (sys.sys_limit === it.salary_limit && it.emp === sys.sys_emp && it.unit === sys.sys_school) status = 'match';
      else status = 'diff';
      rows.push({
        id_number: it.id_number,
        insurance_type: bill.insurance_type,
        employee_no: sys ? sys.employee_no : null,
        name: sys && sys.name !== '' ? sys.name : it.insured_name,
        status,
        sys_limit: sys ? sys.sys_limit : null,
        sys_emp: sysEmp,
        sys_school: sysSchool,
        bill_limit: it.salary_limit,
        bill_emp: it.emp,
        dependent_count: it.dependent_count,
        dependent_emp: it.dependent_emp,
        retro_emp: it.retro_emp,
        bill_emp_total: billEmpTotal,
        bill_unit: it.unit,
        retro_unit: it.retro_unit,
        bill_unit_total: billUnitTotal,
        billing_note: it.billing_note,
        change_type: it.change_type,
        diff_emp: billEmpTotal - sysEmp,
        diff_unit: billUnitTotal - sysSchool,
      });
    }
  }

  // 系統有、帳單無：只比對已匯入帳單的投保別
  const billTypes = new Set(bills.map((b) => b.insurance_type));
  for (const sys of people.values()) {
    if (matched.has(sys.id_number) || !billTypes.has(sys.insurance_type)) continue;
    rows.push({
      id_number: sys.id_number,
      insurance_type: sys.insurance_type,
      employee_no: sys.employee_no,
      name: sys.name,
      status: 'system_only',
      sys_limit: sys.sys_limit,
      sys_emp: sys.sys_emp,
      sys_school: sys.sys_school,
      bill_limit: null,
      bill_emp: 0,
      dependent_count: 0,
      dependent_emp: 0,
      retro_emp: 0,
      bill_emp_total: 0,
      bill_unit: 0,
      retro_unit: 0,
      bill_unit_total: 0,
      billing_note: '',
      change_type: '',
      diff_emp: -sys.sys_emp,
      diff_unit: -sys.sys_school,
    });
  }

  rows.sort(compareRows);
  const totals = bills.map((b) => sumRows(b.insurance_type, rows.filter((r) => r.insurance_type === b.insurance_type)));
  return { year, month, bills, rows, totals };
}

// ───────────────────────── xlsx 匯出 ─────────────────────────

/** 差額明細欄位 */
const DETAIL_COLUMNS = Object.freeze([
  { header: '狀態', key: 'status', width: 14 },
  { header: '投保別', key: 'insurance_type', width: 8 },
  { header: '職員編號', key: 'employee_no', width: 12 },
  { header: '姓名', key: 'name', width: 12 },
  { header: '身分證號', key: 'id_number', width: 14 },
  { header: '系統級距', key: 'sys_limit', width: 11, money: true },
  { header: '帳單級距', key: 'bill_limit', width: 11, money: true },
  { header: '計費註記', key: 'billing_note', width: 12 },
  { header: '異動別', key: 'change_type', width: 8 },
  { header: '系統自付', key: 'sys_emp', width: 11, money: true },
  { header: '帳單本人自付', key: 'bill_emp', width: 12, money: true },
  { header: '眷屬人數', key: 'dependent_count', width: 9, money: true },
  { header: '眷屬自付', key: 'dependent_emp', width: 11, money: true },
  { header: '追溯自付', key: 'retro_emp', width: 11, money: true },
  { header: '帳單自付合計', key: 'bill_emp_total', width: 12, money: true },
  { header: '自付差額(正=下月補扣)', key: 'diff_emp', width: 14, money: true },
  { header: '系統校付', key: 'sys_school', width: 11, money: true },
  { header: '帳單單位負擔', key: 'bill_unit', width: 12, money: true },
  { header: '追溯單位負擔', key: 'retro_unit', width: 12, money: true },
  { header: '帳單單位合計', key: 'bill_unit_total', width: 12, money: true },
  { header: '校付差額', key: 'diff_unit', width: 11, money: true },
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
 * 健保帳單對照 xlsx：差額明細、彙總。
 * @param {NhiCompareResult} result
 * @returns {Promise<Uint8Array>}
 */
export async function buildNhiCompareWorkbook(result) {
  const wb = new ExcelJS.Workbook();

  // ── 工作表 1：差額明細（依投保別分組，每組後加合計列） ──
  const ws1 = wb.addWorksheet('差額明細');
  ws1.columns = DETAIL_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  for (const c of DETAIL_COLUMNS) if ('money' in c && c.money) ws1.getColumn(c.key).numFmt = MONEY_FMT;
  ws1.getColumn('employee_no').numFmt = '@';
  ws1.getColumn('id_number').numFmt = '@';
  styleHeader(ws1);

  for (const t of result.totals) {
    const group = result.rows.filter((r) => r.insurance_type === t.insurance_type);
    for (const r of group) {
      ws1.addRow({
        ...r,
        status: NHI_STATUS_LABELS[r.status],
        employee_no: r.employee_no ?? '',
        sys_limit: r.sys_limit ?? '',
        bill_limit: r.bill_limit ?? '',
      });
    }
    const totalRow = ws1.addRow({
      status: `${t.insurance_type} 合計`,
      insurance_type: t.insurance_type,
      name: `${group.length} 人`,
      sys_emp: t.sys_emp,
      bill_emp: t.bill_emp,
      dependent_count: group.reduce((s, r) => s + r.dependent_count, 0),
      dependent_emp: t.dependent_emp,
      retro_emp: t.retro_emp,
      bill_emp_total: t.bill_emp_total,
      diff_emp: t.diff_emp,
      sys_school: t.sys_school,
      bill_unit: group.reduce((s, r) => s + r.bill_unit, 0),
      retro_unit: group.reduce((s, r) => s + r.retro_unit, 0),
      bill_unit_total: t.bill_unit_total,
      diff_unit: t.diff_unit,
    });
    boldRow(totalRow);
  }

  // ── 工作表 2：彙總（項目 × 投保別） ──
  const ws2 = wb.addWorksheet('彙總');
  ws2.columns = [
    { header: '項目', key: 'label', width: 26 },
    ...result.totals.map((t) => ({ header: t.insurance_type, key: t.insurance_type, width: 14 })),
  ];
  styleHeader(ws2);
  /** @type {Map<string, NhiBillSummary>} */
  const billByType = new Map(result.bills.map((b) => [b.insurance_type, b]));

  /**
   * @param {string} label
   * @param {(t: NhiCompareTotals, b: NhiBillSummary | undefined) => number} pick
   * @param {boolean} [bold]
   */
  const addLine = (label, pick, bold = false) => {
    /** @type {Record<string, string | number>} */
    const values = { label };
    for (const t of result.totals) values[t.insurance_type] = pick(t, billByType.get(t.insurance_type));
    const row = ws2.addRow(values);
    row.eachCell((cell, colNo) => {
      if (colNo > 1) cell.numFmt = MONEY_FMT;
    });
    if (bold) boldRow(row);
  };

  for (const s of NHI_STATUS_ORDER) addLine(`人數：${NHI_STATUS_LABELS[s]}`, (t) => t.counts[s]);
  addLine('系統自付合計', (t) => t.sys_emp);
  addLine('系統校付合計', (t) => t.sys_school);
  addLine('帳單本人自付合計', (t) => t.bill_emp);
  addLine('帳單眷屬自付合計', (t) => t.dependent_emp);
  addLine('帳單追溯自付合計', (t) => t.retro_emp);
  addLine('帳單自付合計', (t) => t.bill_emp_total);
  addLine('帳單單位負擔合計（含追溯）', (t) => t.bill_unit_total);
  addLine('自付差額（正=下月補扣）', (t) => t.diff_emp, true);
  addLine('校付差額', (t) => t.diff_unit, true);
  addLine('下月補扣合計', (t) => t.extra_charge, true);
  addLine('下月退還合計', (t) => t.refund, true);
  addLine('帳單總表：被保險人人數', (_t, b) => b?.insured_count ?? 0);
  addLine('帳單總表：眷屬人數', (_t, b) => b?.dependent_count ?? 0);
  addLine('帳單總表：本月自付合計', (_t, b) => b?.emp_total ?? 0);
  addLine('帳單總表：本月單位負擔合計', (_t, b) => b?.unit_total ?? 0);
  addLine('帳單總表：追溯自付合計', (_t, b) => b?.retro_emp_total ?? 0);
  addLine('帳單總表：追溯單位負擔合計', (_t, b) => b?.retro_unit_total ?? 0);
  addLine('帳單總表：實際應繳', (_t, b) => b?.payable_total ?? 0, true);

  return workbookToBytes(wb);
}
