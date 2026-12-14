<script setup>
// @ts-check
/**
 * 勞保帳單對照：
 *  - 匯入勞保局「投保單位被保險人名冊」.xlsx（只適用勞健；同年月整批覆蓋）
 *  - 依身分證號與系統計算的勞保三項（個人負擔、不含職災、職災）逐人對照
 *  - 差額 = 帳單 − 系統；正數＝下月補扣，負數＝下月退還
 *  - 可依帳單金額寫入金額調整（全部「金額不同」或單人）
 * 對照邏輯在後端（GET /api/labor-bills/compare），見 docs/CONTRACT.md。
 */
import { ref, computed, watch } from 'vue';
import {
  fetchLaborCompare,
  importLaborBill,
  deleteLaborBill,
  downloadLaborCompareExport,
  applyLaborAdjustments,
} from '../api/index.js';
import { ApiError, errorMessage } from '../api/http.js';
import { formatNumber, formatDiff, formatRocDateTime } from '../utils/format.js';
import { askConfirm, toast } from '../stores/dialog.js';

/** @typedef {import('../api/schemas.js').LaborBillSummary} LaborBillSummary */
/** @typedef {import('../api/schemas.js').LaborCompareRow} LaborCompareRow */
/** @typedef {import('../api/schemas.js').LaborCompareTotals} LaborCompareTotals */
/** @typedef {import('../api/schemas.js').LaborCompareStatus} LaborCompareStatus */
/** @typedef {import('../api/schemas.js').LaborCompareResult} LaborCompareResult */

/** @typedef {'all' | LaborCompareStatus} StatusFilter */

/**
 * 篩選後列的合計
 * @typedef {Object} RowSums
 * @property {number} sys_emp
 * @property {number} bill_emp
 * @property {number} diff_emp
 * @property {number} sys_school
 * @property {number} bill_unit_ex_occ
 * @property {number} diff_school
 * @property {number} sys_occ
 * @property {number} bill_occupational
 * @property {number} diff_occ
 */

const props = defineProps({
  /** 民國年 */
  year: { type: Number, required: true },
  /** 月份 1~12 */
  month: { type: Number, required: true },
  /** 該月已確認（套用調整按鈕 disabled） */
  confirmed: { type: Boolean, default: false },
});

const emit = defineEmits({
  /** 已依帳單寫入金額調整（父層需重新載入薪資清單） */
  applied: () => true,
});

/** @type {Readonly<Record<LaborCompareStatus, string>>} */
const STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/** @type {Readonly<Record<LaborCompareStatus, string>>} */
const STATUS_TAG_CLASS = Object.freeze({
  match: 'tag-confirmed',
  diff: 'tag-change',
  bill_only: 'tag-warn',
  system_only: 'tag-base',
  type_mismatch: 'tag-cross',
});

/** 篩選選單順序 */
/** @type {ReadonlyArray<LaborCompareStatus>} */
const STATUS_ORDER = Object.freeze(['diff', 'bill_only', 'type_mismatch', 'system_only', 'match']);

/** 整月計費天數 */
const FULL_DAYS = 30;

const periodLabel = computed(() => `${props.year} 年 ${props.month} 月`);

/* ---------- 資料 ---------- */

/** @type {import('vue').Ref<LaborCompareResult | null>} */
const data = ref(null);
const loading = ref(false);
const loadError = ref('');
let loadSeq = 0;

/** @type {import('vue').ComputedRef<LaborBillSummary | null>} */
const bill = computed(() => (data.value ? data.value.bill : null));
/** @type {import('vue').ComputedRef<LaborCompareRow[]>} */
const allRows = computed(() => (data.value ? data.value.rows : []));
/** @type {import('vue').ComputedRef<LaborCompareTotals | null>} */
const totals = computed(() => (data.value ? data.value.totals : null));
const hasBill = computed(() => bill.value !== null);

