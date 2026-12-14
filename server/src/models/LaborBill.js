// @ts-check
/**
 * 勞保帳單批次（勞保局「投保單位被保險人名冊」xlsx 匯入一次＝一筆）。
 * (roc_year, month) 唯一；同月重新匯入＝交易內整批覆蓋。
 * 新資料表無舊資料，唯一索引直接宣告於 define() 由 sync() 建立。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} LaborBillAttributes
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} unit_code           保險證號
 * @property {string} file_name           上傳檔名
 * @property {number} insured_count       被保險人人數
 * @property {number} emp_total           個人負擔合計
 * @property {number} unit_total          單位負擔合計
 * @property {number} unit_ex_occ_total   單位負擔（不含職災）合計
 * @property {number} occupational_total  職災保費合計
 * @property {string} imported_by         匯入者帳號
 * @property {Date} [createdAt]
 * @property {Date} [updatedAt]
 */

/** @typedef {Omit<LaborBillAttributes, 'id'> & { id?: number }} LaborBillCreationAttributes */
/** @typedef {import('sequelize').Model<LaborBillAttributes, LaborBillCreationAttributes>} LaborBillInstance */

/** @type {import('sequelize').ModelStatic<LaborBillInstance>} */
export const LaborBill = sequelize.define(
  'LaborBill',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    roc_year: { type: DataTypes.INTEGER, allowNull: false },
    month: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1, max: 12 } },
    unit_code: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
    file_name: { type: DataTypes.STRING(200), allowNull: false, defaultValue: '' },
    insured_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    emp_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit_ex_occ_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    occupational_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    imported_by: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
  },
  {
    tableName: 'labor_bills',
    indexes: [{ name: 'uq_labor_bills_year_month', unique: true, fields: ['roc_year', 'month'] }],
  },
);
