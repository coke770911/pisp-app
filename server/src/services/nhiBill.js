// @ts-check
/**
 * 健保局「保費計算明細表」CSV 解析與檢核（純函式，不存取資料庫）。
 * 錯誤訊息只列列號與欄名，不含身分證號或姓名。
 */
import iconv from 'iconv-lite';
import { HttpError } from '../utils/http.js';

/** 明細表頭（以名稱定位；「計費年月」出現兩次，取第 1 個） */
const DETAIL_COLS = Object.freeze({
  billMonth: '計費年月',
  unitCode: '單位代號',
  seq: '序號',
  salaryLimit: '投保金額/平均保險費',
  idNumber: '身分證號',
  changeType: '異動別',
  billingNote: '計費註記',
  emp: '本月保費(自付)',
  unit: '本月保費(單位負擔)',
  retroEmp: '追溯更調保費(自付)',
  retroUnit: '追溯更調保費(單位負擔)',
  selfTotal: '自付保費合計',
  insuredName: '被保險人姓名',
  dependentName: '眷屬姓名',
});

/** 總表表頭（以名稱定位） */
const SUMMARY_COLS = Object.freeze({
  billMonth: '計費年月',
  unitCode: '單位代號',
  insuredCount: '本月計費人數-被保險人人數合計',
  dependentCount: '本月計費人數-眷屬人數合計',
  empTotal: '本月保費-被保險人自付保費合計',
  unitTotal: '本月保費-投保單位負擔合計',
  retroEmpTotal: '追溯更調保費-自付保費合計',
  retroUnitTotal: '追溯更調保費-投保單位負擔合計',
  payableTotal: '總計本月實際應繳保費',
});

/** @typedef {keyof typeof DETAIL_COLS} DetailKey */
/** @typedef {keyof typeof SUMMARY_COLS} SummaryKey */

/** 錯誤訊息最多列出幾項 */
const MAX_ERRORS = 15;

/**
 * @typedef {Object} ParsedNhiItem
 * @property {string} id_number
 * @property {string} insured_name
 * @property {number} salary_limit
 * @property {number} emp
 * @property {number} unit
 * @property {number} dependent_count
 * @property {number} dependent_emp
 * @property {number} retro_emp
 * @property {number} retro_unit
 * @property {number} self_total
 * @property {string} billing_note
 * @property {string} change_type
 */

/**
 * @typedef {Object} ParsedNhiBill
 * @property {string} unit_code
 * @property {number} insured_count
 * @property {number} dependent_count   總表眷屬人數合計（不含免計費眷口）
 * @property {number} dependent_rows    明細眷屬列數（含免計費眷口）
 * @property {number} emp_total
 * @property {number} unit_total
 * @property {number} retro_emp_total
 * @property {number} retro_unit_total
 * @property {number} payable_total
 * @property {ParsedNhiItem[]} items
 */

/**
 * 解碼：UTF-8 BOM → UTF-8；合法 UTF-8 且含「計費年月」→ UTF-8；否則 CP950（Big5）。
 * @param {Uint8Array} buf
 * @returns {string}
 */
export function decodeNhiCsv(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    if (text.includes('計費年月')) return text;
  } catch {
    // 非合法 UTF-8，改以 CP950 解碼
  }
  return iconv.decode(Buffer.from(buf), 'cp950');
}

/**
 * 解析 CSV 文字為列陣列（支援雙引號欄位與 "" 跳脫；不支援欄位內換行以外的特殊格式）。
 * 每列回傳原始列號（1 起算）與已 trim 的欄位值。
 * @param {string} text
 * @returns {{ lineNo: number, cells: string[] }[]}
 */
export function parseCsvRows(text) {
  /** @type {{ lineNo: number, cells: string[] }[]} */
  const rows = [];
  /** @type {string[]} */
  let cells = [];
  let cell = '';
  let inQuotes = false;
  let lineNo = 1;
  let rowStart = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') lineNo += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      cells.push(cell.trim());
      rows.push({ lineNo: rowStart, cells });
      cells = [];
      cell = '';
      lineNo += 1;
      rowStart = lineNo;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || cells.length > 0) {
    cells.push(cell.trim());
    rows.push({ lineNo: rowStart, cells });
  }
  return rows;
}