/** @returns {Promise<void>} */
async function load() {
  const seq = ++loadSeq;
  const y = props.year;
  const m = props.month;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await fetchLaborCompare(y, m);
    if (seq !== loadSeq) return;
    data.value = res;
  } catch (err) {
    if (seq !== loadSeq) return;
    data.value = null;
    loadError.value = errorMessage(err);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

/* ---------- 匯入／刪除／下載 ---------- */

/** @type {import('vue').Ref<File | null>} */
const uploadFile = ref(null);
/** @type {import('vue').Ref<HTMLInputElement | null>} */
const fileInput = ref(null);
const importing = ref(false);
/** 匯入檢核失敗訊息（可能多行） */
const importError = ref('');
const deleting = ref(false);
const downloading = ref(false);
/** 套用中的對象：'all' = 全部金額不同；字串 = 單人身分證號；null = 未套用 */
/** @type {import('vue').Ref<string | null>} */
const applyingKey = ref(null);

const applying = computed(() => applyingKey.value !== null);
const busy = computed(() => importing.value || deleting.value || applying.value);

/**
 * @param {Event} e
 * @returns {void}
 */
function onFileChange(e) {
  const input = /** @type {HTMLInputElement} */ (e.target);
  uploadFile.value = input.files && input.files.length > 0 ? input.files[0] : null;
  importError.value = '';
}

/** @returns {void} */
function resetFile() {
  uploadFile.value = null;
  if (fileInput.value) fileInput.value.value = '';
}

/** @returns {Promise<void>} */
async function onImport() {
  if (importing.value || busy.value) return;
  const file = uploadFile.value;
  if (!file) {
    toast('請先選擇勞保名冊 .xlsx 檔', 'warning');
    return;
  }
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    importError.value = '只接受 .xlsx：請先在 Excel 將勞保局名冊（.xls）另存為 .xlsx 再上傳';
    return;
  }
  const y = props.year;
  const m = props.month;
  const existing = bill.value;
  if (existing) {
    const ok = await askConfirm({
      title: '覆蓋勞保帳單',
      message: `${periodLabel.value} 已匯入勞保帳單「${existing.file_name}」（被保險人 ${formatNumber(existing.insured_count)} 人），匯入「${file.name}」將整批覆蓋，確定繼續？`,
      confirmText: '覆蓋匯入',
      danger: true,
    });
    if (!ok) return;
  }
  if (importing.value || busy.value) return;
  importing.value = true;
  importError.value = '';
  try {
    const res = await importLaborBill(y, m, file);
    toast(`已匯入勞保帳單：被保險人 ${formatNumber(res.insured_count)} 人`, 'success');
    resetFile();
    await load();
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      importError.value = errorMessage(err);
    } else {
      toast(errorMessage(err), 'error');
    }
  } finally {
    importing.value = false;
  }
}

/** @returns {Promise<void>} */
async function onDeleteBill() {
  if (deleting.value || busy.value) return;
  const b = bill.value;
  if (!b) return;
  const ok = await askConfirm({
    title: '刪除勞保帳單',
    message: `確定刪除 ${periodLabel.value} 勞保帳單「${b.file_name}」？刪除後不再對照（不影響薪資資料與已套用的金額調整）。`,
    confirmText: '刪除',
    danger: true,
  });
  if (!ok) return;
  if (deleting.value || busy.value) return;
  deleting.value = true;
  try {
    await deleteLaborBill(props.year, props.month);
    toast('已刪除勞保帳單', 'success');
    await load();
  } catch (err) {
    toast(errorMessage(err), 'error');
  } finally {
    deleting.value = false;
  }
}

/** @returns {Promise<void>} */
async function onDownload() {
  if (downloading.value) return;
  downloading.value = true;
  try {
    const name = await downloadLaborCompareExport(props.year, props.month);
    toast(`已下載 ${name}`, 'success');
  } catch (err) {
    toast(err instanceof ApiError && err.status === 404 ? `${periodLabel.value} 尚未匯入勞保帳單` : errorMessage(err), 'error');
  } finally {
    downloading.value = false;
  }
}

/* ---------- 依帳單套用調整 ---------- */

/**
 * 可單人套用：金額不同或相符者。
 * @param {LaborCompareRow} r
 * @returns {boolean}
 */
function canApplyRow(r) {
  return r.status === 'diff' || r.status === 'match';
}

const diffCount = computed(() => (totals.value ? totals.value.counts.diff : 0));

/**
 * 套用調整。
 * @param {LaborCompareRow | null} row null = 全部「金額不同」
 * @returns {Promise<void>}
 */
