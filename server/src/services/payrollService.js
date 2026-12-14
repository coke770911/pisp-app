// @ts-check
/**
 * 月度投保資料查詢與轉換。
 */
import { Op } from 'sequelize';
import { MonthlyPayroll, MonthlyPayrollItem, PAYROLL_STATUS, PayrollAdjustment } from '../models/index.js';
import { baseSourceName, normalizePensionRate } from '../../../shared/splitCalc.js';

/** MSSQL 單一查詢參數上限約 2100，IN 條件分批查詢 */
const IN_CHUNK_SIZE = 1000;

/**
 * @typedef {Object} PayrollItemDto
 * @property {number} id
 * @property {string} source_name
 * @property {number} amount
 * @property {number} sort_order
 */

/**
 * @typedef {Object} PayrollAdjustmentDto
 * @property {string} fee_key      SPLIT_FEE_KEYS 之一
 * @property {number} amount       調整後最終金額
 * @property {number} original     存檔當下的系統計算值（未調整）
 * @property {string} reason       調整原因
 * @property {string} adjusted_by  調整者帳號
 * @property {string} updatedAt    最後更新時間（ISO 字串）
 */

/**
 * @typedef {Object} PayrollDto
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} employee_no
 * @property {string} name
 * @property {string} id_number
 * @property {string} birthday
 * @property {string} insurance_type
 * @property {string} base_source_name  Step 0（基準）薪資來源名稱
 * @property {number} base_salary
 * @property {number} pension_rate  勞退自提率（%，0~6）
 * @property {string} status
 * @property {number} source_order
 * @property {PayrollItemDto[]} items
 * @property {PayrollAdjustmentDto[]} adjustments  人工金額調整（無調整為 []）
 */

/** @typedef {'none' | 'draft' | 'confirmed'} MonthStatus */

/**
 * 將陣列切成固定大小的區塊。
 * @template T
 * @param {ReadonlyArray<T>} arr
 * @param {number} size
 * @returns {T[][]}
 */
export function chunk(arr, size) {
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 依 payroll id 取出所有 items（依 sort_order 排序），回傳 payroll_id → items。
 * @param {ReadonlyArray<number>} payrollIds
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<Map<number, PayrollItemDto[]>>}
 */
async function loadItems(payrollIds, transaction) {
  /** @type {Map<number, PayrollItemDto[]>} */
  const map = new Map();
  for (const ids of chunk(payrollIds, IN_CHUNK_SIZE)) {
    const rows = await MonthlyPayrollItem.findAll({
      where: { payroll_id: { [Op.in]: ids } },
      order: [
        ['payroll_id', 'ASC'],
        ['sort_order', 'ASC'],
        ['id', 'ASC'],
      ],
      transaction,
    });
    for (const row of rows) {
      const it = row.get({ plain: true });
      const list = map.get(it.payroll_id) ?? [];
      list.push({ id: it.id, source_name: it.source_name, amount: it.amount, sort_order: it.sort_order });
      map.set(it.payroll_id, list);
    }
  }
  return map;
}

/**
 * 取得某月全部人工金額調整，回傳 id_number → adjustments（依 fee_key 排序）。
 * 以 (roc_year, month) 一次查詢；指定 idNumber 時只查該人。
 * @param {number} year
 * @param {number} month
 * @param {string | null} idNumber
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<Map<string, PayrollAdjustmentDto[]>>}
 */
