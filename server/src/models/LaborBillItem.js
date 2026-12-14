// @ts-check
/**
 * 勞保帳單明細：每位被保險人一列。(bill_id, id_number) 唯一。
 * 單位負擔於匯入時拆成「不含職災」與「職災」並存入（之後修改級距表不影響已匯入帳單）。
 * 不保存出生日期、墊償提繳薪資。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} LaborBillItemAttributes
 * @property {number} id
 * @property {number} bill_id         FK → LaborBill（刪除時先刪明細）
 * @property {number} seq             序號
 * @property {string} id_number       身分證號（trim + 大寫）
 * @property {string} insured_name    姓名
 * @property {number} labor_salary    勞保投保薪資
 * @property {number} occ_salary      災保投保薪資
 * @property {string} change_type     最近異動別
 * @property {string} change_date     最近異動日期（民國 7 碼，可空）
 * @property {string} special_status  特殊身分別（可空）
 * @property {number} days            計費天數（1~30）
 * @property {number} emp             個人負擔
 * @property {number} unit            單位負擔
 * @property {number} unit_ex_occ     單位負擔（不含職災）
 * @property {number} occupational    職災保費
 * @property {boolean} split_warning  拆分時職災大於單位負擔（已改為職災＝單位負擔、不含職災＝0）
 */

/** @typedef {Omit<LaborBillItemAttributes, 'id'> & { id?: number }} LaborBillItemCreationAttributes */
/** @typedef {import('sequelize').Model<LaborBillItemAttributes, LaborBillItemCreationAttributes>} LaborBillItemInstance */

/** @type {import('sequelize').ModelStatic<LaborBillItemInstance>} */
export const LaborBillItem = sequelize.define(
  'LaborBillItem',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    bill_id: { type: DataTypes.INTEGER, allowNull: false },
    seq: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    id_number: { type: DataTypes.STRING(20), allowNull: false },
    insured_name: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
    labor_salary: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    occ_salary: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    change_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
    change_date: { type: DataTypes.STRING(7), allowNull: false, defaultValue: '' },
    special_status: { type: DataTypes.STRING(100), allowNull: false, defaultValue: '' },
    days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
    emp: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit_ex_occ: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    occupational: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    split_warning: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  },
  {
    tableName: 'labor_bill_items',
    indexes: [{ name: 'uq_labor_bill_items_bill_idno', unique: true, fields: ['bill_id', 'id_number'] }],
  },
);
