// @ts-check
/**
 * API 回應的 schema 驗證（依 docs/CONTRACT.md）。
 * 外部輸入一律先經 zod 驗證，再以明確型別使用。
 */
import { z } from 'zod';
import { baseSourceName } from '@shared/splitCalc.js';

/** 寬鬆整數：後端可能回傳數字字串，統一轉為整數 */
const int = z.coerce.number().int();

/** 錯誤回應：`{ message, code? }`（code 例：CAPTCHA_INVALID、INVALID_CREDENTIALS） */
export const ErrorBodySchema = z.object({ message: z.string(), code: z.string().optional() });

/** 系統角色 */
export const RoleSchema = z.enum(['admin', 'user']);
/** @typedef {z.infer<typeof RoleSchema>} Role */

/** 目前登入者（/api/auth/login、/api/auth/me） */
export const UserSchema = z.object({
  account: z.string(),
  displayName: z.string().nullable().optional().transform((v) => v ?? ''),
  role: RoleSchema,
});
/** @typedef {z.infer<typeof UserSchema>} User */

/** 驗證碼（/api/auth/captcha） */
export const CaptchaSchema = z.object({
  captchaId: z.string().min(1),
  image: z.string().startsWith('data:image/'),
});
/** @typedef {z.infer<typeof CaptchaSchema>} Captcha */

/** 布林：容許資料庫回傳 0/1 */
const bool = z.union([z.boolean(), z.number()]).transform((v) => Boolean(v));

/** 系統帳號（/api/users） */
export const SystemUserSchema = z.object({
  id: int,
  account: z.string(),
  display_name: z.string().nullable().optional().transform((v) => v ?? ''),
  role: RoleSchema,
  is_active: bool,
  created_by: z.string().nullable().optional().transform((v) => v ?? ''),
  last_login_at: z.string().nullable().optional().transform((v) => v ?? null),
  createdAt: z.string().nullable().optional().transform((v) => v ?? null),
});
/** @typedef {z.infer<typeof SystemUserSchema>} SystemUser */

export const SystemUserListSchema = z.array(SystemUserSchema);

export const BracketSchema = z.object({
  id: int.optional(),
  roc_year: int.optional(),
  salary_limit: int,
  labor_emp: int,
  labor_school: int,
  labor_occupational: int,
  pension_school: int,
  health_emp: int,
  health_school: int,
});
/** @typedef {z.infer<typeof BracketSchema>} BracketRow */

export const BracketListSchema = z.array(BracketSchema);
export const YearListSchema = z.array(int);

export const BracketImportResultSchema = z.object({ year: int, count: int });
/** @typedef {z.infer<typeof BracketImportResultSchema>} BracketImportResult */

export const BracketYearDeleteResultSchema = z.object({ year: int, deleted: int });
/** @typedef {z.infer<typeof BracketYearDeleteResultSchema>} BracketYearDeleteResult */

export const PayrollMonthDeleteResultSchema = z.object({ year: int, month: int, deleted: int });
/** @typedef {z.infer<typeof PayrollMonthDeleteResultSchema>} PayrollMonthDeleteResult */

export const OkResultSchema = z.object({ ok: z.boolean() }).passthrough();

export const InsuranceTypeSchema = z.enum(['勞健', '公健']);
/** @typedef {z.infer<typeof InsuranceTypeSchema>} InsuranceType */

export const PayrollStatusSchema = z.enum(['draft', 'confirmed']);
export const MonthStatusSchema = z.enum(['none', 'draft', 'confirmed']);
/** @typedef {z.infer<typeof MonthStatusSchema>} MonthStatus */

export const PayrollItemSchema = z.object({
  id: int.optional(),
  source_name: z.string(),
  amount: int,
  sort_order: int.optional(),
});
/** @typedef {z.infer<typeof PayrollItemSchema>} PayrollItem */

/** 人工金額調整（例：到職未滿一個月）；amount = 調整後最終金額，original = 存檔當下系統計算值 */
export const PayrollAdjustmentSchema = z.object({
  fee_key: z.string(),
  amount: int,
  original: int,
  reason: z.string().nullable().optional().transform((v) => v ?? ''),
  adjusted_by: z.string().nullable().optional().transform((v) => v ?? ''),
  updatedAt: z.string().nullable().optional(),
});
/** @typedef {z.infer<typeof PayrollAdjustmentSchema>} PayrollAdjustment */

