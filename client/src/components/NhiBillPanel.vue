<script setup>
// @ts-check
/**
 * 健保帳單對照：
 *  - 匯入健保局「保費計算明細表」CSV（依投保別，同月同投保別整批覆蓋）
 *  - 依身分證號與系統計算的健保費逐人對照
 *  - 差額 = 帳單 − 系統；正數＝下月補扣，負數＝下月退還
 * 對照邏輯在後端（GET /api/nhi-bills/compare），見 docs/CONTRACT.md。
 */
import { ref, computed, watch } from 'vue';
import {
  fetchNhiCompare,
  importNhiBill,
  deleteNhiBill,
  downloadNhiCompareExport,
} from '../api/index.js';
import { ApiError, errorMessage } from '../api/http.js';
import { formatNumber, formatDiff, formatRocDateTime } from '../utils/format.js';
import { askConfirm, toast } from '../stores/dialog.js';

/** @typedef {import('../api/schemas.js').InsuranceType} InsuranceType */
/** @typedef {import('../api/schemas.js').NhiBillSummary} NhiBillSummary */
/** @typedef {import('../api/schemas.js').NhiCompareRow} NhiCompareRow */
/** @typedef {import('../api/schemas.js').NhiCompareTotals} NhiCompareTotals */
/** @typedef {import('../api/schemas.js').NhiCompareStatus} NhiCompareStatus */
/** @typedef {import('../api/schemas.js').NhiCompareResult} NhiCompareResult */

/** @typedef {'all' | NhiCompareStatus} StatusFilter */
/** @typedef {'all' | InsuranceType} TypeFilter */

/**
 * 篩選後列的合計
 * @typedef {Object} RowSums
 * @property {number} sys_emp
 * @property {number} bill_emp
 * @property {number} dependent_count
 * @property {number} dependent_emp
 * @property {number} retro_emp
 * @property {number} bill_emp_total
 * @property {number} diff_emp
 * @property {number} sys_school
 * @property {number} bill_unit_total
 * @property {number} diff_unit
 */

const props = defineProps({
  /** 民國年 */
  year: { type: Number, required: true },
  /** 月份 1~12 */
  month: { type: Number, required: true },
});

/** @type {Readonly<Record<NhiCompareStatus, string>>} */
const STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/** @type {Readonly<Record<NhiCompareStatus, string>>} */
const STATUS_TAG_CLASS = Object.freeze({
  match: 'tag-confirmed',
  diff: 'tag-change',
  bill_only: 'tag-warn',
  system_only: 'tag-base',
  type_mismatch: 'tag-cross',
});

/** 篩選選單順序 */
/** @type {ReadonlyArray<NhiCompareStatus>} */
const STATUS_ORDER = Object.freeze(['diff', 'bill_only', 'system_only', 'type_mismatch', 'match']);

/** @type {ReadonlyArray<InsuranceType>} */
const INSURANCE_TYPES = Object.freeze(['勞健', '公健']);

const periodLabel = computed(() => `${props.year} 年 ${props.month} 月`);

/* ---------- 資料 ---------- */

/** @type {import('vue').Ref<NhiCompareResult | null>} */
const data = ref(null);
const loading = ref(false);
const loadError = ref('');
let loadSeq = 0;

const bills = computed(() => (data.value ? data.value.bills : []));
const allRows = computed(() => (data.value ? data.value.rows : []));
const totals = computed(() => (data.value ? data.value.totals : []));
const hasBills = computed(() => bills.value.length > 0);

