// @ts-check
/**
 * 勞保帳單對照 API：匯入勞保局被保險人名冊 xlsx、查詢、刪除、對照、匯出與依帳單套用調整。
 * 匯入、刪除不受月份確認狀態限制（不會修改薪資資料）；套用調整受限制（已確認 → 409）。
 */
import { Router } from 'express';
import { Op, UniqueConstraintError } from 'sequelize';
import { z } from 'zod';
import { LaborBill, LaborBillItem, PayrollAdjustment, normalizeIdNumber, sequelize } from '../models/index.js';
import { currentUser } from '../middleware/auth.js';
import { uploadLaborXlsx } from '../middleware/upload.js';
import { loadBrackets } from './brackets.js';
import { parseLaborBillWorkbook, splitLaborBill } from '../services/laborBill.js';
import {
  LABOR_FEE_KEYS,
  buildLaborCompareWorkbook,
  buildLaborComparison,
  buildLaborComparisonDetail,
  loadMonthLaborBill,
  toLaborBillSummary,
} from '../services/laborCompare.js';
import { getMonthStatus } from '../services/payrollService.js';
import { HttpError, pad2, parseInput, sendXlsx, yearMonthSchema, yearSchema, monthSchema } from '../utils/http.js';
import { sortBrackets } from '../../../shared/splitCalc.js';

const BUSY_MESSAGE = '資料正在由其他操作處理中，請稍後重試';
const CONFIRMED_MESSAGE = '該月份已確認，無法修改；如需修改請先重新開啟';

const applyBodySchema = z.object({
  year: yearSchema,
  month: monthSchema,
  id_numbers: z
    .array(
      z
        .string()
        .transform((s) => normalizeIdNumber(s))
        .pipe(z.string().min(1).max(20)),
    )
    .max(10000)
    .optional(),
});

/**
 * 刪除某月勞保帳單（先刪明細再刪主檔，不依賴資料庫層 CASCADE）。
 * @param {number} year
 * @param {number} month
 * @param {import('sequelize').Transaction} t
 * @returns {Promise<number>} 刪除的帳單筆數
 */
async function deleteMonthLaborBills(year, month, t) {
  const rows = await LaborBill.findAll({ where: { roc_year: year, month }, attributes: ['id'], transaction: t });
  for (const row of rows) {
    const id = row.get({ plain: true }).id;
    await LaborBillItem.destroy({ where: { bill_id: id }, transaction: t });
    await LaborBill.destroy({ where: { id }, transaction: t });
  }
  return rows.length;
}

/**
 * 唯一約束衝突 → 409。
 * @param {unknown} err
 * @returns {never}
 */
function rethrowBusy(err) {
  if (err instanceof UniqueConstraintError) throw new HttpError(409, BUSY_MESSAGE);
  throw err;
}

export const laborBillsRouter = Router();

laborBillsRouter.get('/', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await loadMonthLaborBill(year, month));
});

laborBillsRouter.post('/import', uploadLaborXlsx, async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.body, '請指定正確的年度與月份');
  const file = /** @type {Express.Multer.File} */ (req.file);
  const parsed = await parseLaborBillWorkbook(file.buffer, year, month);
  // 級距表為空時職災為 0（仍可匯入）
  const split = splitLaborBill(parsed, sortBrackets(await loadBrackets(year)));
  const importedBy = currentUser(res).account;
  const fileName = file.originalname.length > 200 ? file.originalname.slice(-200) : file.originalname;

  const created = await sequelize
    .transaction(async (t) => {
      // 同月重新匯入＝整批覆蓋
      await deleteMonthLaborBills(year, month, t);
      const bill = await LaborBill.create(
        {
          roc_year: year,
          month,
          unit_code: split.unit_code,
          file_name: fileName,
          insured_count: split.insured_count,
          emp_total: split.emp_total,
          unit_total: split.unit_total,
          unit_ex_occ_total: split.unit_ex_occ_total,
          occupational_total: split.occupational_total,
          imported_by: importedBy,
        },
        { transaction: t },
      );
      const billId = bill.get({ plain: true }).id;
      if (split.items.length > 0) {
        await LaborBillItem.bulkCreate(
          split.items.map((it) => ({ bill_id: billId, ...it })),
          { transaction: t },
        );
      }
      return bill;
    })
    // 併發匯入同月撞唯一索引 → 409
    .catch(rethrowBusy);

  res.json(toLaborBillSummary(created));
});