async function onApply(row) {
  if (applying.value || busy.value || props.confirmed) return;
  if (row !== null && !canApplyRow(row)) return;
  if (row === null && diffCount.value === 0) {
    toast('沒有「金額不同」的人員需要套用', 'warning');
    return;
  }
  const target =
    row === null
      ? `全部「金額不同」的 ${formatNumber(diffCount.value)} 人`
      : `${row.employee_no ?? ''} ${row.name}（${row.id_number}）`;
  const ok = await askConfirm({
    title: '依帳單套用調整',
    message:
      `將以 ${periodLabel.value} 勞保帳單金額，為${target}寫入金額調整：` +
      '勞保費-自付＝帳單個人負擔、勞保費(不含職災)-校付＝帳單不含職災、勞保費(職災)-校付＝帳單職災。' +
      '會覆蓋原有的勞保三項調整（其他項目的調整保留），確定繼續？',
    confirmText: '套用調整',
  });
  if (!ok) return;
  if (applying.value || busy.value || props.confirmed) return;
  applyingKey.value = row === null ? 'all' : row.id_number;
  try {
    const res = await applyLaborAdjustments(props.year, props.month, row === null ? undefined : [row.id_number]);
    toast(
      res.skipped > 0
        ? `已套用 ${formatNumber(res.applied)} 人的勞保調整（略過 ${formatNumber(res.skipped)} 人）`
        : `已套用 ${formatNumber(res.applied)} 人的勞保調整`,
      'success',
    );
    emit('applied');
    await load();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      toast(`${periodLabel.value} 已確認，無法套用調整`, 'error');
    } else if (err instanceof ApiError && err.status === 404) {
      toast(`${periodLabel.value} 尚未匯入勞保帳單`, 'error');
      await load();
    } else {
      toast(errorMessage(err), 'error');
    }
  } finally {
    applyingKey.value = null;
  }
}

/* ---------- 篩選 ---------- */

/** @type {import('vue').Ref<StatusFilter>} */
const statusFilter = ref('all');
const search = ref('');

/** @type {import('vue').ComputedRef<LaborCompareRow[]>} */
const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase();
  return allRows.value.filter((r) => {
    if (statusFilter.value !== 'all' && r.status !== statusFilter.value) return false;
    if (
      q !== '' &&
      !(r.employee_no ?? '').toLowerCase().includes(q) &&
      !r.name.toLowerCase().includes(q) &&
      !r.id_number.toLowerCase().includes(q)
    )
      return false;
    return true;
  });
});

/** @type {import('vue').ComputedRef<RowSums>} */
const filteredSums = computed(() => {
  /** @type {RowSums} */
  const s = {
    sys_emp: 0,
    bill_emp: 0,
    diff_emp: 0,
    sys_school: 0,
    bill_unit_ex_occ: 0,
    diff_school: 0,
    sys_occ: 0,
    bill_occupational: 0,
    diff_occ: 0,
  };
  for (const r of filteredRows.value) {
    s.sys_emp += r.sys_emp;
    s.bill_emp += r.bill_emp;
    s.diff_emp += r.diff_emp;
    s.sys_school += r.sys_school;
    s.bill_unit_ex_occ += r.bill_unit_ex_occ;
    s.diff_school += r.diff_school;
    s.sys_occ += r.sys_occ;
    s.bill_occupational += r.bill_occupational;
    s.diff_occ += r.diff_occ;
  }
  return s;
});

/* ---------- 顯示輔助 ---------- */

/**
 * 差額顏色：正＝補扣（紅）、負＝退還（綠）、0＝淡灰。
 * @param {number} n
 * @returns {string}
 */
function diffClass(n) {
  if (n > 0) return 'diff-pos';
  if (n < 0) return 'diff-neg';
  return 'diff-zero';
}

/**
 * @param {number | null} n
 * @returns {string}
 */
function formatLimit(n) {
  return n === null ? '—' : formatNumber(n);
}

/**
 * 民國 7 碼日期 → 115/08/01；格式不符原樣顯示，空白顯示 —。
 * @param {string} s
 * @returns {string}
 */
function formatRoc7(s) {
  const t = s.trim();
  if (t === '') return '—';
  if (!/^\d{7}$/.test(t)) return t;
  return `${t.slice(0, 3)}/${t.slice(3, 5)}/${t.slice(5, 7)}`;
}

/**
 * @param {LaborCompareTotals} t
 * @returns {number}
 */
function totalCount(t) {
  const c = t.counts;
  return c.match + c.diff + c.bill_only + c.system_only + c.type_mismatch;
}

