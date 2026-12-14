// @ts-check
/**
 * 勞保局「投保單位被保險人名冊」xlsx 解析、檢核與單位負擔拆分（純函式，不存取資料庫）。
 * 錯誤訊息只列列號與欄名，不含身分證號或姓名。
 * 不讀取／不保存出生日期、墊償提繳薪資。
 */
import { HttpError } from '../utils/http.js';
import { cellText, loadWorkbook, normalizeHeader } from './excel.js';
import { findBracket } from '../../../shared/splitCalc.js';

/** 錯誤訊息最多列出幾項 */
const MAX_ERRORS = 20;
/** 搜尋「保險證號」「保費年月」的列數 */
const META_SCAN_ROWS = 3;
/** 搜尋表頭列的最大列數 */
const HEADER_SCAN_ROWS = 10;
/** 單一數值上限（避免溢位） */
const MAX_AMOUNT = 2_000_000_000;

/** 表頭（正規化後：移除空白與換行）→ 欄位鍵 */
const LABOR_COLS = Object.freeze({
  seq: '序號',
  name: '姓名',
  idNumber: '身分證號',
  laborSalary: '勞保投保薪資',
  occSalary: '災保投保薪資',
  changeType: '最近異動別',
  changeDate: '最近異動日期',
  specialStatus: '特殊身分別',
  emp: '個人負擔',
  unit: '單位負擔',
});

/** @typedef {keyof typeof LABOR_COLS} LaborColKey */

/**
 * 解析後（尚未拆分）的明細列。
 * @typedef {Object} RawLaborItem
 * @property {number} row_no          原始列號（錯誤訊息用）
 * @property {number} seq
 * @property {string} id_number
 * @property {string} insured_name
 * @property {number} labor_salary
 * @property {number} occ_salary
 * @property {string} change_type
 * @property {string} change_date     民國 7 碼或 ''
 * @property {string} special_status
 * @property {number} emp
 * @property {number} unit
 */

/**
 * @typedef {Object} ParsedLaborBill
 * @property {string} unit_code       保險證號
 * @property {number} year            保費年月：民國年
 * @property {number} month           保費年月：月
 * @property {RawLaborItem[]} items
 */

/**
 * 拆分後要寫入資料庫的明細列。
 * @typedef {Object} SplitLaborItem
 * @property {number} seq
 * @property {string} id_number
 * @property {string} insured_name
 * @property {number} labor_salary
 * @property {number} occ_salary
 * @property {string} change_type
 * @property {string} change_date
 * @property {string} special_status
 * @property {number} days
 * @property {number} emp
 * @property {number} unit
 * @property {number} unit_ex_occ
 * @property {number} occupational
 * @property {boolean} split_warning
 */

/**
 * @typedef {Object} SplitLaborBill
 * @property {string} unit_code
 * @property {number} insured_count
 * @property {number} emp_total
 * @property {number} unit_total
 * @property {number} unit_ex_occ_total
 * @property {number} occupational_total
 * @property {SplitLaborItem[]} items
 */

/**
 * @param {string} s
 * @param {number} max
 * @returns {string}
 */
