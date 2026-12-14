// @ts-check
/**
 * 檔案上傳（multer memoryStorage，上限 10MB）：
 *  - uploadXlsx：只收 .xlsx（月度資料、級距表）
 *  - uploadCsv：只收 .csv（健保局保費計算明細表）
 *  - uploadLaborXlsx：只收 .xlsx（勞保局被保險人名冊；上傳 .xls 時提示先另存為 .xlsx）
 *  - uploadTxt：只收 .txt（勞退金計算名冊檔）
 */
import path from 'node:path';
import multer from 'multer';
import { HttpError } from '../utils/http.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * 建立單檔上傳中介層：限制副檔名、將 MulterError 轉成可公開的中文訊息，並確認確實有上傳檔案。
 * @param {string} ext  允許的副檔名（含點，小寫，例 '.xlsx'）
 * @param {Readonly<Record<string, string>>} [rejectMessages]  特定錯誤副檔名（含點，小寫）→ 自訂 400 訊息
 * @returns {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => void}
 */
function makeSingleUpload(ext, rejectMessages = {}) {
  const label = ext.slice(1);
  const multerSingle = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10 },
    // 瀏覽器以 UTF-8 送出中文檔名
    defParamCharset: 'utf8',
    fileFilter: (_req, file, cb) => {
      const actual = path.extname(file.originalname).toLowerCase();
      if (actual !== ext) {
        const custom = Object.prototype.hasOwnProperty.call(rejectMessages, actual) ? rejectMessages[actual] : undefined;
        cb(new HttpError(400, custom ?? `只接受 ${ext} 格式的檔案`));
        return;
      }
      cb(null, true);
    },
  }).single('file');

  return (req, res, next) => {
    multerSingle(req, res, (/** @type {unknown} */ err) => {
      if (err instanceof HttpError) {
        next(err);
        return;
      }
      if (err instanceof multer.MulterError) {
        next(new HttpError(400, err.code === 'LIMIT_FILE_SIZE' ? '檔案超過 10MB 上限' : '檔案上傳格式錯誤'));
        return;
      }
      if (err) {
        next(err);
        return;
      }
      if (!req.file) {
        next(new HttpError(400, `請選擇要上傳的 .${label} 檔案`));
        return;
      }
      next();
    });
  };
}

/** 只收 .xlsx */
export const uploadXlsx = makeSingleUpload('.xlsx');
/** 只收 .csv */
export const uploadCsv = makeSingleUpload('.csv');
/** 只收 .xlsx（勞保局被保險人名冊；舊版 .xls 提示先另存） */
export const uploadLaborXlsx = makeSingleUpload('.xlsx', { '.xls': '請先在 Excel 另存為 .xlsx 再上傳' });
/** 只收 .txt（勞保局雇主提繳／個人自願提繳勞退金計算名冊檔） */
export const uploadTxt = makeSingleUpload('.txt');
