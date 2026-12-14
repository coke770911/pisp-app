// @ts-check
/**
 * 勞退帳單對照 API：匯入勞退金計算名冊 txt（自動判斷雇主提繳／個人自願提繳）、查詢、刪除、對照、匯出，
 * 以及依帳單套用（更新勞退自提率＋寫入勞退兩項調整）。
 * 匯入、刪除不受月份確認狀態限制（不會修改薪資資料）；套用受限制（已確認 → 409）。
 */
import { Router } from 'express';
import { UniqueConstraintError } from 'sequelize';
import { z } from 'zod';
import {
  MonthlyPayroll,
  PayrollAdjustment,
  PensionBill,
  PensionBillItem,
  normalizeIdNumber,
  sequelize,
} from '../models/index.js';
import { PENSION_BILL_KINDS } from '../models/PensionBill.js';
import { currentUser } from '../middleware/auth.js';
import { uploadTxt } from '../middleware/upload.js';
import { parsePensionBillTxt } from '../services/pensionBill.js';
import {
  PENSION_KIND_FEE_KEY,
  PENSION_KIND_LABELS,
  buildPensionCompareWorkbook,
  buildPensionComparison,
  buildPensionComparisonDetail,
  loadMonthPensionBills,
  toPensionBillSummary,
} from '../services/pensionCompare.js';
import { getMonthStatus } from '../services/payrollService.js';
import { HttpError, pad2, parseInput, sendXlsx, yearMonthSchema, yearSchema, monthSchema } from '../utils/http.js';
import { computeSplit, isValidPensionRate } from '../../../shared/splitCalc.js';

const BUSY_MESSAGE = '資料正在由其他操作處理中，請稍後重試';
const CONFIRMED_MESSAGE = '該月份已確認，無法修改；如需修改請先重新開啟';

/** @typedef {import('../models/PensionBill.js').PensionBillKind} PensionBillKind */

const deleteQuerySchema = z.object({
  year: yearSchema,
  month: monthSchema,
  kind: z.enum(PENSION_BILL_KINDS),
});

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
 * 刪除某月某種類的勞退帳單（先刪明細再刪主檔，不依賴資料庫層 CASCADE）。
 * @param {number} year
 * @param {number} month
 * @param {PensionBillKind} kind
 * @param {import('sequelize').Transaction} t
 * @returns {Promise<number>} 刪除的帳單筆數
 */
async function deletePensionBills(year, month, kind, t) {
  const rows = await PensionBill.findAll({ where: { roc_year: year, month, kind }, attributes: ['id'], transaction: t });
  for (const row of rows) {
    const id = row.get({ plain: true }).id;
    await PensionBillItem.destroy({ where: { bill_id: id }, transaction: t });
    await PensionBill.destroy({ where: { id }, transaction: t });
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

export const pensionBillsRouter = Router();

pensionBillsRouter.get('/', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await loadMonthPensionBills(year, month));
});

pensionBillsRouter.post('/import', uploadTxt, async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.body, '請指定正確的年度與月份');
  const file = /** @type {Express.Multer.File} */ (req.file);
  const parsed = parsePensionBillTxt(file.buffer, year, month);
  const importedBy = currentUser(res).account;
  const fileName = file.originalname.length > 200 ? file.originalname.slice(-200) : file.originalname;

  const created = await sequelize
    .transaction(async (t) => {
      // 同月同種類重新匯入＝整批覆蓋
      await deletePensionBills(year, month, parsed.kind, t);
      const bill = await PensionBill.create(
        {
          roc_year: year,
          month,
          kind: parsed.kind,
          unit_code: parsed.unit_code,
          file_name: fileName,
          person_count: parsed.person_count,
          amount_total: parsed.amount_total,
          warning_count: parsed.warning_count,
          imported_by: importedBy,
        },
        { transaction: t },
      );
      const billId = bill.get({ plain: true }).id;
      if (parsed.items.length > 0) {
        await PensionBillItem.bulkCreate(
          parsed.items.map((it) => ({ bill_id: billId, ...it })),
          { transaction: t },
        );
      }
      return bill;
    })
    // 併發匯入同鍵撞唯一索引 → 409
    .catch(rethrowBusy);

  res.json({ bill: toPensionBillSummary(created), warnings: parsed.warnings });
});

pensionBillsRouter.delete('/', async (req, res) => {
  const { year, month, kind } = parseInput(deleteQuerySchema, req.query, '請指定正確的年度、月份與帳單種類');
  await sequelize.transaction(async (t) => {
    const deleted = await deletePensionBills(year, month, kind, t);
    if (deleted === 0) {
      throw new HttpError(404, `${year} 年 ${pad2(month)} 月沒有${PENSION_KIND_LABELS[kind]}勞退帳單`);
    }
  });
  res.json({ ok: true });
});