function clip(s, max) {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 錯誤 → 400（最多列出 MAX_ERRORS 項）。
 * @param {string[]} errors
 */
function throwIfErrors(errors) {
  if (errors.length === 0) return;
  const shown = errors.slice(0, MAX_ERRORS).join('；');
  const more = errors.length > MAX_ERRORS ? `…等共 ${errors.length} 項` : '';
  throw new HttpError(400, `帳單檔案檢核未通過：${shown}${more}`);
}

/**
 * 儲存格轉 ≥0 整數（空白為 0）；格式錯誤記錄錯誤並回傳 0。
 * 接受數字或可轉為整數的字串（可含千分位逗號）。
 * @param {import('exceljs').CellValue} value
 * @param {string} where  例「第 6 列「個人負擔」」
 * @param {string[]} errors
 * @returns {number}
 */
function cellNonNegInt(value, where, errors) {
  /** @type {number} */
  let n;
  if (typeof value === 'number') {
    n = value;
  } else {
    const s = cellText(value).replace(/[,，\s]/g, '');
    if (s === '') return 0;
    if (!/^\d+(\.0+)?$/.test(s)) {
      errors.push(`${where}不是 0 以上的整數`);
      return 0;
    }
    n = Number(s);
  }
  if (!Number.isInteger(n) || n < 0) {
    errors.push(`${where}不是 0 以上的整數`);
    return 0;
  }
  if (n > MAX_AMOUNT) {
    errors.push(`${where}數值超出範圍`);
    return 0;
  }
  return n;
}

/**
 * 民國 7 碼日期（例 1150801）是否合法。
 * @param {string} s
 * @returns {{ year: number, month: number, day: number } | null}
 */
export function parseRocDate7(s) {
  const m = /^(\d{3})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/**
 * 解析並檢核勞保局被保險人名冊 xlsx（讀第 1 張工作表）。任一檢核不符 → HttpError(400)。
 * @param {Buffer} buffer
 * @param {number} year   畫面選擇的民國年
 * @param {number} month  畫面選擇的月份
 * @returns {Promise<ParsedLaborBill>}
 */
export async function parseLaborBillWorkbook(buffer, year, month) {
  const wb = await loadWorkbook(buffer);
  const sheet = wb.worksheets[0];
  if (!sheet) throw new HttpError(400, '帳單檔案沒有任何工作表');

  /** @type {string[]} */
  const errors = [];

  // ── 第 1~3 列：保險證號、保費年月（以前綴搜尋，不依賴欄位；全形或半形冒號） ──
  /** @type {string | null} */
  let unitCode = null;
  /** @type {{ year: number, month: number } | null} */
  let billMonth = null;
  let billMonthFound = false;
  for (let r = 1; r <= Math.min(META_SCAN_ROWS, sheet.rowCount); r++) {
    sheet.getRow(r).eachCell({ includeEmpty: false }, (cell) => {
      const text = cellText(cell.value).replace(/\s+/g, '');
      if (unitCode === null) {
        const m = /^保險證號[:：](.*)$/.exec(text);
        if (m) unitCode = m[1];
      }
      if (!billMonthFound && /^保費年月[:：]/.test(text)) {
        billMonthFound = true;
        const m = /^保費年月[:：](\d{1,3})年(\d{1,2})月/.exec(text);
        if (m) billMonth = { year: Number(m[1]), month: Number(m[2]) };
      }
    });
  }
  const code = /** @type {string | null} */ (unitCode);
  const bm = /** @type {{ year: number, month: number } | null} */ (billMonth);
  if (code === null || code === '') errors.push('找不到「保險證號」（第 1~3 列應有「保險證號：…」）');
  else if (code.length > 20) errors.push('「保險證號」超過 20 字');
  if (!billMonthFound) errors.push('找不到「保費年月」（第 1~3 列應有「保費年月：115年10月」）');
  else if (bm === null) errors.push('「保費年月」格式錯誤（應為例「115年10月」）');
  else if (bm.year !== year || bm.month !== month) {
    errors.push(`保費年月 ${bm.year}/${pad2(bm.month)} 與選擇的 ${year}/${pad2(month)} 不符`);
  }

  // ── 表頭：找含「身分證號」的列為第 1 列表頭，下一列為第 2 列表頭（「個人負擔」「單位負擔」） ──
  /** @type {Map<string, LaborColKey>} */
  const headerToKey = new Map();
  for (const key of /** @type {LaborColKey[]} */ (Object.keys(LABOR_COLS))) headerToKey.set(normalizeHeader(LABOR_COLS[key]), key);

  let headerRow = 0;
  for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, sheet.rowCount); r++) {
    let found = false;
    sheet.getRow(r).eachCell({ includeEmpty: false }, (cell) => {
      if (headerToKey.get(normalizeHeader(cellText(cell.value))) === 'idNumber') found = true;
    });
    if (found) {
      headerRow = r;
      break;
    }
  }
  if (headerRow === 0) {
    throw new HttpError(400, '找不到名冊表頭（需含「身分證號」），請確認檔案是否為勞保局投保單位被保險人名冊');
  }

  /** @type {Map<LaborColKey, number>} */
  const col = new Map();
  for (const r of [headerRow, headerRow + 1]) {
    sheet.getRow(r).eachCell({ includeEmpty: false }, (cell, colNo) => {
      const key = headerToKey.get(normalizeHeader(cellText(cell.value)));
      if (key !== undefined && !col.has(key)) col.set(key, colNo);
    });
  }
  const missing = /** @type {LaborColKey[]} */ (Object.keys(LABOR_COLS)).filter((k) => !col.has(k));
  if (missing.length > 0) errors.push(`缺少必要表頭：${missing.map((k) => LABOR_COLS[k]).join('、')}`);
  throwIfErrors(errors);

  /** @param {LaborColKey} key */
  const colOf = (key) => /** @type {number} */ (col.get(key));

  // ── 明細：表頭下一列（第 2 列表頭）之後起，直到「身分證號」空白的列為止 ──
  /** @type {RawLaborItem[]} */
  const items = [];
  /** @type {Map<string, number>} 身分證號 → 首次出現列號 */
  const seen = new Map();
  for (let r = headerRow + 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    /** @param {LaborColKey} key */
    const valueOf = (key) => row.getCell(colOf(key)).value;
    /** @param {LaborColKey} key */
    const textOf = (key) => cellText(valueOf(key));
    /** @param {LaborColKey} key */
    const intOf = (key) => cellNonNegInt(valueOf(key), `第 ${r} 列「${LABOR_COLS[key]}」`, errors);

    // 與 MonthlyPayroll 的 normalizeIdNumber 相同：trim + 大寫（此檔不引入模型，保持純函式）
    const idNumber = textOf('idNumber').replace(/\s+/g, '').toUpperCase();
    if (idNumber === '') break;
    if (idNumber.length > 20) {
      errors.push(`第 ${r} 列「身分證號」超過 20 字`);
    } else if (seen.has(idNumber)) {
      errors.push(`第 ${r} 列「身分證號」與第 ${seen.get(idNumber)} 列重複`);
    } else {
      seen.set(idNumber, r);
    }

    const name = textOf('name');
    if (name === '') errors.push(`第 ${r} 列「姓名」空白`);

    const changeDate = textOf('changeDate').replace(/\s+/g, '');
    if (changeDate !== '' && parseRocDate7(changeDate) === null) {
      errors.push(`第 ${r} 列「最近異動日期」不是 7 碼民國日期`);
    }

    items.push({
      row_no: r,
      seq: intOf('seq'),
      id_number: idNumber,
      insured_name: clip(name, 50),
      labor_salary: intOf('laborSalary'),
      occ_salary: intOf('occSalary'),
      change_type: clip(textOf('changeType'), 20),
      change_date: clip(changeDate, 7),
      special_status: clip(textOf('specialStatus'), 100),
      emp: intOf('emp'),
      unit: intOf('unit'),
    });
  }
  if (items.length === 0 && errors.length === 0) errors.push('名冊沒有任何資料列');

  throwIfErrors(errors);
  return { unit_code: code ?? '', year: bm ? bm.year : year, month: bm ? bm.month : month, items };
}

