// @ts-check
/**
 * 勞保局「雇主提繳／個人自願提繳勞退金計算名冊檔」txt 解析、檢核與金額驗算（純函式，不存取資料庫）。
 * 錯誤與警告訊息只列列號與欄名／金額，不含身分證號或姓名。
 * 不保存第 6 欄（意義未確認）與第 16 欄（調整提繳工資時的另一工資值）。
 */
import iconv from 'iconv-lite';
import { HttpError } from '../utils/http.js';
import { parseRocDate7 } from './laborBill.js';

/** 錯誤訊息最多列出幾項 */
const MAX_ERRORS = 20;
/** 匯入回應最多附幾筆驗算警告 */
const MAX_WARNINGS = 20;
/** 每列最少欄數 */
const MIN_COLUMNS = 14;
/** 單一數值上限（避免溢位） */
const MAX_AMOUNT = 2_000_000_000;

/** @typedef {import('../models/PensionBill.js').PensionBillKind} PensionBillKind */

/**
 * 要寫入資料庫的明細列。
 * @typedef {Object} ParsedPensionItem
 * @property {string} id_number
 * @property {string} insured_name
 * @property {number} wage           月提繳工資
 * @property {number} rate_x10       提繳率 × 10
 * @property {number} amount         提繳金額（帳單實際金額）
 * @property {string} change_date    民國 7 碼或 ''
 * @property {string} change_text
 * @property {number} days           計費天數
 * @property {boolean} rule_warning  金額驗算不符
 */

/**
 * @typedef {Object} ParsedPensionBill
 * @property {PensionBillKind} kind
 * @property {string} unit_code       保險證號（第 1＋2 欄）
 * @property {number} person_count
 * @property {number} amount_total
 * @property {number} warning_count
 * @property {string[]} warnings      最多 MAX_WARNINGS 筆（只含列號與金額）
 * @property {ParsedPensionItem[]} items
 */

/**
 * 解碼：先以嚴格 UTF-8 解碼（去 BOM），失敗再以 CP950（Big5）解碼。
 * @param {Uint8Array} buf
 * @returns {string}
 */
export function decodePensionTxt(buf) {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = hasBom ? buf.subarray(3) : buf;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    // 非合法 UTF-8，改以 CP950 解碼
    return iconv.decode(Buffer.from(body), 'cp950');
  }
}

/**
 * 去除前後空白（含全形空白 U+3000）。
 * @param {string} s
 * @returns {string}
 */
function trimAll(s) {
  return s.replace(/^[\s　]+|[\s　]+$/g, '');
}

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
 * 欄位轉 ≥0 整數；格式錯誤記錄錯誤並回傳 0。
 * @param {string} s
 * @param {string} where  例「第 3 列「月提繳工資」」
 * @param {string[]} errors
 * @returns {number}
 */
function nonNegInt(s, where, errors) {
  if (!/^\d+$/.test(s)) {
    errors.push(`${where}不是 0 以上的整數`);
    return 0;
  }
  const n = Number(s);
  if (n > MAX_AMOUNT) {
    errors.push(`${where}數值超出範圍`);
    return 0;
  }
  return n;
}

/**
 * 提繳率（0~100，最多 1 位小數）→ 提繳率 × 10；格式錯誤記錄錯誤並回傳 0。
 * @param {string} s
 * @param {string} where
 * @param {string[]} errors
 * @returns {number}
 */
function rateX10(s, where, errors) {
  const m = /^(\d{1,3})(?:\.(\d))?$/.exec(s);
  if (!m) {
    errors.push(`${where}不是 0~100 的數字（最多 1 位小數）`);
    return 0;
  }
  const n = Number(m[1]) * 10 + (m[2] === undefined ? 0 : Number(m[2]));
  if (n > 1000) {
    errors.push(`${where}不是 0~100 的數字（最多 1 位小數）`);
    return 0;
  }
  return n;
}

/**
 * 計費天數：異動說明＝「提繳」且異動日期的年月＝提繳年月 → 30 − 日 + 1（日 ≥ 31 視為 1）；其他一律 30。
 * @param {string} changeText
 * @param {string} changeDate
 * @param {number} year
 * @param {number} month
 * @returns {number}
 */
export function pensionBillingDays(changeText, changeDate, year, month) {
  if (changeText !== '提繳') return 30;
  const d = parseRocDate7(changeDate);
  if (d === null || d.year !== year || d.month !== month) return 30;
  if (d.day >= 31) return 1;
  return 30 - d.day + 1;
}

/**
 * 金額驗算：round(round(工資 × 提繳率 ÷ 100) × days ÷ 30)。
 * @param {number} wage
 * @param {number} rateTimes10  提繳率 × 10
 * @param {number} days
 * @returns {number}
 */
export function expectedPensionAmount(wage, rateTimes10, days) {
  const full = Math.round((wage * rateTimes10) / 1000);
  return days === 30 ? full : Math.round((full * days) / 30);
}

