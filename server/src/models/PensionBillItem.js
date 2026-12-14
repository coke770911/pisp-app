// @ts-check
/**
 * 勞退帳單明細：每人一列。(bill_id, id_number) 唯一。
 * 不保存第 6 欄（意義未確認）與第 16 欄（調整提繳工資時的另一工資值）。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} PensionBillItemAttributes
 * @property {number} id
 * @property {number} bill_id         FK → PensionBill（刪除時先刪明細）
 * @property {string} id_number       身分證號（trim + 大寫）
 * @property {string} insured_name    姓名
 * @property {number} wage            月提繳工資
 * @property {number} rate_x10        提繳率 × 10（例 6.0% → 60）
 * @property {number} amount          提繳金額（帳單實際金額）
 * @property {string} change_date     異動日期（民國 7 碼，可空）
 * @property {string} change_text     異動說明（可空）
 * @property {number} days            計費天數（1~30）
 * @property {boolean} rule_warning   金額驗算不符
 */

/** @typedef {Omit<PensionBillItemAttributes, 'id'> & { id?: number }} PensionBillItemCreationAttributes */
/** @typedef {import('sequelize').Model<PensionBillItemAttributes, PensionBillItemCreationAttributes>} PensionBillItemInstance */

/** @type {import('sequelize').ModelStatic<PensionBillItemInstance>} */
export const PensionBillItem = sequelize.define(
  'PensionBillItem',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    bill_id: { type: DataTypes.INTEGER, allowNull: false },
    id_number: { type: DataTypes.STRING(20), allowNull: false },
    insured_name: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
    wage: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    rate_x10: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    amount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    change_date: { type: DataTypes.STRING(7), allowNull: false, defaultValue: '' },
    change_text: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
    days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
    rule_warning: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  },
  {
    tableName: 'pension_bill_items',
    indexes: [{ name: 'uq_pension_bill_items_bill_idno', unique: true, fields: ['bill_id', 'id_number'] }],
  },
);
