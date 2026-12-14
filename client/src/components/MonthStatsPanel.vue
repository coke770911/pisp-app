<script setup>
// @ts-check
/**
 * 月度統計報表：
 *  1. 勞健：依薪資來源統計勞保
 *  2. 勞健：依薪資來源統計健保
 *  3. 公健：依薪資來源統計健保
 * 統計邏輯在 shared/splitStats.js，與後端拆帳報表的「統計」工作表共用。
 */
import { FEE_LABELS } from '@shared/splitCalc.js';
import { formatNumber } from '../utils/format.js';

/** @typedef {import('@shared/splitStats.js').MonthStats} MonthStats */

defineProps({
  /** buildMonthStats 的結果 */
  stats: { type: /** @type {import('vue').PropType<MonthStats>} */ (Object), required: true },
  /** 該年度無級距資料（保費全為 0） */
  bracketMissing: { type: Boolean, default: false },
});
</script>

<template>
  <div class="stats-panel">
    <div v-if="bracketMissing" class="alert alert-warning">該年度沒有級距資料，保費統計皆為 0，請先匯入級距表。</div>

    <!-- 1. 勞健：勞保 -->
    <div class="card">
      <div class="card-head">
        <h3>勞健：依薪資來源統計勞保</h3>
        <span class="muted">投保別＝勞健，共 {{ formatNumber(stats.labor.people) }} 人</span>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>薪資來源</th>
              <th class="num">人次</th>
              <th class="num">薪資合計</th>
              <th class="num">{{ FEE_LABELS.labor_emp }}</th>
              <th class="num">{{ FEE_LABELS.labor_school }}</th>
              <th class="num">{{ FEE_LABELS.labor_occupational }}</th>
              <th class="num">校付勞保合計</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="stats.labor.rows.length === 0">
              <td colspan="7" class="empty-row">本月沒有勞健人員</td>
            </tr>
            <tr v-for="s in stats.labor.rows" :key="s.source_name">
              <td>{{ s.source_name }}</td>
              <td class="num">{{ formatNumber(s.count) }}</td>
              <td class="num">{{ formatNumber(s.amount) }}</td>
              <td class="num">{{ formatNumber(s.labor_emp) }}</td>
              <td class="num">{{ formatNumber(s.labor_school) }}</td>
              <td class="num">{{ formatNumber(s.labor_occupational) }}</td>
              <td class="num">{{ formatNumber(s.labor_school_total) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td>{{ stats.labor.total.source_name }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.count) }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.amount) }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.labor_emp) }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.labor_school) }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.labor_occupational) }}</td>
              <td class="num">{{ formatNumber(stats.labor.total.labor_school_total) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    <!-- 2. 勞健：健保；3. 公健：健保 -->
    <div v-for="g in [stats.labor, stats.public]" :key="g.insurance_type" class="card">
      <div class="card-head">
        <h3>{{ g.insurance_type }}：依薪資來源統計健保</h3>
        <span class="muted">投保別＝{{ g.insurance_type }}，共 {{ formatNumber(g.people) }} 人</span>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>薪資來源</th>
              <th class="num">人次</th>
              <th class="num">薪資合計</th>
              <th class="num">{{ FEE_LABELS.health_emp }}</th>
              <th class="num">{{ FEE_LABELS.health_school }}</th>
              <th class="num">健保合計</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="g.rows.length === 0">
              <td colspan="6" class="empty-row">本月沒有{{ g.insurance_type }}人員</td>
            </tr>
            <tr v-for="s in g.rows" :key="s.source_name">
              <td>{{ s.source_name }}</td>
              <td class="num">{{ formatNumber(s.count) }}</td>
              <td class="num">{{ formatNumber(s.amount) }}</td>
              <td class="num">{{ formatNumber(s.health_emp) }}</td>
              <td class="num">{{ formatNumber(s.health_school) }}</td>
              <td class="num">{{ formatNumber(s.health_total) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td>{{ g.total.source_name }}</td>
              <td class="num">{{ formatNumber(g.total.count) }}</td>
              <td class="num">{{ formatNumber(g.total.amount) }}</td>
              <td class="num">{{ formatNumber(g.total.health_emp) }}</td>
              <td class="num">{{ formatNumber(g.total.health_school) }}</td>
              <td class="num">{{ formatNumber(g.total.health_total) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.stats-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
</style>