/**
 * 解析並檢核勞退金計算名冊 txt；依第 4 欄自動判斷種類。任一檢核不符 → HttpError(400)。
 * 金額驗算不符不擋匯入，只標記 rule_warning 並附 warnings。
 * @param {Uint8Array} buffer
 * @param {number} year   畫面選擇的民國年
 * @param {number} month  畫面選擇的月份
 * @returns {ParsedPensionBill}
 */
export function parsePensionBillTxt(buffer, year, month) {
  const text = decodePensionTxt(buffer);
  const lines = text.split(/\r\n|\n|\r/);
  const expectedYm = `${String(year).padStart(3, '0')}${pad2(month)}`;

  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {ParsedPensionItem[]} */
  const items = [];
  /** @type {Map<string, number>} 身分證號 → 首次出現列號 */
  const seen = new Map();
  /** @type {string | null} */
  let kindCode = null;
  /** @type {string | null} */
  let unitCode = null;
  let warningCount = 0;
  let amountTotal = 0;
  let dataRows = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    if (trimAll(lines[i]) === '') continue;
    dataRows += 1;
    const cells = lines[i].split(',').map(trimAll);
    if (cells.length < MIN_COLUMNS) {
      errors.push(`第 ${lineNo} 列欄數不足（${cells.length} 欄，至少 ${MIN_COLUMNS} 欄）`);
      continue;
    }

    // 第 4 欄：類別，全部相同且為 91／92
    const code = cells[3];
    if (kindCode === null) {
      kindCode = code;
      if (code !== '91' && code !== '92') errors.push(`第 ${lineNo} 列第 4 欄類別「${clip(code, 10)}」不是 91 或 92`);
    } else if (code !== kindCode) {
      errors.push(`第 ${lineNo} 列第 4 欄類別與第一列不同`);
    }

    // 第 3 欄：提繳年月；第 11 欄（費用年月）同第 3 欄，不另檢核
    if (cells[2] !== expectedYm) {
      errors.push(`第 ${lineNo} 列提繳年月「${clip(cells[2], 10)}」與選擇的 ${year}/${pad2(month)} 不符`);
    }

    // 第 1＋2 欄：保險證號，全部相同
    const unit = `${cells[0]}${cells[1]}`.replace(/\s+/g, '');
    if (unitCode === null) {
      unitCode = unit;
      if (unit === '') errors.push(`第 ${lineNo} 列保險證號空白`);
      else if (unit.length > 20) errors.push(`第 ${lineNo} 列保險證號超過 20 字`);
    } else if (unit !== unitCode) {
      errors.push(`第 ${lineNo} 列保險證號與第一列不同`);
    }

    const name = cells[4];
    if (name === '') errors.push(`第 ${lineNo} 列「姓名」空白`);

    // 與 MonthlyPayroll 的 normalizeIdNumber 相同：trim + 大寫（此檔不引入模型，保持純函式）
    const idNumber = cells[6].replace(/[\s　]+/g, '').toUpperCase();
    if (idNumber === '') {
      errors.push(`第 ${lineNo} 列「身分證號」空白`);
    } else if (idNumber.length > 20) {
      errors.push(`第 ${lineNo} 列「身分證號」超過 20 字`);
    } else if (seen.has(idNumber)) {
      errors.push(`第 ${lineNo} 列「身分證號」與第 ${seen.get(idNumber)} 列重複`);
    } else {
      seen.set(idNumber, lineNo);
    }

    const wage = nonNegInt(cells[7], `第 ${lineNo} 列「月提繳工資」`, errors);
    const rate = rateX10(cells[8], `第 ${lineNo} 列「提繳率」`, errors);
    const amount = nonNegInt(cells[9], `第 ${lineNo} 列「提繳金額」`, errors);

    const changeDate = cells[12].replace(/\s+/g, '');
    if (changeDate !== '' && !/^\d{7}$/.test(changeDate)) {
      errors.push(`第 ${lineNo} 列「異動日期」不是 7 碼數字`);
    }
    const changeText = clip(cells[13], 20);

    const days = pensionBillingDays(changeText, changeDate, year, month);
    const expected = expectedPensionAmount(wage, rate, days);
    const ruleWarning = expected !== amount;
    if (ruleWarning) {
      warningCount += 1;
      if (warnings.length < MAX_WARNINGS) warnings.push(`第 ${lineNo} 列：帳單金額 ${amount}，驗算金額 ${expected}`);
    }
    amountTotal += amount;

    items.push({
      id_number: idNumber,
      insured_name: clip(name, 50),
      wage,
      rate_x10: rate,
      amount,
      change_date: clip(changeDate, 7),
      change_text: changeText,
      days,
      rule_warning: ruleWarning,
    });
  }
  if (dataRows === 0) errors.push('名冊檔沒有任何資料列');

  throwIfErrors(errors);
  /** @type {PensionBillKind} */
  const kind = kindCode === '91' ? 'employer' : 'voluntary';
  return {
    kind,
    unit_code: unitCode ?? '',
    person_count: items.length,
    amount_total: amountTotal,
    warning_count: warningCount,
    warnings,
    items,
  };
}
