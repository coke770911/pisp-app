// @ts-check
/**
 * 健保帳單明細：每位被保險人一列（眷屬金額與人數併入被保險人，不保存眷屬身分證號與姓名）。
 * (bill_id, id_number) 唯一。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} NhiBillItemAttributes
 * @property {number} id
 * @property {number} bill_id          FK → NhiBill（刪除連動）
 * @property {string} id_number        被保險人身分證號（trim + 大寫）
 * @property {string} insured_name     被保險人姓名（供「帳單有、系統無」辨識）
 * @property {number} salary_limit     投保金額
 * @property {number} emp              本人本月自付
 * @property {number} unit             本人本月單位負擔
 * @property {number} dependent_count  眷屬列數（含免計費眷口）
 * @property {number} dependent_emp    眷屬本月自付合計
 * @property {number} retro_emp        本人＋眷屬追溯自付
 * @property {number} retro_unit       本人＋眷屬追溯單位負擔
 * @property {number} self_total       自付保費合計
 * @property {string} billing_note     計費註記（例「身心輕度」）
 * @property {string} change_type      異動別
 */

/** @typedef {Omit<NhiBillItemAttributes, 'id'> & { id?: number }} NhiBillItemCreationAttributes */
/** @typedef {import('sequelize').Model<NhiBillItemAttributes, NhiBillItemCreationAttributes>} NhiBillItemInstance */

/** @type {import('sequelize').ModelStatic<NhiBillItemInstance>} */
export const NhiBillItem = sequelize.define(
  'NhiBillItem',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    bill_id: { type: DataTypes.INTEGER, allowNull: false },
    id_number: { type: DataTypes.STRING(20), allowNull: false },
    insured_name: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
    salary_limit: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    emp: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    dependent_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    dependent_emp: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    retro_emp: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    retro_unit: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    self_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    billing_note: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
    change_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
  },
  {
    tableName: 'nhi_bill_items',
    indexes: [{ name: 'uq_nhi_bill_items_bill_idno', unique: true, fields: ['bill_id', 'id_number'] }],
  },
);