/**
 * @param {string[]} cells
 * @returns {boolean}
 */
function isBlankRow(cells) {
  return cells.every((c) => c === '');
}

/**
 * 依表頭名稱定位欄位索引（同名取第 1 個）。
 * @template {string} K
 * @param {string[]} header
 * @param {Readonly<Record<K, string>>} spec
 * @param {string} tableLabel
 * @param {string[]} errors
 * @returns {Record<K, number>}
 */
function locateColumns(header, spec, tableLabel, errors) {
  /** @type {Record<string, number>} */
  const out = {};
  /** @type {string[]} */
  const missing = [];
  for (const key of /** @type {K[]} */ (Object.keys(spec))) {
    const idx = header.indexOf(spec[key]);
    if (idx < 0) missing.push(spec[key]);
    out[key] = idx;
  }
  if (missing.length > 0) errors.push(`${tableLabel}缺少必要表頭：${missing.join('、')}`);
  return /** @type {Record<K, number>} */ (out);
}

/**
 * 解析整數欄位（空白為 0）；格式錯誤記錄錯誤並回傳 0。
 * @param {string} raw
 * @param {string} where  例「第 5 列「本月保費(自付)」」
 * @param {string[]} errors
 * @returns {number}
 */
function parseIntCell(raw, where, errors) {
  const s = raw.replace(/,/g, '').trim();
  if (s === '') return 0;
  if (!/^-?\d{1,10}$/.test(s)) {
    errors.push(`${where}不是整數`);
    return 0;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || Math.abs(n) > 2_000_000_000) {
    errors.push(`${where}數值超出範圍`);
    return 0;
  }
  return n;
}

/**
 * 解析「計費年月」（例 115/10）。
 * @param {string} raw
 * @returns {{ year: number, month: number } | null}
 */
function parseBillMonth(raw) {
  const m = /^(\d{1,3})\s*\/\s*(\d{1,2})$/.exec(raw.trim());
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]) };
}

/**
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return String(n).padStart(2, '0');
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
 * 解析並檢核健保局保費計算明細表 CSV。任一檢核不符 → HttpError(400)。
 * @param {Uint8Array} buf
 * @param {number} year   畫面選擇的民國年
 * @param {number} month  畫面選擇的月份
 * @returns {ParsedNhiBill}
 */