pensionBillsRouter.get('/compare/export', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  const result = await buildPensionComparison(year, month);
  if (result.bills.length === 0) throw new HttpError(404, `${year} 年 ${pad2(month)} 月尚未匯入勞退帳單`);
  const bytes = await buildPensionCompareWorkbook(result);
  sendXlsx(res, `勞退帳單對照_${year}年${pad2(month)}月.xlsx`, bytes);
});

pensionBillsRouter.get('/compare', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await buildPensionComparison(year, month));
});

/**
 * 依帳單套用（同一交易內，每位對象先更新自提率再寫調整）：
 *  1. 自提帳單已匯入 → pension_rate 改為帳單提繳率（不在自提帳單 → 0）；非 0~6 整數不改（rate_skipped）；有變才更新（rate_updated）。
 *  2. 以更新比率後、未調整的 computeSplit 得到 original。
 *  3. 每個已匯入種類的 fee_key：目標＝帳單金額（不在帳單 → 0）；目標＝original → 刪除該項調整，否則寫入／取代。
 *     不動其他 fee_key 的調整。
 * 對象：未指定 id_numbers → 狀態 diff 的全部人員；指定時只處理清單中狀態為 diff、match、system_only 的人。
 * skipped：指定 id_numbers 時為清單中未套用的人數；未指定時為 0。
 */
pensionBillsRouter.post('/apply-adjustments', async (req, res) => {
  const body = parseInput(applyBodySchema, req.body, '請指定正確的年度、月份與身分證號清單');
  const { year, month } = body;
  const adjustedBy = currentUser(res).account;
  const reason = `依 ${year}/${pad2(month)} 勞退帳單`;

  const outcome = await sequelize
    .transaction(async (t) => {
      const bills = await loadMonthPensionBills(year, month, t);
      if (bills.length === 0) throw new HttpError(404, `${year} 年 ${pad2(month)} 月尚未匯入勞退帳單`);
      if ((await getMonthStatus(year, month, t)) === 'confirmed') throw new HttpError(409, CONFIRMED_MESSAGE);

      const { result, people, sortedBrackets, imported } = await buildPensionComparisonDetail(year, month, t);
      const requested = body.id_numbers === undefined ? null : new Set(body.id_numbers);
      const targets = result.rows.filter((r) =>
        requested === null
          ? r.status === 'diff'
          : requested.has(r.id_number) && (r.status === 'diff' || r.status === 'match' || r.status === 'system_only'),
      );
      /** @type {PensionBillKind[]} */
      const importedKinds = PENSION_BILL_KINDS.filter((k) => imported[k]);

      let applied = 0;
      let rateUpdated = 0;
      let rateSkipped = 0;
      for (const row of targets) {
        const sys = people.get(row.id_number);
        if (!sys) continue;
        let person = sys.payroll;

        // 1. 自提率（自提帳單已匯入才處理；bill_rate 已是「不在帳單 → 0」）
        if (imported.voluntary && row.bill_rate !== null) {
          const newRate = row.bill_rate;
          if (!isValidPensionRate(newRate)) {
            rateSkipped += 1;
          } else if (newRate !== person.pension_rate) {
            await MonthlyPayroll.update({ pension_rate: newRate }, { where: { id: person.id }, transaction: t });
            person = { ...person, pension_rate: newRate };
            rateUpdated += 1;
          }
        }

        // 2. 更新比率後、未調整的系統計算值
        const original = computeSplit({ ...person, adjustments: [] }, sortedBrackets).original;

        // 3. 只處理已匯入種類對應的 fee_key
        for (const kind of importedKinds) {
          const feeKey = PENSION_KIND_FEE_KEY[kind];
          const billAmount = kind === 'employer' ? row.bill_school : row.bill_emp;
          const target = billAmount ?? 0;
          await PayrollAdjustment.destroy({
            where: { roc_year: year, month, id_number: row.id_number, fee_key: feeKey },
            transaction: t,
          });
          if (target === original[feeKey]) continue;
          await PayrollAdjustment.create(
            {
              roc_year: year,
              month,
              id_number: row.id_number,
              fee_key: feeKey,
              amount: target,
              original: original[feeKey],
              reason,
              adjusted_by: adjustedBy,
            },
            { transaction: t },
          );
        }
        applied += 1;
      }
      const skipped = requested === null ? 0 : Math.max(0, requested.size - applied);
      return { applied, skipped, rate_updated: rateUpdated, rate_skipped: rateSkipped };
    })
    // 併發寫入撞唯一索引 → 409
    .catch(rethrowBusy);

  res.json(outcome);
});