/** @returns {Promise<void>} */
async function load() {
  const seq = ++loadSeq;
  const y = props.year;
  const m = props.month;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await fetchNhiCompare(y, m);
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

/* ---------- 匯入 ---------- */

/** @type {import('vue').Ref<InsuranceType>} */
const uploadType = ref('勞健');
/** @type {import('vue').Ref<File | null>} */
const uploadFile = ref(null);
/** @type {import('vue').Ref<HTMLInputElement | null>} */
const fileInput = ref(null);
const importing = ref(false);
/** 匯入檢核失敗訊息（可能多行） */
const importError = ref('');

/** @type {import('vue').Ref<InsuranceType | null>} 刪除中的投保別 */
const deletingType = ref(null);
const downloading = ref(false);

const busy = computed(() => importing.value || deletingType.value !== null);

/**
 * @param {InsuranceType} type
 * @returns {NhiBillSummary | null}
 */
function billOf(type) {
  return bills.value.find((b) => b.insurance_type === type) ?? null;
}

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
    toast('請先選擇帳單 CSV 檔', 'warning');
    return;
  }
  const type = uploadType.value;
  const y = props.year;
  const m = props.month;
  const existing = billOf(type);
  if (existing) {
    const ok = await askConfirm({
      title: '覆蓋健保帳單',
      message: `${periodLabel.value}「${type}」已匯入帳單「${existing.file_name}」（被保險人 ${formatNumber(existing.insured_count)} 人），匯入「${file.name}」將整批覆蓋，確定繼續？`,
      confirmText: '覆蓋匯入',
      danger: true,
    });
    if (!ok) return;
  }
  importing.value = true;
  importError.value = '';
  try {
    const res = await importNhiBill(y, m, type, file);
    toast(
      `已匯入 ${res.insurance_type} 健保帳單：被保險人 ${formatNumber(res.insured_count)} 人、眷屬 ${formatNumber(res.dependent_count)} 人`,
      'success',
    );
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

/**
 * @param {NhiBillSummary} bill
 * @returns {Promise<void>}
 */
async function onDeleteBill(bill) {
  if (busy.value) return;
  const ok = await askConfirm({
    title: '刪除健保帳單',
    message: `確定刪除 ${periodLabel.value}「${bill.insurance_type}」健保帳單「${bill.file_name}」？刪除後該投保別不再對照（不影響薪資資料）。`,
    confirmText: '刪除',
    danger: true,
  });
  if (!ok) return;
  deletingType.value = bill.insurance_type;
  try {
    await deleteNhiBill(props.year, props.month, bill.insurance_type);
    toast(`已刪除 ${bill.insurance_type} 健保帳單`, 'success');
    await load();
  } catch (err) {
    toast(errorMessage(err), 'error');
  } finally {
    deletingType.value = null;
  }
}

/** @returns {Promise<void>} */
async function onDownload() {
  if (downloading.value) return;
  downloading.value = true;
  try {
    const name = await downloadNhiCompareExport(props.year, props.month);
    toast(`已下載 ${name}`, 'success');
  } catch (err) {
    toast(err instanceof ApiError && err.status === 404 ? `${periodLabel.value} 尚未匯入健保帳單` : errorMessage(err), 'error');
  } finally {
    downloading.value = false;
  }
}

/* ---------- 篩選 ---------- */

/** @type {import('vue').Ref<StatusFilter>} */
const statusFilter = ref('all');
/** @type {import('vue').Ref<TypeFilter>} */
const typeFilter = ref('all');
const search = ref('');

/** @type {import('vue').ComputedRef<NhiCompareRow[]>} */
const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase();
  return allRows.value.filter((r) => {
    if (statusFilter.value !== 'all' && r.status !== statusFilter.value) return false;
    if (typeFilter.value !== 'all' && r.insurance_type !== typeFilter.value) return false;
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
    dependent_count: 0,
    dependent_emp: 0,
    retro_emp: 0,
    bill_emp_total: 0,
    diff_emp: 0,
    sys_school: 0,
    bill_unit_total: 0,
    diff_unit: 0,
  };
  for (const r of filteredRows.value) {
    s.sys_emp += r.sys_emp;
    s.bill_emp += r.bill_emp;
    s.dependent_count += r.dependent_count;
    s.dependent_emp += r.dependent_emp;
    s.retro_emp += r.retro_emp;
    s.bill_emp_total += r.bill_emp_total;
    s.diff_emp += r.diff_emp;
    s.sys_school += r.sys_school;
    s.bill_unit_total += r.bill_unit_total;
    s.diff_unit += r.diff_unit;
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
 * 雙方皆有級距且不同。
 * @param {NhiCompareRow} r
 * @returns {boolean}
 */
function limitDiffers(r) {
  return r.sys_limit !== null && r.bill_limit !== null && r.sys_limit !== r.bill_limit;
}

/**
 * @param {NhiCompareTotals} t
 * @returns {number}
 */
function totalCount(t) {
  const c = t.counts;
  return c.match + c.diff + c.bill_only + c.system_only + c.type_mismatch;
}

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
  <div class="nhi-panel">
    <!-- 匯入 -->
    <div class="card">
      <div class="card-head">
        <h3>匯入健保帳單（{{ periodLabel }}）</h3>
        <button type="button" class="btn btn-sm btn-ghost" :disabled="loading" @click="load">重新整理</button>
      </div>
      <form class="nhi-upload" @submit.prevent="onImport">
        <label class="inline-field">
          <span>投保別</span>
          <select v-model="uploadType" class="input input-select" :disabled="busy" aria-label="帳單投保別">
            <option v-for="t in INSURANCE_TYPES" :key="t" :value="t">{{ t }}</option>
          </select>
        </label>
        <input
          ref="fileInput"
          type="file"
          class="input nhi-file"
          accept=".csv,text/csv"
          aria-label="帳單 CSV 檔"
          :disabled="busy"
          @change="onFileChange"
        />
        <button type="submit" class="btn btn-primary" :disabled="busy || !uploadFile">
          {{ importing ? '匯入中…' : '匯入帳單' }}
        </button>
        <span v-if="billOf(uploadType)" class="muted">此投保別已有帳單，匯入將整批覆蓋</span>
      </form>
      <div v-if="importError" class="alert alert-error alert-pre nhi-import-error">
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
    <div v-if="!loading && !loadError && !hasBills" class="card nhi-empty">
      <h3>{{ periodLabel }} 尚未匯入健保帳單</h3>
      <p class="muted">
        請上傳健保局「保費計算明細表」CSV（Big5 編碼，亦接受 UTF-8），並選擇對應的投保別（勞健／公健）。
        系統會依<strong>身分證號</strong>與本月系統計算的健保費逐人對照，算出差額：
        差額＝帳單 − 系統；<span class="diff-pos">正數＝下月補扣</span>、<span class="diff-neg">負數＝下月退還</span>。
      </p>
      <p class="muted">帳單內的眷屬列會併入其被保險人（不保存眷屬身分證號與姓名）；同年月同投保別重新匯入會整批覆蓋。</p>
    </div>

    <template v-if="hasBills">
      <!-- 已匯入帳單 -->
      <div class="card">
        <div class="card-head">
          <h3>已匯入帳單</h3>
          <button type="button" class="btn btn-sm" :disabled="downloading" @click="onDownload">
            {{ downloading ? '下載中…' : '下載對照表 xlsx' }}
          </button>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>投保別</th>
                <th>單位代號</th>
                <th>檔名</th>
                <th class="num">被保險人數</th>
                <th class="num">眷屬人數</th>
                <th class="num">本月自付</th>
                <th class="num">單位負擔</th>
                <th class="num">追溯（自付／單位）</th>
                <th class="num">實際應繳</th>
                <th>匯入者／時間</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in bills" :key="b.id">
                <td>
                  <span class="tag" :class="b.insurance_type === '公健' ? 'tag-public' : 'tag-labor'">{{ b.insurance_type }}</span>
                </td>
                <td class="mono">{{ b.unit_code }}</td>
                <td>{{ b.file_name }}</td>
                <td class="num">{{ formatNumber(b.insured_count) }}</td>
                <td class="num">{{ formatNumber(b.dependent_count) }}</td>
                <td class="num">{{ formatNumber(b.emp_total) }}</td>
                <td class="num">{{ formatNumber(b.unit_total) }}</td>
                <td class="num">{{ formatNumber(b.retro_emp_total) }}／{{ formatNumber(b.retro_unit_total) }}</td>
                <td class="num strong">{{ formatNumber(b.payable_total) }}</td>
                <td class="nowrap">{{ b.imported_by || '—' }}／{{ formatRocDateTime(b.updatedAt) }}</td>
                <td class="nowrap">
                  <button
                    type="button"
                    class="btn btn-sm btn-danger-outline"
                    :disabled="busy"
                    @click="onDeleteBill(b)"
                  >
                    {{ deletingType === b.insurance_type ? '刪除中…' : '刪除' }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 彙總 -->
      <div class="nhi-totals">
        <div v-for="t in totals" :key="t.insurance_type" class="card nhi-total-card">
          <div class="card-head">
            <h3>{{ t.insurance_type }}：對照彙總</h3>
            <span class="muted">共 {{ formatNumber(totalCount(t)) }} 人</span>
          </div>
          <div class="nhi-counts">
            <span v-for="s in STATUS_ORDER" :key="s" class="tag" :class="STATUS_TAG_CLASS[s]">
              {{ STATUS_LABELS[s] }} {{ formatNumber(t.counts[s]) }}
            </span>
          </div>
          <div class="nhi-total-grid">
            <div>
              <div class="summary-label">系統自付／帳單自付合計</div>
              <div class="nhi-total-num">{{ formatNumber(t.sys_emp) }}／{{ formatNumber(t.bill_emp_total) }}</div>
            </div>
            <div>
              <div class="summary-label">自付差額（正數＝下月補扣、負數＝下月退還）</div>
              <div class="nhi-total-num" :class="diffClass(t.diff_emp)">{{ formatDiff(t.diff_emp) }}</div>
            </div>
            <div>
              <div class="summary-label">下月補扣合計</div>
              <div class="nhi-total-num diff-pos">{{ formatNumber(t.extra_charge) }}</div>
            </div>
            <div>
              <div class="summary-label">下月退還合計</div>
              <div class="nhi-total-num diff-neg">{{ formatNumber(t.refund) }}</div>
            </div>
            <div>
              <div class="summary-label">系統校付／帳單單位合計</div>
              <div class="nhi-total-num">{{ formatNumber(t.sys_school) }}／{{ formatNumber(t.bill_unit_total) }}</div>
            </div>
            <div>
              <div class="summary-label">校付差額（帳單 − 系統）</div>
              <div class="nhi-total-num" :class="diffClass(t.diff_unit)">{{ formatDiff(t.diff_unit) }}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- 篩選 -->
      <div class="filter-bar">
        <input v-model="search" class="input input-search" placeholder="搜尋職員編號、姓名或身分證號" aria-label="搜尋" />
        <select v-model="statusFilter" class="input input-select" aria-label="狀態篩選">
          <option value="all">全部狀態</option>
          <option v-for="s in STATUS_ORDER" :key="s" :value="s">{{ STATUS_LABELS[s] }}</option>
        </select>
        <select v-model="typeFilter" class="input input-select" aria-label="投保別篩選">
          <option value="all">全部投保別</option>
          <option v-for="t in INSURANCE_TYPES" :key="t" :value="t">{{ t }}</option>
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
                <th>狀態</th>
                <th>投保別</th>
                <th>職員編號</th>
                <th>姓名</th>
                <th>身分證號</th>
                <th class="num">級距（系統→帳單）</th>
                <th>計費註記</th>
                <th class="num">系統自付</th>
                <th class="num">帳單本人自付</th>
                <th class="num">眷屬（人數／自付）</th>
                <th class="num">追溯自付</th>
                <th class="num">帳單自付合計</th>
                <th class="num">自付差額</th>
                <th class="num">系統校付</th>
                <th class="num">帳單單位合計</th>
                <th class="num">校付差額</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredRows.length === 0">
                <td colspan="16" class="empty-row">沒有符合條件的人員</td>
              </tr>
              <tr v-for="r in filteredRows" :key="`${r.insurance_type}-${r.id_number}`">
                <td class="nowrap">
                  <span class="tag" :class="STATUS_TAG_CLASS[r.status]">{{ STATUS_LABELS[r.status] }}</span>
                </td>
                <td>
                  <span class="tag" :class="r.insurance_type === '公健' ? 'tag-public' : 'tag-labor'">{{ r.insurance_type }}</span>
                </td>
                <td class="mono">{{ r.employee_no ?? '—' }}</td>
                <td>{{ r.name }}</td>
                <td class="mono">{{ r.id_number }}</td>
                <td class="num nowrap" :class="{ 'cell-mismatch': limitDiffers(r) }">
                  {{ formatLimit(r.sys_limit) }} → {{ formatLimit(r.bill_limit) }}
                </td>
                <td :title="r.change_type ? `異動別：${r.change_type}` : ''">{{ r.billing_note }}</td>
                <td class="num">{{ formatNumber(r.sys_emp) }}</td>
                <td class="num">{{ formatNumber(r.bill_emp) }}</td>
                <td class="num">{{ formatNumber(r.dependent_count) }}／{{ formatNumber(r.dependent_emp) }}</td>
                <td class="num">{{ formatNumber(r.retro_emp) }}</td>
                <td class="num">{{ formatNumber(r.bill_emp_total) }}</td>
                <td class="num strong" :class="diffClass(r.diff_emp)">{{ formatDiff(r.diff_emp) }}</td>
                <td class="num">{{ formatNumber(r.sys_school) }}</td>
                <td class="num">{{ formatNumber(r.bill_unit_total) }}</td>
                <td class="num" :class="diffClass(r.diff_unit)">{{ formatDiff(r.diff_unit) }}</td>
              </tr>
            </tbody>
            <tfoot v-if="filteredRows.length > 0">
              <tr>
                <td colspan="7">篩選合計（{{ filteredRows.length }} 人）</td>
                <td class="num">{{ formatNumber(filteredSums.sys_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.dependent_count) }}／{{ formatNumber(filteredSums.dependent_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.retro_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_emp_total) }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_emp)">{{ formatDiff(filteredSums.diff_emp) }}</td>
                <td class="num">{{ formatNumber(filteredSums.sys_school) }}</td>
                <td class="num">{{ formatNumber(filteredSums.bill_unit_total) }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_unit)">{{ formatDiff(filteredSums.diff_unit) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.nhi-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.nhi-upload {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 16px;
}

.nhi-file {
  max-width: 320px;
}

.nhi-import-error {
  margin: 0 16px 12px;
}

.nhi-empty {
  padding: 16px 20px;
}

.nhi-empty h3 {
  margin: 0 0 8px;
}

.nhi-empty p {
  margin: 6px 0;
  line-height: 1.7;
}

.nhi-totals {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
  gap: 12px;
}

.nhi-counts {
  padding: 10px 16px 0;
}

.nhi-total-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 16px;
  padding: 10px 16px 14px;
}

.nhi-total-num {
  font-size: 18px;
  font-weight: 600;
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
}
</style>