export function parseNhiBillCsv(buf, year, month) {
  const rows = parseCsvRows(decodeNhiCsv(buf)).filter((r) => !isBlankRow(r.cells));
  if (rows.length === 0) throw new HttpError(400, '帳單檔案是空的');

  /** @type {string[]} */
  const errors = [];
  const headerRow = rows[0];
  if (!headerRow.cells.includes(DETAIL_COLS.billMonth) || !headerRow.cells.includes(DETAIL_COLS.idNumber)) {
    throw new HttpError(400, '第 1 列不是保費計算明細表的表頭（需含「計費年月」「身分證號」），請確認檔案是否為健保局保費計算明細表 CSV');
  }
  const col = locateColumns(headerRow.cells, DETAIL_COLS, '明細', errors);
  throwIfErrors(errors);

  // 第 2 個以「計費年月」開頭的表頭列＝總表表頭
  const summaryHeaderIdx = rows.findIndex((r, i) => i > 0 && r.cells[0] === SUMMARY_COLS.billMonth);
  if (summaryHeaderIdx < 0 || summaryHeaderIdx + 1 >= rows.length) {
    throw new HttpError(400, '找不到總表（明細之後應有第 2 個「計費年月」表頭列與總表數值列）');
  }
  const rawDetailRows = rows.slice(1, summaryHeaderIdx);
  const summaryHeader = rows[summaryHeaderIdx].cells;
  const summaryValues = rows[summaryHeaderIdx + 1];
  const scol = locateColumns(summaryHeader, SUMMARY_COLS, '總表', errors);
  throwIfErrors(errors);

  /** @param {{ cells: string[] }} r @param {number} idx */
  const cellAt = (r, idx) => (idx >= 0 && idx < r.cells.length ? r.cells[idx] : '');
  /** @param {{ lineNo: number, cells: string[] }} r @param {DetailKey} key */
  const intAt = (r, key) => parseIntCell(cellAt(r, col[key]), `第 ${r.lineNo} 列「${DETAIL_COLS[key]}」`, errors);
  /** @param {SummaryKey} key */
  const sumAt = (key) =>
    parseIntCell(cellAt(summaryValues, scol[key]), `總表「${SUMMARY_COLS[key]}」`, errors);

  if (rawDetailRows.length === 0) throw new HttpError(400, '帳單沒有任何明細列');

  // 眷屬歸屬規則：明細依「序號」（數值）排序後，眷屬列（被保險人姓名空白、眷屬姓名非空）
  // 歸屬到序號在它之前最近的被保險人列。檔案通常已依序號排列，但不依賴檔案順序。
  // 序號必須是正整數且不可重複，否則 400。
  /** @type {Map<number, number>} 序號 → 首次出現列號 */
  const seqSeen = new Map();
  /** @type {{ seq: number, row: { lineNo: number, cells: string[] } }[]} */
  const keyed = [];
  for (const r of rawDetailRows) {
    const raw = cellAt(r, col.seq).trim();
    if (!/^\d{1,10}$/.test(raw)) {
      errors.push(`第 ${r.lineNo} 列「${DETAIL_COLS.seq}」空白或不是數字`);
      continue;
    }
    const seq = Number(raw);
    const first = seqSeen.get(seq);
    if (first !== undefined) {
      errors.push(`第 ${r.lineNo} 列「${DETAIL_COLS.seq}」與第 ${first} 列重複`);
      continue;
    }
    seqSeen.set(seq, r.lineNo);
    keyed.push({ seq, row: r });
  }
  throwIfErrors(errors);
  const detailRows = keyed.sort((a, b) => a.seq - b.seq).map((k) => k.row);

  /** @type {ParsedNhiItem[]} */
  const items = [];
  /** @type {Map<string, number>} 身分證號 → 首次出現列號 */
  const seen = new Map();
  /** @type {Set<string>} */
  const unitCodes = new Set();
  /** @type {Set<string>} */
  const badMonthLines = new Set();
  let dependentRows = 0;
  let sumEmp = 0;
  let sumUnit = 0;
  let sumRetroEmp = 0;
  let sumRetroUnit = 0;
  /** @type {ParsedNhiItem | null} */
  let current = null;

  for (const r of detailRows) {
    // 計費年月：全部相同且等於畫面選擇的年月
    const bm = parseBillMonth(cellAt(r, col.billMonth));
    if (!bm || bm.year !== year || bm.month !== month) badMonthLines.add(String(r.lineNo));
    unitCodes.add(cellAt(r, col.unitCode));

    const emp = intAt(r, 'emp');
    const unit = intAt(r, 'unit');
    const retroEmp = intAt(r, 'retroEmp');
    const retroUnit = intAt(r, 'retroUnit');
    sumEmp += emp;
    sumUnit += unit;
    sumRetroEmp += retroEmp;
    sumRetroUnit += retroUnit;

    const insuredName = cellAt(r, col.insuredName);
    const dependentName = cellAt(r, col.dependentName);
    if (insuredName !== '') {
      // 與 MonthlyPayroll 的 normalizeIdNumber 相同：trim + 大寫（此檔不引入模型，保持純函式）
      const idNumber = cellAt(r, col.idNumber).trim().toUpperCase();
      if (idNumber === '') {
        errors.push(`第 ${r.lineNo} 列被保險人身分證號空白`);
      } else if (idNumber.length > 20) {
        errors.push(`第 ${r.lineNo} 列被保險人身分證號超過 20 字`);
      } else if (seen.has(idNumber)) {
        errors.push(`第 ${r.lineNo} 列被保險人身分證號與第 ${seen.get(idNumber)} 列重複`);
      } else {
        seen.set(idNumber, r.lineNo);
      }
      current = {
        id_number: idNumber,
        insured_name: clip(insuredName, 50),
        salary_limit: intAt(r, 'salaryLimit'),
        emp,
        unit,
        dependent_count: 0,
        dependent_emp: 0,
        retro_emp: retroEmp,
        retro_unit: retroUnit,
        self_total: intAt(r, 'selfTotal'),
        billing_note: clip(cellAt(r, col.billingNote), 50),
        change_type: clip(cellAt(r, col.changeType), 20),
      };
      items.push(current);
      continue;
    }
    if (dependentName === '') {
      errors.push(`第 ${r.lineNo} 列無法判斷為被保險人或眷屬（姓名欄皆空白）`);
      continue;
    }
    // 眷屬列：只併入金額與人數，不保存眷屬身分證號與姓名
    if (current === null) {
      errors.push(`第 ${r.lineNo} 列為眷屬，但之前沒有被保險人（第一筆明細必須是被保險人）`);
      continue;
    }
    dependentRows += 1;
    current.dependent_count += 1;
    current.dependent_emp += emp;
    current.retro_emp += retroEmp;
    current.retro_unit += retroUnit;
    if (unit !== 0) errors.push(`第 ${r.lineNo} 列眷屬的單位負擔應為 0`);
  }

  if (badMonthLines.size > 0) {
    const lines = [...badMonthLines];
    const more = lines.length > 10 ? `…等共 ${lines.length} 列` : '';
    errors.push(`明細「計費年月」與選擇的 ${year}/${pad2(month)} 不符（第 ${lines.slice(0, 10).join('、')} 列${more}）`);
  }
  if (unitCodes.size > 1) errors.push('明細「單位代號」不一致（同一檔案只能有一個投保單位）');
  const unitCode = [...unitCodes][0] ?? '';
  if (unitCode.length > 20) errors.push('「單位代號」超過 20 字');

  // 每位被保險人：自付保費合計 = 本人本月自付 + 眷屬本月自付 + 本人與眷屬追溯自付
  const selfMismatch = items.filter((it) => it.self_total !== it.emp + it.dependent_emp + it.retro_emp);
  if (selfMismatch.length > 0) {
    const lines = selfMismatch.map((it) => String(seen.get(it.id_number) ?? '?'));
    const more = lines.length > 10 ? `…等共 ${lines.length} 人` : '';
    errors.push(`被保險人「自付保費合計」不等於本人＋眷屬＋追溯自付（第 ${lines.slice(0, 10).join('、')} 列${more}）`);
  }

  // 總表
  const summaryMonth = parseBillMonth(cellAt(summaryValues, scol.billMonth));
  if (!summaryMonth || summaryMonth.year !== year || summaryMonth.month !== month) {
    errors.push(`總表「計費年月」與選擇的 ${year}/${pad2(month)} 不符`);
  }
  if (cellAt(summaryValues, scol.unitCode) !== unitCode) errors.push('總表「單位代號」與明細不符');
  const summary = {
    insured_count: sumAt('insuredCount'),
    dependent_count: sumAt('dependentCount'),
    emp_total: sumAt('empTotal'),
    unit_total: sumAt('unitTotal'),
    retro_emp_total: sumAt('retroEmpTotal'),
    retro_unit_total: sumAt('retroUnitTotal'),
    payable_total: sumAt('payableTotal'),
  };
  /** @type {[string, number, number][]} [名稱, 明細加總, 總表] */
  const checks = [
    ['被保險人人數', items.length, summary.insured_count],
    ['本月自付保費合計', sumEmp, summary.emp_total],
    ['本月單位負擔合計', sumUnit, summary.unit_total],
    ['追溯自付保費合計', sumRetroEmp, summary.retro_emp_total],
    ['追溯單位負擔合計', sumRetroUnit, summary.retro_unit_total],
  ];
  for (const [label, detail, total] of checks) {
    if (detail !== total) errors.push(`明細${label} ${detail} 與總表 ${total} 不符`);
  }

  throwIfErrors(errors);
  return { unit_code: unitCode, ...summary, dependent_rows: dependentRows, items };
}