export const PayrollSchema = z.object({
  id: int,
  roc_year: int,
  month: int,
  employee_no: z.string(),
  name: z.string(),
  /** 身分證號 = 人員識別鍵（後端已 trim + 大寫、不可修改）；容許舊資料缺值，前端比對時退回以職員編號配對 */
  id_number: z.string().nullable().optional(),
  birthday: z.string().nullable().optional(),
  insurance_type: InsuranceTypeSchema,
  base_salary: int,
  /** 基準（Step 0）薪資來源名稱；舊資料缺值或空白時視為「本薪」 */
  base_source_name: z
    .string()
    .nullable()
    .optional()
    .transform((v) => baseSourceName(v)),
  /** 勞退自提率（%，0~6）；舊資料缺值時視為 0（超出範圍不擋，計算時由 normalizePensionRate 視為 0） */
  pension_rate: int.default(0),
  status: PayrollStatusSchema,
  items: z.array(PayrollItemSchema),
  /** 人工金額調整（無調整為 []；舊後端缺欄位時亦視為 []） */
  adjustments: z.array(PayrollAdjustmentSchema).default([]),
});
/** @typedef {z.infer<typeof PayrollSchema>} Payroll */

export const MonthDataSchema = z.object({
  year: int,
  month: int,
  status: MonthStatusSchema,
  payrolls: z.array(PayrollSchema),
});
/** @typedef {z.infer<typeof MonthDataSchema>} MonthData */

export const PayrollImportResultSchema = z.object({
  year: int,
  month: int,
  count: int,
  laborCount: int,
  publicCount: int,
  warnings: z.array(z.string()),
});
/** @typedef {z.infer<typeof PayrollImportResultSchema>} PayrollImportResult */

export const StatusResultSchema = z.object({ status: PayrollStatusSchema });
/** @typedef {z.infer<typeof StatusResultSchema>} StatusResult */

export const CopyResultSchema = z.object({ year: int, month: int, count: int });
/** @typedef {z.infer<typeof CopyResultSchema>} CopyResult */

/* ---------- 健保帳單對照 ---------- */

/** 可為 null 的整數（缺值視為 null） */
const nullableInt = int.nullable().optional().transform((v) => v ?? null);
/** 可為 null 的字串（缺值視為空字串） */
const textOrEmpty = z.string().nullable().optional().transform((v) => v ?? '');

/** 已匯入的健保帳單摘要（不含明細） */
export const NhiBillSummarySchema = z.object({
  id: int,
  roc_year: int,
  month: int,
  insurance_type: InsuranceTypeSchema,
  unit_code: textOrEmpty,
  file_name: textOrEmpty,
  insured_count: int,
  dependent_count: int,
  emp_total: int,
  unit_total: int,
  retro_emp_total: int,
  retro_unit_total: int,
  payable_total: int,
  imported_by: textOrEmpty,
  updatedAt: z.string().nullable().optional().transform((v) => v ?? null),
});
/** @typedef {z.infer<typeof NhiBillSummarySchema>} NhiBillSummary */

export const NhiBillSummaryListSchema = z.array(NhiBillSummarySchema);

/** 對照狀態 */
export const NhiCompareStatusSchema = z.enum(['match', 'diff', 'bill_only', 'system_only', 'type_mismatch']);
/** @typedef {z.infer<typeof NhiCompareStatusSchema>} NhiCompareStatus */

/** 每人對照列（差額 = 帳單 − 系統；正＝下月補扣，負＝下月退還） */
export const NhiCompareRowSchema = z.object({
  id_number: z.string(),
  insurance_type: InsuranceTypeSchema,
  employee_no: z.string().nullable().optional().transform((v) => v ?? null),
  name: textOrEmpty,
  status: NhiCompareStatusSchema,
  sys_limit: nullableInt,
  sys_emp: int,
  sys_school: int,
  bill_limit: nullableInt,
  bill_emp: int,
  dependent_count: int,
  dependent_emp: int,
  retro_emp: int,
  bill_emp_total: int,
  bill_unit: int,
  retro_unit: int,
  bill_unit_total: int,
  billing_note: textOrEmpty,
  change_type: textOrEmpty,
  diff_emp: int,
  diff_unit: int,
});
/** @typedef {z.infer<typeof NhiCompareRowSchema>} NhiCompareRow */

/** 每個已匯入投保別的彙總 */
export const NhiCompareTotalsSchema = z.object({
  insurance_type: InsuranceTypeSchema,
  counts: z.object({
    match: int,
    diff: int,
    bill_only: int,
    system_only: int,
    type_mismatch: int,
  }),
  sys_emp: int,
  sys_school: int,
  bill_emp: int,
  dependent_emp: int,
  retro_emp: int,
  bill_emp_total: int,
  bill_unit_total: int,
  diff_emp: int,
  diff_unit: int,
  /** diff_emp > 0 加總＝下月補扣 */
  extra_charge: int,
  /** diff_emp < 0 加總取絕對值＝下月退還 */
  refund: int,
});
/** @typedef {z.infer<typeof NhiCompareTotalsSchema>} NhiCompareTotals */

