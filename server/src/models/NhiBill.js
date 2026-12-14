// @ts-check
/**
 * 健保帳單批次（健保局「保費計算明細表」CSV 匯入一次＝一筆）。
 * (roc_year, month, insurance_type) 唯一；同鍵重新匯入＝交易內整批覆蓋。
 * 新資料表無舊資料，唯一索引直接宣告於 define() 由 sync() 建立。
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

/**
 * @typedef {Object} NhiBillAttributes
 * @property {number} id
 * @property {number} roc_year
 * @property {number} month
 * @property {string} insurance_type    勞健 / 公健（由使用者選擇）
 * @property {string} unit_code         單位代號
 * @property {string} file_name         上傳檔名
 * @property {number} insured_count     總表：被保險人人數合計
 * @property {number} dependent_count   總表：眷屬人數合計（不含免計費眷口）
 * @property {number} emp_total         總表：本月被保險人自付保費合計
 * @property {number} unit_total        總表：本月投保單位負擔合計
 * @property {number} retro_emp_total   總表：追溯更調自付保費合計
 * @property {number} retro_unit_total  總表：追溯更調投保單位負擔合計
 * @property {number} payable_total     總表：總計本月實際應繳保費
 * @property {string} imported_by       匯入者帳號
 * @property {Date} [createdAt]
 * @property {Date} [updatedAt]
 */

/** @typedef {Omit<NhiBillAttributes, 'id'> & { id?: number }} NhiBillCreationAttributes */
/** @typedef {import('sequelize').Model<NhiBillAttributes, NhiBillCreationAttributes>} NhiBillInstance */

/** @type {import('sequelize').ModelStatic<NhiBillInstance>} */
export const NhiBill = sequelize.define(
  'NhiBill',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    roc_year: { type: DataTypes.INTEGER, allowNull: false },
    month: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1, max: 12 } },
    insurance_type: { type: DataTypes.STRING(10), allowNull: false },
    unit_code: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '' },
    file_name: { type: DataTypes.STRING(200), allowNull: false, defaultValue: '' },
    insured_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    dependent_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    emp_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unit_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    retro_emp_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    retro_unit_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    payable_total: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    imported_by: { type: DataTypes.STRING(50), allowNull: false, defaultValue: '' },
  },
  {
    tableName: 'nhi_bills',
    indexes: [{ name: 'uq_nhi_bills_year_month_type', unique: true, fields: ['roc_year', 'month', 'insurance_type'] }],
  },
);