async function loadAdjustments(year, month, idNumber, transaction) {
  /** @type {Map<string, PayrollAdjustmentDto[]>} */
  const map = new Map();
  const rows = await PayrollAdjustment.findAll({
    where: idNumber === null ? { roc_year: year, month } : { roc_year: year, month, id_number: idNumber },
    order: [
      ['id_number', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction,
  });
  for (const row of rows) {
    const a = row.get({ plain: true });
    const list = map.get(a.id_number) ?? [];
    list.push({
      fee_key: a.fee_key,
      amount: a.amount,
      original: a.original,
      reason: a.reason,
      adjusted_by: a.adjusted_by,
      updatedAt: a.updatedAt instanceof Date ? a.updatedAt.toISOString() : String(a.updatedAt ?? ''),
    });
    map.set(a.id_number, list);
  }
  return map;
}

/**
 * @param {import('../models/MonthlyPayroll.js').PayrollInstance} row
 * @param {PayrollItemDto[]} items
 * @param {PayrollAdjustmentDto[]} adjustments
 * @returns {PayrollDto}
 */
function toDto(row, items, adjustments) {
  const p = row.get({ plain: true });
  return {
    id: p.id,
    roc_year: p.roc_year,
    month: p.month,
    employee_no: p.employee_no,
    name: p.name,
    id_number: p.id_number,
    birthday: p.birthday,
    insurance_type: p.insurance_type,
    // 空白（理論上不會出現）一律回「本薪」
    base_source_name: baseSourceName(p.base_source_name),
    base_salary: p.base_salary,
    // 舊資料或異常值一律正規化為 0~6（其他值視為 0）
    pension_rate: normalizePensionRate(p.pension_rate),
    status: p.status,
    source_order: p.source_order,
    items,
    adjustments,
  };
}

/**
 * 取得某月全部人員（依 source_order 排序，含 items）。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<PayrollDto[]>}
 */
export async function loadMonthPayrolls(year, month, transaction) {
  const rows = await MonthlyPayroll.findAll({
    where: { roc_year: year, month },
    order: [
      ['source_order', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction,
  });
  const itemMap = await loadItems(
    rows.map((r) => r.get({ plain: true }).id),
    transaction,
  );
  const adjMap = rows.length === 0 ? new Map() : await loadAdjustments(year, month, null, transaction);
  return rows.map((r) => {
    const p = r.get({ plain: true });
    return toDto(r, itemMap.get(p.id) ?? [], adjMap.get(p.id_number) ?? []);
  });
}

/**
 * 取得單一人員（含 items）。
 * @param {number} id
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<PayrollDto | null>}
 */
export async function loadPayrollById(id, transaction) {
  const row = await MonthlyPayroll.findByPk(id, { transaction });
  if (!row) return null;
  const itemMap = await loadItems([id], transaction);
  const p = row.get({ plain: true });
  const adjMap = await loadAdjustments(p.roc_year, p.month, p.id_number, transaction);
  return toDto(row, itemMap.get(id) ?? [], adjMap.get(p.id_number) ?? []);
}

/**
 * 取得某月狀態：無資料 none；任一筆 confirmed 即視為 confirmed；否則 draft。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} [transaction]
 * @returns {Promise<MonthStatus>}
 */
export async function getMonthStatus(year, month, transaction) {
  const total = await MonthlyPayroll.count({ where: { roc_year: year, month }, transaction });
  if (total === 0) return 'none';
  const confirmed = await MonthlyPayroll.count({
    where: { roc_year: year, month, status: PAYROLL_STATUS.CONFIRMED },
    transaction,
  });
  return confirmed > 0 ? 'confirmed' : 'draft';
}

/**
 * 刪除某月所有人工金額調整（「刪除本月明細」使用；重新匯入／沿用上個月覆蓋時不呼叫，以保留調整）。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} transaction
 * @returns {Promise<void>}
 */
export async function deleteMonthAdjustments(year, month, transaction) {
  await PayrollAdjustment.destroy({ where: { roc_year: year, month }, transaction });
}

/**
 * 刪除某人某月的人工金額調整（刪除單一人員時使用）。
 * @param {number} year
 * @param {number} month
 * @param {string} idNumber
 * @param {import('sequelize').Transaction} transaction
 * @returns {Promise<void>}
 */
export async function deletePersonAdjustments(year, month, idNumber, transaction) {
  await PayrollAdjustment.destroy({ where: { roc_year: year, month, id_number: idNumber }, transaction });
}

/**
 * 刪除某月所有明細資料（先刪 items 再刪主檔，不依賴資料庫層 CASCADE）。
 * 不刪人工金額調整（以身分證號為鍵，重新匯入時保留）；整月刪除請另呼叫 deleteMonthAdjustments。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} transaction
 * @returns {Promise<void>}
 */
export async function deleteMonth(year, month, transaction) {
  const rows = await MonthlyPayroll.findAll({ where: { roc_year: year, month }, attributes: ['id'], transaction });
  const ids = rows.map((r) => r.get({ plain: true }).id);
  for (const part of chunk(ids, IN_CHUNK_SIZE)) {
    await MonthlyPayrollItem.destroy({ where: { payroll_id: { [Op.in]: part } }, transaction });
  }
  await MonthlyPayroll.destroy({ where: { roc_year: year, month }, transaction });
}