/** GET /api/nhi-bills/compare */
export const NhiCompareResultSchema = z.object({
  year: int,
  month: int,
  bills: NhiBillSummaryListSchema,
  rows: z.array(NhiCompareRowSchema),
  totals: z.array(NhiCompareTotalsSchema),
});
/** @typedef {z.infer<typeof NhiCompareResultSchema>} NhiCompareResult */

/* ---------- 勞保帳單對照 ---------- */

/** 已匯入的勞保帳單摘要（不含明細）；單位負擔 = 不含職災 + 職災 */
export const LaborBillSummarySchema = z.object({
  id: int,
  roc_year: int,
  month: int,
  /** 保險證號 */
  unit_code: textOrEmpty,
  file_name: textOrEmpty,
  insured_count: int,
  emp_total: int,
  unit_total: int,
  unit_ex_occ_total: int,
  occupational_total: int,
  imported_by: textOrEmpty,
  updatedAt: z.string().nullable().optional().transform((v) => v ?? null),
});
/** @typedef {z.infer<typeof LaborBillSummarySchema>} LaborBillSummary */

/** GET /api/labor-bills：沒有帳單時為 null */
export const LaborBillSummaryOrNullSchema = LaborBillSummarySchema.nullable();

/** 勞保對照狀態（同健保） */
export const LaborCompareStatusSchema = NhiCompareStatusSchema;
/** @typedef {z.infer<typeof LaborCompareStatusSchema>} LaborCompareStatus */

/** 每人勞保對照列（差額 = 帳單 − 系統；正＝下月補扣，負＝下月退還） */
export const LaborCompareRowSchema = z.object({
  id_number: z.string(),
  employee_no: z.string().nullable().optional().transform((v) => v ?? null),
  name: textOrEmpty,
  status: LaborCompareStatusSchema,
  sys_insurance_type: InsuranceTypeSchema.nullable().optional().transform((v) => v ?? null),
  sys_limit: nullableInt,
  bill_labor_salary: nullableInt,
  bill_occ_salary: nullableInt,
  /** 系統級距與帳單勞保投保薪資不同（不影響狀態） */
  limit_mismatch: bool,
  change_type: textOrEmpty,
  /** 民國 7 碼日期，例 1150801；無則空字串 */
  change_date: textOrEmpty,
  special_status: textOrEmpty,
  /** 計費天數（1~30） */
  days: int,
  /** 單位負擔拆分職災時不足（職災 = 單位負擔、不含職災 = 0） */
  split_warning: bool,
  sys_emp: int,
  sys_school: int,
  sys_occ: int,
  bill_emp: int,
  bill_unit: int,
  bill_unit_ex_occ: int,
  bill_occupational: int,
  diff_emp: int,
  diff_school: int,
  diff_occ: int,
  /** 系統是否已有勞保三項任一調整 */
  adjusted: bool,
});
/** @typedef {z.infer<typeof LaborCompareRowSchema>} LaborCompareRow */

/** 勞保對照彙總 */
export const LaborCompareTotalsSchema = z.object({
  counts: z.object({
    match: int,
    diff: int,
    bill_only: int,
    system_only: int,
    type_mismatch: int,
  }),
  sys_emp: int,
  sys_school: int,
  sys_occ: int,
  bill_emp: int,
  bill_unit: int,
  bill_unit_ex_occ: int,
  bill_occupational: int,
  diff_emp: int,
  diff_school: int,
  diff_occ: int,
  /** diff_emp > 0 加總＝下月補扣 */
  extra_charge: int,
  /** diff_emp < 0 加總取絕對值＝下月退還 */
  refund: int,
});
/** @typedef {z.infer<typeof LaborCompareTotalsSchema>} LaborCompareTotals */

/** GET /api/labor-bills/compare（無帳單時 bill、totals 為 null，rows 為空） */
export const LaborCompareResultSchema = z.object({
  year: int,
  month: int,
  bill: LaborBillSummarySchema.nullable(),
  rows: z.array(LaborCompareRowSchema),
  totals: LaborCompareTotalsSchema.nullable(),
});
/** @typedef {z.infer<typeof LaborCompareResultSchema>} LaborCompareResult */

/** POST /api/labor-bills/apply-adjustments */
export const LaborApplyResultSchema = z.object({ applied: int, skipped: int });
/** @typedef {z.infer<typeof LaborApplyResultSchema>} LaborApplyResult */

/* ---------- 勞退帳單對照 ---------- */

/** 數字（提繳率可有小數；後端可能回傳數字字串） */
const num = z.coerce.number();
/** 可為 null 的數字 */
const nullableNum = num.nullable().optional().transform((v) => v ?? null);