/** 明細表欄數（空白列 colspan） */
const COLUMN_COUNT = 19;

/* ---------- 載入時機：掛載時與年月變更時 ---------- */
watch(
  () => [props.year, props.month],
  () => {
    importError.value = '';
    void load();
  },
  { immediate: true },
);
</script>

<template>
  <div class="labor-panel">
    <!-- 匯入 -->
    <div class="card">
      <div class="card-head">
        <h3>匯入勞保帳單（{{ periodLabel }}）</h3>
        <button type="button" class="btn btn-sm btn-ghost" :disabled="loading" @click="load">重新整理</button>
      </div>
      <form class="labor-upload" @submit.prevent="onImport">
        <input
          ref="fileInput"
          type="file"
          class="input labor-file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          aria-label="勞保名冊 xlsx 檔"
          :disabled="busy"
          @change="onFileChange"
        />
        <button type="submit" class="btn btn-primary" :disabled="busy || !uploadFile">
          {{ importing ? '匯入中…' : '匯入帳單' }}
        </button>
        <span v-if="hasBill" class="muted">本月已有帳單，匯入將整批覆蓋</span>
      </form>
      <p class="labor-hint">勞保局下載的名冊為 .xls，請先在 Excel 另存為 .xlsx 再上傳</p>
      <div v-if="importError" class="alert alert-error alert-pre labor-import-error">
        <div class="alert-head">
          <strong>匯入失敗，未寫入任何資料</strong>
          <button type="button" class="btn btn-ghost btn-sm" @click="importError = ''">關閉</button>
        </div>
        <div>{{ importError }}</div>
      </div>
    </div>

    <div v-if="loadError" class="alert alert-error">{{ loadError }}</div>
    <div v-if="loading" class="muted loading-line">載入中…</div>

    <!-- 尚未匯入 -->
    <div v-if="!loading && !loadError && !hasBill" class="card labor-empty">
      <h3>{{ periodLabel }} 尚未匯入勞保帳單</h3>
      <p class="muted">
        請上傳勞保局「投保單位被保險人名冊」（另存為 .xlsx）。只對照<strong>勞健</strong>人員的勞保三項（個人負擔、不含職災、職災）；
        系統會依<strong>身分證號</strong>逐人對照，算出差額：
        差額＝帳單 − 系統；<span class="diff-pos">正數＝下月補扣</span>、<span class="diff-neg">負數＝下月退還</span>。
      </p>
      <p class="muted">帳單的單位負擔會在匯入時依災保投保薪資與計費天數拆成「不含職災」與「職災」；同年月重新匯入會整批覆蓋。</p>
    </div>

    <template v-if="bill">
      <!-- 已匯入帳單 -->
      <div class="card">
        <div class="card-head">
          <h3>已匯入帳單</h3>
          <div class="labor-actions">
            <button type="button" class="btn btn-sm" :disabled="downloading" @click="onDownload">
              {{ downloading ? '下載中…' : '下載對照表 xlsx' }}
            </button>
            <button type="button" class="btn btn-sm btn-danger-outline" :disabled="busy" @click="onDeleteBill">
              {{ deleting ? '刪除中…' : '刪除帳單' }}
            </button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>保險證號</th>
                <th>檔名</th>
                <th class="num">被保險人數</th>
                <th class="num">個人負擔合計</th>
                <th class="num">單位負擔合計（不含職災＋職災）</th>
                <th>匯入者／時間</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="mono">{{ bill.unit_code }}</td>
                <td>{{ bill.file_name }}</td>
                <td class="num">{{ formatNumber(bill.insured_count) }}</td>
                <td class="num">{{ formatNumber(bill.emp_total) }}</td>
                <td class="num nowrap">
                  <strong>{{ formatNumber(bill.unit_total) }}</strong>
                  ＝ {{ formatNumber(bill.unit_ex_occ_total) }}＋{{ formatNumber(bill.occupational_total) }}
                </td>
                <td class="nowrap">{{ bill.imported_by || '—' }}／{{ formatRocDateTime(bill.updatedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 彙總 -->
      <div v-if="totals" class="card">
        <div class="card-head">
          <h3>對照彙總</h3>
          <div class="labor-actions">
            <span class="muted">共 {{ formatNumber(totalCount(totals)) }} 人</span>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              :disabled="busy || confirmed || diffCount === 0"
              :title="confirmed ? '已確認的月份不可套用調整' : ''"
              @click="onApply(null)"
            >
              {{ applyingKey === 'all' ? '套用中…' : `依帳單套用調整（全部金額不同 ${formatNumber(diffCount)} 人）` }}
            </button>
          </div>
        </div>
        <div class="labor-counts">
          <span v-for="s in STATUS_ORDER" :key="s" class="tag" :class="STATUS_TAG_CLASS[s]">
            {{ STATUS_LABELS[s] }} {{ formatNumber(totals.counts[s]) }}
          </span>
        </div>
        <div class="labor-total-grid">
          <div>
            <div class="summary-label">個人負擔差額（系統 {{ formatNumber(totals.sys_emp) }}／帳單 {{ formatNumber(totals.bill_emp) }}）</div>
            <div class="labor-total-num" :class="diffClass(totals.diff_emp)">{{ formatDiff(totals.diff_emp) }}</div>
          </div>
          <div>
            <div class="summary-label">
              不含職災差額（系統 {{ formatNumber(totals.sys_school) }}／帳單 {{ formatNumber(totals.bill_unit_ex_occ) }}）
            </div>
            <div class="labor-total-num" :class="diffClass(totals.diff_school)">{{ formatDiff(totals.diff_school) }}</div>
          </div>
          <div>
            <div class="summary-label">
              職災差額（系統 {{ formatNumber(totals.sys_occ) }}／帳單 {{ formatNumber(totals.bill_occupational) }}）
            </div>
            <div class="labor-total-num" :class="diffClass(totals.diff_occ)">{{ formatDiff(totals.diff_occ) }}</div>
          </div>
          <div>
            <div class="summary-label">下月補扣合計</div>
            <div class="labor-total-num diff-pos">{{ formatNumber(totals.extra_charge) }}</div>
          </div>
          <div>
            <div class="summary-label">下月退還合計</div>
            <div class="labor-total-num diff-neg">{{ formatNumber(totals.refund) }}</div>
          </div>
        </div>
      </div>

      <div v-if="confirmed" class="alert alert-info">{{ periodLabel }} 已確認，無法依帳單套用調整；如需調整請先「重新開啟編輯」。</div>

      <!-- 篩選 -->
      <div class="filter-bar">
        <input v-model="search" class="input input-search" placeholder="搜尋職員編號、姓名或身分證號" aria-label="搜尋" />
        <select v-model="statusFilter" class="input input-select" aria-label="狀態篩選">
          <option value="all">全部狀態</option>
          <option v-for="s in STATUS_ORDER" :key="s" :value="s">{{ STATUS_LABELS[s] }}</option>
        </select>
        <span class="muted">顯示 {{ filteredRows.length }}／{{ allRows.length }} 人</span>
        <span class="muted">差額＝帳單 − 系統：<span class="diff-pos">正數＝下月補扣</span>、<span class="diff-neg">負數＝下月退還</span></span>
      </div>

      <!-- 對照表 -->
      <div class="card">
        <div class="table-wrap">
          <table class="table table-hover table-compact">
            <thead>
              <tr>
                <th rowspan="2">狀態</th>
                <th rowspan="2">職員編號</th>
                <th rowspan="2">姓名</th>
                <th rowspan="2">身分證號</th>
                <th rowspan="2" class="num">級距（系統→帳單）</th>
                <th rowspan="2" class="num">災保投保薪資</th>
                <th rowspan="2">異動別／日期</th>
                <th rowspan="2" class="num">計費天數</th>
                <th rowspan="2">特殊身分別</th>
                <th colspan="3" class="labor-group">個人負擔</th>
                <th colspan="3" class="labor-group">不含職災（校付）</th>
                <th colspan="3" class="labor-group">職災（校付）</th>
                <th rowspan="2">操作</th>
              </tr>
              <tr>
                <th class="num">系統</th>
                <th class="num">帳單</th>
                <th class="num">差額</th>
                <th class="num">系統</th>
                <th class="num">帳單</th>
                <th class="num">差額</th>
                <th class="num">系統</th>
                <th class="num">帳單</th>
                <th class="num">差額</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredRows.length === 0">
                <td :colspan="COLUMN_COUNT" class="empty-row">沒有符合條件的人員</td>
              </tr>
              <tr v-for="r in filteredRows" :key="r.id_number">
                <td class="nowrap">
                  <span class="tag" :class="STATUS_TAG_CLASS[r.status]">{{ STATUS_LABELS[r.status] }}</span>
                  <span v-if="r.adjusted" class="tag tag-adjusted" title="系統已有勞保三項的金額調整">已調整</span>
                  <span
                    v-if="r.split_warning"
                    class="tag tag-warn"
                    title="單位負擔不足以拆出職災保費：職災＝單位負擔、不含職災＝0，請人工確認"
                  >
                    ⚠ 拆分
                  </span>
                </td>
                <td class="mono">{{ r.employee_no ?? '—' }}</td>
                <td class="nowrap">{{ r.name }}</td>
                <td class="mono">{{ r.id_number }}</td>
                <td
                  class="num nowrap"
                  :class="{ 'cell-mismatch': r.limit_mismatch }"
                  :title="r.limit_mismatch ? '系統級距與帳單勞保投保薪資不同' : ''"
                >
                  {{ formatLimit(r.sys_limit) }} → {{ formatLimit(r.bill_labor_salary) }}
                </td>
                <td class="num">{{ formatLimit(r.bill_occ_salary) }}</td>
                <td class="nowrap">
                  {{ r.change_type || '—' }}<span v-if="r.change_date" class="muted">／{{ formatRoc7(r.change_date) }}</span>
                </td>
                <td class="num" :class="{ 'cell-mismatch': r.days < FULL_DAYS }">{{ formatNumber(r.days) }}</td>
                <td class="labor-special" :title="r.special_status">{{ r.special_status || '—' }}</td>
                <td class="num">{{ formatNumber(r.sys_emp) }}</td>
                <td class="num">{{ formatNumber(r.bill_emp) }}</td>
                <td class="num strong" :class="diffClass(r.diff_emp)">{{ formatDiff(r.diff_emp) }}</td>
                <td class="num">{{ formatNumber(r.sys_school) }}</td>
                <td class="num">{{ formatNumber(r.bill_unit_ex_occ) }}</td>
                <td class="num" :class="diffClass(r.diff_school)">{{ formatDiff(r.diff_school) }}</td>
                <td class="num">{{ formatNumber(r.sys_occ) }}</td>
                <td class="num">{{ formatNumber(r.bill_occupational) }}</td>
                <td class="num" :class="diffClass(r.diff_occ)">{{ formatDiff(r.diff_occ) }}</td>
                <td class="nowrap">
                  <button
                    v-if="canApplyRow(r)"
                    type="button"
                    class="btn btn-sm"
                    :disabled="busy || confirmed"
                    :title="confirmed ? '已確認的月份不可套用調整' : '以帳單金額寫入此人勞保三項調整'"
                    @click="onApply(r)"
                  >
                    {{ applyingKey === r.id_number ? '套用中…' : '套用' }}
                  </button>
                </td>
              </tr>
            </tbody>
            <tfoot v-if="filteredRows.length > 0">
              <tr>
                <td colspan="9">篩選合計（{{ filteredRows.length }} 人）</td>
                <td class="num">{{ formatNumber(filteredSums.sys_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_emp) }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_emp)">{{ formatDiff(filteredSums.diff_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.sys_school) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_unit_ex_occ) }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_school)">{{ formatDiff(filteredSums.diff_school) }}</td>
                <td class="num">{{ formatNumber(filteredSums.sys_occ) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_occupational) }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_occ)">{{ formatDiff(filteredSums.diff_occ) }}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.labor-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.labor-upload {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 16px 4px;
}

.labor-file {
  max-width: 320px;
}

.labor-hint {
  margin: 0 16px 12px;
  font-size: 13px;
  color: var(--c-warning);
}

.labor-import-error {
  margin: 0 16px 12px;
}

.labor-empty {
  padding: 16px 20px;
}

.labor-empty h3 {
  margin: 0 0 8px;
}

.labor-empty p {
  margin: 6px 0;
  line-height: 1.7;
}

.labor-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.labor-counts {
  padding: 10px 16px 0;
}

.labor-total-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px 16px;
  padding: 10px 16px 14px;
}

.labor-total-num {
  font-size: 18px;
  font-weight: 600;
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
}

.labor-group {
  text-align: center;
}

.labor-special {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
