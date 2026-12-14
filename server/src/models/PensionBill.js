// @ts-check
/**
 * 勞退帳單批次（勞保局「雇主提繳／個人自願提繳勞退金計算名冊檔」txt 匯入一次＝一筆）。
 * (roc_year, month, kind) 唯一；同鍵重新匯入＝交易內整批覆蓋。
 * 新資料表無舊資料，唯一索引直接宣告於 define() 由 sync() 建立。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/** 帳單種類：employer＝雇主提繳（類別 91）、voluntary＝個人自願提繳（類別 92） */
export const PENSION_BILL_KINDS = Object.freeze(/** @type {const} */ (['employer', 'voluntary']));

/** @typedef {(typeof PENSION_BILL_KINDS)[number]} PensionBillKind */

/**
 * @typedef {Object} PensionBillAttributes
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {PensionBillKind} kind        employer／voluntary
 * @property {string} unit_code            保險證號
 * @property {string} file_name            上傳檔名
 * @property {number} person_count         人數
 * @property {number} amount_total         提繳金額合計
 * @property {number} warning_count        金額驗算不符筆數
 * @property {string} imported_by          匯入者帳號
 * @property {Date} [createdAt]
 * @property {Date} [updatedAt]
 */

/** @typedef {Omit<PensionBillAttributes, 'id'> & { id?: number }} PensionBillCreationAttributes */
/** @typedef {import('sequelize').Model<PensionBillAttributes, PensionBillCreationAttributes>} PensionBillInstance */

/** @type {import('sequelize').ModelStatic<PensionBillInstance>} */
export const PensionBill = sequelize.define(
  'PensionBill',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    roc_year: { type: DataTypes.INTEGER, allowNull: false },
    month: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1, max: 12 } },
    // 不使用 ENUM：以 STRING + isIn 驗證
    kind: { type: DataTypes.STRING(10), allowNull: false, validate: { isIn: [[...PENSION_BILL_KINDS]] } },
    unit_code: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
    file_name: { type: DataTypes.STRING(200), allowNull: false, defaultValue: '' },
    person_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    amount_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    warning_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    imported_by: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
  },
  {
    tableName: 'pension_bills',
    indexes: [{ name: 'uq_pension_bills_year_month_kind', unique: true, fields: ['roc_year', 'month', 'kind'] }],
  },
);