/** 勞退帳單種類：employer = 雇主提繳（類別 91）、voluntary = 個人自願提繳（類別 92） */
export const PensionBillKindSchema = z.enum(['employer', 'voluntary']);
/** @typedef {z.infer<typeof PensionBillKindSchema>} PensionBillKind */

/** 已匯入的勞退帳單摘要（不含明細） */
export const PensionBillSummarySchema = z.object({
  id: int,
  roc_year: int,
  month: int,
  kind: PensionBillKindSchema,
  /** 雇主提繳／個人自願提繳 */
  kind_label: textOrEmpty,
  /** 保險證號 */
  unit_code: textOrEmpty,
  file_name: textOrEmpty,
  person_count: int,
  amount_total: int,
  /** 金額驗算不符筆數 */
  warning_count: int,
  imported_by: textOrEmpty,
  updatedAt: z.string().nullable().optional().transform((v) => v ?? null),
});
/** @typedef {z.infer<typeof PensionBillSummarySchema>} PensionBillSummary */

/** GET /api/pension-bills：該月已匯入帳單（0~2 筆） */
export const PensionBillSummaryListSchema = z.array(PensionBillSummarySchema);

/** POST /api/pension-bills/import */
export const PensionImportResultSchema = z.object({
  bill: PensionBillSummarySchema,
  /** 金額驗算不符的提示（最多 20 筆，不含個資） */
  warnings: z.array(z.string()).optional().transform((v) => v ?? []),
});
/** @typedef {z.infer<typeof PensionImportResultSchema>} PensionImportResult */

/** 勞退對照狀態（同健保） */
export const PensionCompareStatusSchema = NhiCompareStatusSchema;
/** @typedef {z.infer<typeof PensionCompareStatusSchema>} PensionCompareStatus */

/**
 * 每人勞退對照列（差額 = 帳單 − 系統；正＝下月補扣，負＝下月退還）。
 * bill_* 為 null 表示該種類帳單未匯入。
 */
export const PensionCompareRowSchema = z.object({
  id_number: z.string(),
  employee_no: z.string().nullable().optional().transform((v) => v ?? null),
  name: textOrEmpty,
  status: PensionCompareStatusSchema,
  sys_insurance_type: InsuranceTypeSchema.nullable().optional().transform((v) => v ?? null),
  sys_limit: nullableInt,
  /** 系統勞退自提率（%） */
  sys_rate: nullableNum,
  sys_school: int,
  sys_emp: int,
  /** 帳單月提繳工資（雇主帳單優先，無則自提帳單） */
  bill_wage: nullableInt,
  bill_school: nullableInt,
  /** 帳單自提率（%，例 6） */
  bill_rate: nullableNum,
  bill_emp: nullableInt,
  /** 計費天數（1~30） */
  days: nullableInt,
  change_text: textOrEmpty,
  /** 帳單金額與工資×提繳率驗算不符 */
  rule_warning: bool,
  /** 系統級距與帳單提繳工資不同 */
  limit_mismatch: bool,
  /** 系統自提率與帳單自提率不同 */
  rate_mismatch: bool,
  diff_school: int,
  diff_emp: int,
  /** 系統是否已有 pension_school／pension_emp 調整 */
  adjusted: bool,
});
/** @typedef {z.infer<typeof PensionCompareRowSchema>} PensionCompareRow */

/** 勞退對照彙總（校付差額為學校負擔，不計入補扣／退還） */
export const PensionCompareTotalsSchema = z.object({
  counts: z.object({
    match: int,
    diff: int,
    bill_only: int,
    system_only: int,
    type_mismatch: int,
  }),
  sys_school: int,
  bill_school: int,
  diff_school: int,
  sys_emp: int,
  bill_emp: int,
  diff_emp: int,
  /** diff_emp > 0 加總＝下月補扣 */
  extra_charge: int,
  /** diff_emp < 0 加總取絕對值＝下月退還 */
  refund: int,
});
/** @typedef {z.infer<typeof PensionCompareTotalsSchema>} PensionCompareTotals */

/** GET /api/pension-bills/compare（無帳單時 bills 為空、totals 為 null） */
export const PensionCompareResultSchema = z.object({
  year: int,
  month: int,
  bills: PensionBillSummaryListSchema,
  rows: z.array(PensionCompareRowSchema),
  totals: PensionCompareTotalsSchema.nullable(),
});
/** @typedef {z.infer<typeof PensionCompareResultSchema>} PensionCompareResult */

/** POST /api/pension-bills/apply-adjustments */
export const PensionApplyResultSchema = z.object({
  applied: int,
  skipped: int,
  rate_updated: int,
  rate_skipped: int,
});
/** @typedef {z.infer<typeof PensionApplyResultSchema>} PensionApplyResult */
