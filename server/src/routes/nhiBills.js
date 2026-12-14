// @ts-check
/**
 * 健保帳單對照 API：匯入健保局保費計算明細表 CSV、查詢、刪除、對照與匯出。
 * 注意路由順序：/compare/export 必須在 /compare 之前註冊（兩者路徑不同，實際不會衝突，仍依慣例排列）。
 * 匯入不受月份確認狀態限制（不會修改薪資資料）。
 */
import { Router } from 'express';
import { UniqueConstraintError } from 'sequelize';
import { z } from 'zod';
import { NhiBill, NhiBillItem, sequelize } from '../models/index.js';
import { currentUser } from '../middleware/auth.js';
import { uploadCsv } from '../middleware/upload.js';
import { parseNhiBillCsv } from '../services/nhiBill.js';
import { buildNhiCompareWorkbook, buildNhiComparison, loadMonthBills, toBillSummary } from '../services/nhiCompare.js';
import { HttpError, monthSchema, pad2, parseInput, sendXlsx, yearMonthSchema, yearSchema } from '../utils/http.js';

const BUSY_MESSAGE = '資料正在由其他操作處理中，請稍後重試';

const insuranceTypeSchema = z.union([z.literal('勞健'), z.literal('公健')]);
const importBodySchema = z.object({ year: yearSchema, month: monthSchema, insurance_type: insuranceTypeSchema });
const deleteQuerySchema = importBodySchema;

export const nhiBillsRouter = Router();

nhiBillsRouter.get('/', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await loadMonthBills(year, month));
});

nhiBillsRouter.post('/import', uploadCsv, async (req, res) => {
  const { year, month, insurance_type } = parseInput(
    importBodySchema,
    req.body,
    '請指定正確的年度、月份與投保別（勞健／公健）',
  );
  const file = /** @type {Express.Multer.File} */ (req.file);
  const parsed = parseNhiBillCsv(file.buffer, year, month);
  const importedBy = currentUser(res).account;
  const fileName = file.originalname.length > 200 ? file.originalname.slice(-200) : file.originalname;

  const created = await sequelize
    .transaction(async (t) => {
      // 同鍵重新匯入＝整批覆蓋（先刪明細再刪主檔，不依賴資料庫層 CASCADE）
      const existing = await NhiBill.findAll({ where: { roc_year: year, month, insurance_type }, attributes: ['id'], transaction: t });
      for (const row of existing) {
        const id = row.get({ plain: true }).id;
        await NhiBillItem.destroy({ where: { bill_id: id }, transaction: t });
        await NhiBill.destroy({ where: { id }, transaction: t });
      }
      const bill = await NhiBill.create(
        {
          roc_year: year,
          month,
          insurance_type,
          unit_code: parsed.unit_code,
          file_name: fileName,
          insured_count: parsed.insured_count,
          dependent_count: parsed.dependent_count,
          emp_total: parsed.emp_total,
          unit_total: parsed.unit_total,
          retro_emp_total: parsed.retro_emp_total,
          retro_unit_total: parsed.retro_unit_total,
          payable_total: parsed.payable_total,
          imported_by: importedBy,
        },
        { transaction: t },
      );
      const billId = bill.get({ plain: true }).id;
      if (parsed.items.length > 0) {
        await NhiBillItem.bulkCreate(
          parsed.items.map((it) => ({ bill_id: billId, ...it })),
          { transaction: t },
        );
      }
      return bill;
    })
    .catch((/** @type {unknown} */ err) => {
      // 併發匯入同鍵撞唯一索引 → 409
      if (err instanceof UniqueConstraintError) throw new HttpError(409, BUSY_MESSAGE);
      throw err;
    });

  res.json(toBillSummary(created));
});

nhiBillsRouter.delete('/', async (req, res) => {
  const { year, month, insurance_type } = parseInput(
    deleteQuerySchema,
    req.query,
    '請指定正確的年度、月份與投保別（勞健／公健）',
  );
  await sequelize.transaction(async (t) => {
    const rows = await NhiBill.findAll({ where: { roc_year: year, month, insurance_type }, attributes: ['id'], transaction: t });
    if (rows.length === 0) throw new HttpError(404, `${year} 年 ${pad2(month)} 月沒有${insurance_type}帳單`);
    for (const row of rows) {
      const id = row.get({ plain: true }).id;
      await NhiBillItem.destroy({ where: { bill_id: id }, transaction: t });
      await NhiBill.destroy({ where: { id }, transaction: t });
    }
  });
  res.json({ ok: true });
});

nhiBillsRouter.get('/compare/export', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  const result = await buildNhiComparison(year, month);
  if (result.bills.length === 0) throw new HttpError(404, `${year} 年 ${pad2(month)} 月尚未匯入健保帳單`);
  const bytes = await buildNhiCompareWorkbook(result);
  sendXlsx(res, `健保帳單對照_${year}年${pad2(month)}月.xlsx`, bytes);
});

nhiBillsRouter.get('/compare', async (req, res) => {
  const { year, month } = parseInput(yearMonthSchema, req.query, '請指定正確的年度與月份');
  res.json(await buildNhiComparison(year, month));
});
