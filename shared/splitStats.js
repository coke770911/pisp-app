// @ts-check
/**
 * 月度統計（前後端共用，純函式、無 I/O）：以 computeSplit 的結果彙總。
 *
 *  - 表 1「勞健：依薪資來源統計勞保」：只統計投保別＝勞健的人員；
 *    勞保費-自付、勞保費(不含職災)-校付、勞保費(職災)-校付、校付勞保合計。
 *  - 表 2「勞健：依薪資來源統計健保」：只統計投保別＝勞健的人員；健保費-自付、健保費-校付、健保合計。
 *  - 表 3「公健：依薪資來源統計健保」：只統計投保別＝公健的人員；健保費-自付、健保費-校付、健保合計。
 *  每張表皆含總計列。薪資來源依實際名稱分組（Step 0 歸入其基準來源名稱，與同名加項合併），
 *  金額取各步驟的拆帳差額，因此各來源加總 = 該投保別的保費總額。
 */

/** @typedef {import('./splitCalc.js').SplitResult} SplitResult */

/**
 * @typedef {Object} StatsInput
 * @property {string} insurance_type 投保別（勞健／公健）
 * @property {SplitResult} split      computeSplit 的結果
 */

/**
 * 依薪資來源的統計列
 * @typedef {Object} SourceStat
 * @property {string} source_name
 * @property {number} count               人次（該來源出現的筆數）
 * @property {number} amount              薪資合計
 * @property {number} labor_emp           勞保費-自付
 * @property {number} labor_school        勞保費(不含職災)-校付
 * @property {number} labor_occupational  勞保費(職災)-校付
 * @property {number} labor_school_total  校付勞保合計（不含職災 + 職災）
 * @property {number} health_emp          健保費-自付
 * @property {number} health_school       健保費-校付
 * @property {number} health_total        健保合計（自付 + 校付）
 */

/**
 * 單一投保別的依薪資來源統計
 * @typedef {Object} SourceGroup
 * @property {string} insurance_type 投保別
 * @property {number} people         人數
 * @property {SourceStat[]} rows     依首次出現順序
 * @property {SourceStat} total      總計列（source_name = '總計'）
 */

/**
 * @typedef {Object} MonthStats
 * @property {SourceGroup} labor   勞健人員（表 1 勞保、表 2 健保）
 * @property {SourceGroup} public  公健人員（表 3 健保）
 */

/** 總計列名稱 */
export const STATS_TOTAL_LABEL = '總計';

/**
 * @param {string} name
 * @returns {SourceStat}
 */
function emptySourceStat(name) {
  return {
    source_name: name,
    count: 0,
    amount: 0,
    labor_emp: 0,
    labor_school: 0,
    labor_occupational: 0,
    labor_school_total: 0,
    health_emp: 0,
    health_school: 0,
    health_total: 0,
  };
}

/**
 * @param {SourceStat} acc
 * @param {SourceStat} add
 */
function addSourceStat(acc, add) {
  acc.count += add.count;
  acc.amount += add.amount;
  acc.labor_emp += add.labor_emp;
  acc.labor_school += add.labor_school;
  acc.labor_occupational += add.labor_occupational;
  acc.labor_school_total += add.labor_school_total;
  acc.health_emp += add.health_emp;
  acc.health_school += add.health_school;
  acc.health_total += add.health_total;
}

/**
 * 彙總單一投保別人員的依薪資來源統計。
 * @param {ReadonlyArray<StatsInput>} entries
 * @param {string} insuranceType
 * @returns {SourceGroup}
 */
function groupBySource(entries, insuranceType) {
  /** @type {Map<string, SourceStat>} Map 保留首次出現順序 */
  const bySource = new Map();
  let people = 0;
  for (const { insurance_type, split } of entries) {
    if (insurance_type !== insuranceType) continue;
    people += 1;
    for (const s of split.steps) {
      let stat = bySource.get(s.source_name);
      if (!stat) {
        stat = emptySourceStat(s.source_name);
        bySource.set(s.source_name, stat);
      }
      const d = s.diff;
      stat.count += 1;
      stat.amount += s.amount;
      stat.labor_emp += d.labor_emp;
      stat.labor_school += d.labor_school;
      stat.labor_occupational += d.labor_occupational;
      stat.labor_school_total += d.labor_school + d.labor_occupational;
      stat.health_emp += d.health_emp;
      stat.health_school += d.health_school;
      stat.health_total += d.health_emp + d.health_school;
    }
  }
  const total = emptySourceStat(STATS_TOTAL_LABEL);
  for (const s of bySource.values()) addSourceStat(total, s);
  return { insurance_type: insuranceType, people, rows: [...bySource.values()], total };
}

/**
 * 產生月度統計。
 * @param {ReadonlyArray<StatsInput>} entries 每位人員一筆
 * @returns {MonthStats}
 */
export function buildMonthStats(entries) {
  return { labor: groupBySource(entries, '勞健'), public: groupBySource(entries, '公健') };
}
