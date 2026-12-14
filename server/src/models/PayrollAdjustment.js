// @ts-check
/**
 * 人工金額調整（到職未滿一個月等）：某人某月某保費項目的「調整後最終金額」。
 * 以身分證號為鍵（不關聯 monthly_payrolls.id），因此重新匯入明細時調整會保留。
 * (roc_year, month, id_number, fee_key) 唯一；新資料表無舊資料，唯一索引直接宣告於 define() 由 sync() 建立。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} PayrollAdjustmentAttributes
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} id_number    身分證號（已正規化：trim + 大寫）
 * @property {string} fee_key      SPLIT_FEE_KEYS 之一
 * @property {number} amount       調整後最終金額（≥ 0）
 * @property {number} original     存檔當下的系統計算值（未調整，僅供參考）
 * @property {string} reason       調整原因（必填）
 * @property {string} adjusted_by  調整者帳號
 * @property {Date} [createdAt]
 * @property {Date} [updatedAt]
 */

/** @typedef {Omit<PayrollAdjustmentAttributes, 'id'> & { id?: number }} PayrollAdjustmentCreationAttributes */
/** @typedef {import('sequelize').Model<PayrollAdjustmentAttributes, PayrollAdjustmentCreationAttributes>} PayrollAdjustmentInstance */

/** @type {import('sequelize').ModelStatic<PayrollAdjustmentInstance>} */
export const PayrollAdjustment = sequelize.define(
  'PayrollAdjustment',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    roc_year: { type: DataTypes.INTEGER, allowNull: false },
    month: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1, max: 12 } },
    id_number: { type: DataTypes.STRING(20), allowNull: false },
    fee_key: { type: DataTypes.STRING(30), allowNull: false },
    amount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, validate: { min: 0 } },
    original: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    reason: { type: DataTypes.STRING(200), allowNull: false, defaultValue: '' },
    adjusted_by: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
  },
  {
    tableName: 'payroll_adjustments',
    indexes: [
      {
        name: 'uq_payroll_adjustments_year_month_idno_fee',
        unique: true,
        fields: ['roc_year', 'month', 'id_number', 'fee_key'],
      },
    ],
  },
);