/**
 * 計費天數：最近異動別為「加保」且異動日期的年月＝保費年月 → 30 − 日 + 1（日 ≥ 31 視為 1 天）；其他一律 30。
 * @param {string} changeType
 * @param {string} changeDate
 * @param {number} year
 * @param {number} month
 * @returns {number}
 */
export function billingDays(changeType, changeDate, year, month) {
  if (changeType !== '加保') return 30;
  const d = parseRocDate7(changeDate);
  if (d === null || d.year !== year || d.month !== month) return 30;
  if (d.day >= 31) return 1;
  return 30 - d.day + 1;
}

/**
 * 單位負擔拆分（職災／不含職災）並計算合計。
 * occupational = round(findBracket(級距表, 災保投保薪資).labor_occupational × days ÷ 30)；
 * 級距表為空或災保投保薪資為 0 時職災為 0。
 * 不含職災 = 單位負擔 − 職災；< 0 時職災＝單位負擔、不含職災＝0、split_warning = true。
 * @param {ParsedLaborBill} parsed
 * @param {ReadonlyArray<import('../../../shared/splitCalc.js').Bracket>} sortedBrackets  已依 salary_limit 遞增排序
 * @returns {SplitLaborBill}
 */
export function splitLaborBill(parsed, sortedBrackets) {
  /** @type {SplitLaborItem[]} */
  const items = [];
  let empTotal = 0;
  let unitTotal = 0;
  let unitExOccTotal = 0;
  let occTotal = 0;
  for (const it of parsed.items) {
    const days = billingDays(it.change_type, it.change_date, parsed.year, parsed.month);
    const bracket = it.occ_salary > 0 ? findBracket(sortedBrackets, it.occ_salary) : null;
    let occupational = bracket ? Math.round((bracket.labor_occupational * days) / 30) : 0;
    let unitExOcc = it.unit - occupational;
    let splitWarning = false;
    if (unitExOcc < 0) {
      occupational = it.unit;
      unitExOcc = 0;
      splitWarning = true;
    }
    empTotal += it.emp;
    unitTotal += it.unit;
    unitExOccTotal += unitExOcc;
    occTotal += occupational;
    items.push({
      seq: it.seq,
      id_number: it.id_number,
      insured_name: it.insured_name,
      labor_salary: it.labor_salary,
      occ_salary: it.occ_salary,
      change_type: it.change_type,
      change_date: it.change_date,
      special_status: it.special_status,
      days,
      emp: it.emp,
      unit: it.unit,
      unit_ex_occ: unitExOcc,
      occupational,
      split_warning: splitWarning,
    });
  }
  return {
    unit_code: parsed.unit_code,
    insured_count: items.length,
    emp_total: empTotal,
    unit_total: unitTotal,
    unit_ex_occ_total: unitExOccTotal,
    occupational_total: occTotal,
    items,
  };
}