laborBillsRouter.delete('/', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  await sequelize.transaction(async (t) => {
    const deleted = await deleteMonthLaborBills(year, month, t);
    if (deleted === 0) throw new HttpError(404, `${year} 年 ${pad2(month)} 月沒有勞保帳單`);
  });
  res.json({ ok: true });
});

laborBillsRouter.get('/compare/export', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  const result = await buildLaborComparison(year, month);
  if (result.bill === null) throw new HttpError(404, `${year} 年 ${pad2(month)} 月尚未匯入勞保帳單`);
  const bytes = await buildLaborCompareWorkbook(result);
  sendXlsx(res, `勞保帳單對照_${year}年${pad2(month)}月.xlsx`, bytes);
});

laborBillsRouter.get('/compare', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await buildLaborComparison(year, month));
});

/**
 * 依帳單套用調整：以帳單金額寫入勞保三項的 PayrollAdjustment（只取代這三項，保留此人其他項目的調整）。
 * 未指定 id_numbers → 狀態 diff 的全部人員；指定時只處理清單中狀態為 diff 或 match 的人。
 * skipped：指定 id_numbers 時為清單中未套用的人數（不符狀態或不在對照中）；未指定時為 0。
 */
laborBillsRouter.post('/apply-adjustments', async (req, res) => {
  const body = parseInput(applyBodySchema, req.body, '請指定正確的年度、月份與身分證號清單');
  const { year, month } = body;
  const adjustedBy = currentUser(res).account;
  const reason = `依 ${year}/${pad2(month)} 勞保帳單`;

  const outcome = await sequelize
    .transaction(async (t) => {
      const bill = await loadMonthLaborBill(year, month, t);
      if (!bill) throw new HttpError(404, `${year} 年 ${pad2(month)} 月尚未匯入勞保帳單`);
      if ((await getMonthStatus(year, month, t)) === 'confirmed') throw new HttpError(409, CONFIRMED_MESSAGE);

      const { result, people } = await buildLaborComparisonDetail(year, month, t);
      const requested = body.id_numbers === undefined ? null : new Set(body.id_numbers);
      const targets = result.rows.filter((r) =>
        requested === null ? r.status === 'diff' : requested.has(r.id_number) && (r.status === 'diff' || r.status === 'match'),
      );

      for (const row of targets) {
        const sys = people.get(row.id_number);
        if (!sys) continue;
        await PayrollAdjustment.destroy({
          where: { roc_year: year, month, id_number: row.id_number, fee_key: { [Op.in]: [...LABOR_FEE_KEYS] } },
          transaction: t,
        });
        /** @type {Record<(typeof LABOR_FEE_KEYS)[number], number>} */
        const amounts = {
          labor_emp: row.bill_emp,
          labor_school: row.bill_unit_ex_occ,
          labor_occupational: row.bill_occupational,
        };
        await PayrollAdjustment.bulkCreate(
          LABOR_FEE_KEYS.map((feeKey) => ({
            roc_year: year,
            month,
            id_number: row.id_number,
            fee_key: feeKey,
            amount: amounts[feeKey],
            original: sys.original[feeKey],
            reason,
            adjusted_by: adjustedBy,
          })),
          { transaction: t },
        );
      }
      const applied = targets.length;
      const skipped = requested === null ? 0 : Math.max(0, requested.size - applied);
      return { applied, skipped };
    })
    // 併發寫入撞唯一索引 → 409
    .catch(rethrowBusy);

  res.json(outcome);
});
