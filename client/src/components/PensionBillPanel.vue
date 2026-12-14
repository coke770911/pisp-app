<script setup>
// @ts-check
/**
 * 勞退帳單對照：
 *  - 匯入勞保局「雇主提繳／個人自願提繳勞退金計算名冊檔」.txt（只適用勞健；依檔案內容自動判斷種類，同年月同種類整批覆蓋）
 *  - 依身分證號與系統計算的勞退金-校付、勞退金-自提逐人對照（只比對已匯入的種類）
 *  - 差額 = 帳單 − 系統；正數＝下月補扣，負數＝下月退還
 *  - 可依帳單寫入金額調整並把勞退自提率改為帳單比率（全部「金額不同」或單人）
 * 對照邏輯在後端（GET /api/pension-bills/compare），見 docs/CONTRACT.md。
 */
import { ref, computed, watch } from 'vue';
import {
  fetchPensionCompare,
  importPensionBill,
  deletePensionBill,
  downloadPensionCompareExport,
  applyPensionAdjustments,
} from '../api/index.js';
import { ApiError, errorMessage } from '../api/http.js';
import { formatNumber, formatDiff, formatRocDateTime } from '../utils/format.js';
import { askConfirm, toast } from '../stores/dialog.js';

/** @typedef {import('../api/schemas.js').PensionBillKind} PensionBillKind */
/** @typedef {import('../api/schemas.js').PensionBillSummary} PensionBillSummary */
/** @typedef {import('../api/schemas.js').PensionCompareRow} PensionCompareRow */
/** @typedef {import('../api/schemas.js').PensionCompareTotals} PensionCompareTotals */
/** @typedef {import('../api/schemas.js').PensionCompareStatus} PensionCompareStatus */
/** @typedef {import('../api/schemas.js').PensionCompareResult} PensionCompareResult */

/** @typedef {'all' | PensionCompareStatus} StatusFilter */

/**
 * 篩選後列的合計（帳單值為 null 時以 0 計）
 * @typedef {Object} RowSums
 * @property {number} sys_school
 * @property {number} bill_school
 * @property {number} diff_school
 * @property {number} sys_emp
 * @property {number} bill_emp
 * @property {number} diff_emp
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
  /** 已依帳單寫入金額調整／自提率（父層需重新載入薪資清單） */
  applied: () => true,
});

/** @type {Readonly<Record<PensionCompareStatus, string>>} */
const STATUS_LABELS = Object.freeze({
  match: '相符',
  diff: '金額不同',
  bill_only: '帳單有系統無',
  system_only: '系統有帳單無',
  type_mismatch: '投保別不同',
});

/** @type {Readonly<Record<PensionCompareStatus, string>>} */
const STATUS_TAG_CLASS = Object.freeze({
  match: 'tag-confirmed',
  diff: 'tag-change',
  bill_only: 'tag-warn',
  system_only: 'tag-base',
  type_mismatch: 'tag-cross',
});

/** 篩選選單順序 */
/** @type {ReadonlyArray<PensionCompareStatus>} */
const STATUS_ORDER = Object.freeze(['diff', 'bill_only', 'type_mismatch', 'system_only', 'match']);

/** 帳單種類顯示順序 */
/** @type {ReadonlyArray<PensionBillKind>} */
const KIND_ORDER = Object.freeze(['employer', 'voluntary']);

/** @type {Readonly<Record<PensionBillKind, string>>} */
const KIND_LABELS = Object.freeze({
  employer: '雇主提繳',
  voluntary: '個人自願提繳',
});

/** 名冊第 4 欄類別代碼 → 種類 */
/** @type {Readonly<Record<string, PensionBillKind>>} */
const KIND_BY_CODE = Object.freeze({ '91': 'employer', '92': 'voluntary' });

/** 整月計費天數 */
const FULL_DAYS = 30;

const periodLabel = computed(() => `${props.year} 年 ${props.month} 月`);

/* ---------- 資料 ---------- */

/** @type {import('vue').Ref<PensionCompareResult | null>} */
const data = ref(null);
const loading = ref(false);
const loadError = ref('');
let loadSeq = 0;

/** 依固定順序（雇主提繳、個人自願提繳）排列的已匯入帳單 */
/** @type {import('vue').ComputedRef<PensionBillSummary[]>} */
const bills = computed(() => {
  const list = data.value ? data.value.bills : [];
  return [...list].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
});
/** @type {import('vue').ComputedRef<PensionCompareRow[]>} */
const allRows = computed(() => (data.value ? data.value.rows : []));
/** @type {import('vue').ComputedRef<PensionCompareTotals | null>} */
const totals = computed(() => (data.value ? data.value.totals : null));
const hasBill = computed(() => bills.value.length > 0);

/**
 * @param {PensionBillKind} kind
 * @returns {PensionBillSummary | null}
 */
function billOf(kind) {
  return bills.value.find((b) => b.kind === kind) ?? null;
}

const hasEmployer = computed(() => billOf('employer') !== null);
const hasVoluntary = computed(() => billOf('voluntary') !== null);

/** @returns {Promise<void>} */
async function load() {
  const seq = ++loadSeq;
  const y = props.year;
  const m = props.month;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await fetchPensionCompare(y, m);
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
/** 最近一次匯入的金額驗算提示 */
/** @type {import('vue').Ref<string[]>} */
const importWarnings = ref([]);
/** 匯入提示所屬帳單種類名稱 */
const importWarningsLabel = ref('');
/** 刪除中的種類；null = 未刪除 */
/** @type {import('vue').Ref<PensionBillKind | null>} */
const deletingKind = ref(null);
const downloading = ref(false);
/** 套用中的對象：'all' = 全部金額不同；字串 = 單人身分證號；null = 未套用 */
/** @type {import('vue').Ref<string | null>} */
const applyingKey = ref(null);

const deleting = computed(() => deletingKind.value !== null);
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

/**
 * 讀取名冊第一個非空白列的第 4 欄判斷種類（只用於覆蓋確認；實際判斷以後端為準）。
 * 前 4 欄皆為 ASCII，不受 UTF-8／CP950 編碼影響。
 * @param {File} file
 * @returns {Promise<PensionBillKind | null>}
 */
async function detectKind(file) {
  try {
    const head = await file.slice(0, 4096).text();
    const line = head.split(/\r?\n/).find((l) => l.trim() !== '');
    if (line === undefined) return null;
    const cols = line.split(',');
    if (cols.length < 4) return null;
    return KIND_BY_CODE[cols[3].trim()] ?? null;
  } catch {
    return null;
  }
}

/** @returns {Promise<void>} */
async function onImport() {
  if (importing.value || busy.value) return;
  const file = uploadFile.value;
  if (!file) {
    toast('請先選擇勞退名冊 .txt 檔', 'warning');
    return;
  }
  if (!file.name.toLowerCase().endsWith('.txt')) {
    importError.value = '只接受 .txt：請上傳勞保局「雇主提繳／個人自願提繳勞退金計算名冊檔」';
    return;
  }
  const y = props.year;
  const m = props.month;
  const kind = await detectKind(file);
  const existing = kind === null ? null : billOf(kind);
  if (existing) {
    const ok = await askConfirm({
      title: '覆蓋勞退帳單',
      message: `${periodLabel.value} 已匯入${existing.kind_label || KIND_LABELS[existing.kind]}帳單「${existing.file_name}」（${formatNumber(existing.person_count)} 人），匯入「${file.name}」將整批覆蓋，確定繼續？`,
      confirmText: '覆蓋匯入',
      danger: true,
    });
    if (!ok) return;
  }
  if (importing.value || busy.value) return;
  importing.value = true;
  importError.value = '';
  importWarnings.value = [];
  importWarningsLabel.value = '';
  try {
    const res = await importPensionBill(y, m, file);
    const label = res.bill.kind_label || KIND_LABELS[res.bill.kind];
    toast(`已匯入${label}勞退帳單：${formatNumber(res.bill.person_count)} 人`, 'success');
    if (res.warnings.length > 0) {
      importWarnings.value = res.warnings;
      importWarningsLabel.value = label;
      toast(`有 ${formatNumber(res.bill.warning_count)} 筆金額驗算不符，請檢視提示`, 'warning');
    }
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
 * @param {PensionBillSummary} b
 * @returns {Promise<void>}
 */
async function onDeleteBill(b) {
  if (deleting.value || busy.value) return;
  const label = b.kind_label || KIND_LABELS[b.kind];
  const ok = await askConfirm({
    title: '刪除勞退帳單',
    message: `確定刪除 ${periodLabel.value} ${label}勞退帳單「${b.file_name}」？刪除後不再對照此種類（不影響薪資資料、自提率與已套用的金額調整）。`,
    confirmText: '刪除',
    danger: true,
  });
  if (!ok) return;
  if (deleting.value || busy.value) return;
  deletingKind.value = b.kind;
  try {
    await deletePensionBill(props.year, props.month, b.kind);
    toast(`已刪除${label}勞退帳單`, 'success');
    await load();
  } catch (err) {
    toast(errorMessage(err), 'error');
  } finally {
    deletingKind.value = null;
  }
}

/** @returns {Promise<void>} */
async function onDownload() {
  if (downloading.value) return;
  downloading.value = true;
  try {
    const name = await downloadPensionCompareExport(props.year, props.month);
    toast(`已下載 ${name}`, 'success');
  } catch (err) {
    toast(err instanceof ApiError && err.status === 404 ? `${periodLabel.value} 尚未匯入勞退帳單` : errorMessage(err), 'error');
  } finally {
    downloading.value = false;
  }
}

/* ---------- 依帳單套用調整 ---------- */

/**
 * 可單人套用：金額不同、相符、系統有帳單無。
 * @param {PensionCompareRow} r
 * @returns {boolean}
 */
function canApplyRow(r) {
  return r.status === 'diff' || r.status === 'match' || r.status === 'system_only';
}

const diffCount = computed(() => (totals.value ? totals.value.counts.diff : 0));

/**
 * 套用調整（同時更新勞退自提率）。
 * @param {PensionCompareRow | null} row null = 全部「金額不同」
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
      `將以 ${periodLabel.value} 勞退帳單，為${target}：` +
      '把勞退金-校付／勞退金-自提寫成帳單金額的調整，' +
      '並把勞退自提率改成帳單比率（不在自提帳單者改為 0%）；' +
      '只處理已匯入的帳單種類，其他項目的調整保留，確定繼續？',
    confirmText: '套用調整',
  });
  if (!ok) return;
  if (applying.value || busy.value || props.confirmed) return;
  applyingKey.value = row === null ? 'all' : row.id_number;
  try {
    const res = await applyPensionAdjustments(props.year, props.month, row === null ? undefined : [row.id_number]);
    /** @type {string[]} */
    const extras = [];
    if (res.skipped > 0) extras.push(`略過 ${formatNumber(res.skipped)} 人`);
    if (res.rate_skipped > 0) extras.push(`自提率非 0~6 整數未更新 ${formatNumber(res.rate_skipped)} 人`);
    const extraText = extras.length > 0 ? `（${extras.join('；')}）` : '';
    toast(
      `已套用 ${formatNumber(res.applied)} 人的勞退調整，更新自提率 ${formatNumber(res.rate_updated)} 人${extraText}`,
      'success',
    );
    emit('applied');
    await load();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      toast(`${periodLabel.value} 已確認，無法套用調整`, 'error');
    } else if (err instanceof ApiError && err.status === 404) {
      toast(`${periodLabel.value} 尚未匯入勞退帳單`, 'error');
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

/** @type {import('vue').ComputedRef<PensionCompareRow[]>} */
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
  const s = { sys_school: 0, bill_school: 0, diff_school: 0, sys_emp: 0, bill_emp: 0, diff_emp: 0 };
  for (const r of filteredRows.value) {
    s.sys_school += r.sys_school;
    s.bill_school += r.bill_school ?? 0;
    s.diff_school += r.diff_school;
    s.sys_emp += r.sys_emp;
    s.bill_emp += r.bill_emp ?? 0;
    s.diff_emp += r.diff_emp;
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
 * 可為 null 的金額／工資；null（該種類未匯入或無資料）顯示 —。
 * @param {number | null} n
 * @returns {string}
 */
function formatNullable(n) {
  return n === null ? '—' : formatNumber(n);
}

/**
 * 提繳率（%）；null 顯示 —。
 * @param {number | null} n
 * @returns {string}
 */
function formatRate(n) {
  return n === null ? '—' : `${n}%`;
}

/**
 * @param {PensionCompareTotals} t
 * @returns {number}
 */
function totalCount(t) {
  const c = t.counts;
  return c.match + c.diff + c.bill_only + c.system_only + c.type_mismatch;
}

/** 明細表欄數（空白列 colspan） */
const COLUMN_COUNT = 16;

/* ---------- 載入時機：掛載時與年月變更時 ---------- */
watch(
  () => [props.year, props.month],
  () => {
    importError.value = '';
    importWarnings.value = [];
    importWarningsLabel.value = '';
    void load();
  },
  { immediate: true },
);
</script>

<template>
  <div class="pension-panel">
    <!-- 匯入 -->
    <div class="card">
      <div class="card-head">
        <h3>匯入勞退帳單（{{ periodLabel }}）</h3>
        <button type="button" class="btn btn-sm btn-ghost" :disabled="loading" @click="load">重新整理</button>
      </div>
      <form class="pension-upload" @submit.prevent="onImport">
        <input
          ref="fileInput"
          type="file"
          class="input pension-file"
          accept=".txt,text/plain"
          aria-label="勞退金計算名冊 txt 檔"
          :disabled="busy"
          @change="onFileChange"
        />
        <button type="submit" class="btn btn-primary" :disabled="busy || !uploadFile">
          {{ importing ? '匯入中…' : '匯入帳單' }}
        </button>
        <span v-if="hasBill" class="muted">同種類已有帳單時，匯入將整批覆蓋</span>
      </form>
      <p class="pension-hint">雇主提繳與個人自願提繳名冊檔都從這裡上傳，系統自動判斷（只收 .txt）</p>
      <div v-if="importError" class="alert alert-error alert-pre pension-import-msg">
        <div class="alert-head">
          <strong>匯入失敗，未寫入任何資料</strong>
          <button type="button" class="btn btn-ghost btn-sm" @click="importError = ''">關閉</button>
        </div>
        <div>{{ importError }}</div>
      </div>
      <div v-if="importWarnings.length > 0" class="alert alert-warning alert-pre pension-import-msg">
        <div class="alert-head">
          <strong>{{ importWarningsLabel }}帳單已匯入，但以下金額與「工資 × 提繳率」驗算不符（以帳單金額為準）</strong>
          <button type="button" class="btn btn-ghost btn-sm" @click="importWarnings = []">關閉</button>
        </div>
        <div>{{ importWarnings.join('\n') }}</div>
      </div>
    </div>

    <div v-if="loadError" class="alert alert-error">{{ loadError }}</div>
    <div v-if="loading" class="muted loading-line">載入中…</div>

    <!-- 尚未匯入 -->
    <div v-if="!loading && !loadError && !hasBill" class="card pension-empty">
      <h3>{{ periodLabel }} 尚未匯入勞退帳單</h3>
      <p class="muted">
        請上傳勞保局「雇主提繳勞退金計算名冊檔」及／或「個人自願提繳勞退金計算名冊檔」（.txt）。只對照<strong>勞健</strong>人員的
        勞退金-校付（雇主提繳）與勞退金-自提（個人自願提繳）；系統會依<strong>身分證號</strong>逐人對照，算出差額：
        差額＝帳單 − 系統；<span class="diff-pos">正數＝下月補扣</span>、<span class="diff-neg">負數＝下月退還</span>。
      </p>
      <p class="muted">只匯入其中一種時，只比對該種類；同年月同種類重新匯入會整批覆蓋。</p>
    </div>

    <template v-if="hasBill">
      <!-- 已匯入帳單（每種一張） -->
      <div class="pension-bills">
        <div v-for="b in bills" :key="b.kind" class="card">
          <div class="card-head">
            <h3>{{ b.kind_label || KIND_LABELS[b.kind] }}帳單</h3>
            <button type="button" class="btn btn-sm btn-danger-outline" :disabled="busy" @click="onDeleteBill(b)">
              {{ deletingKind === b.kind ? '刪除中…' : '刪除帳單' }}
            </button>
          </div>
          <dl class="pension-bill-info">
            <dt>保險證號</dt>
            <dd class="mono">{{ b.unit_code || '—' }}</dd>
            <dt>檔名</dt>
            <dd class="pension-file-name" :title="b.file_name">{{ b.file_name || '—' }}</dd>
            <dt>人數</dt>
            <dd>{{ formatNumber(b.person_count) }}</dd>
            <dt>金額合計</dt>
            <dd><strong>{{ formatNumber(b.amount_total) }}</strong></dd>
            <dt>驗算不符</dt>
            <dd :class="{ 'diff-pos': b.warning_count > 0 }">{{ formatNumber(b.warning_count) }} 筆</dd>
            <dt>匯入者／時間</dt>
            <dd>{{ b.imported_by || '—' }}／{{ formatRocDateTime(b.updatedAt) }}</dd>
          </dl>
        </div>
      </div>

      <!-- 彙總 -->
      <div v-if="totals" class="card">
        <div class="card-head">
          <h3>對照彙總</h3>
          <div class="pension-actions">
            <span class="muted">共 {{ formatNumber(totalCount(totals)) }} 人</span>
            <button type="button" class="btn btn-sm" :disabled="downloading" @click="onDownload">
              {{ downloading ? '下載中…' : '下載對照表 xlsx' }}
            </button>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              :disabled="busy || confirmed || diffCount === 0"
              :title="confirmed ? '已確認的月份不可套用調整' : ''"
              @click="onApply(null)"
            >
              {{ applyingKey === 'all' ? '套用中…' : `依帳單套用（全部金額不同 ${formatNumber(diffCount)} 人）` }}
            </button>
          </div>
        </div>
        <div class="pension-counts">
          <span v-for="s in STATUS_ORDER" :key="s" class="tag" :class="STATUS_TAG_CLASS[s]">
            {{ STATUS_LABELS[s] }} {{ formatNumber(totals.counts[s]) }}
          </span>
        </div>
        <div class="pension-total-grid">
          <div>
            <div class="summary-label">
              勞退金-校付差額
              <template v-if="hasEmployer">（系統 {{ formatNumber(totals.sys_school) }}／帳單 {{ formatNumber(totals.bill_school) }}）</template>
              <template v-else>（未匯入雇主提繳帳單）</template>
            </div>
            <div class="pension-total-num" :class="diffClass(totals.diff_school)">
              {{ hasEmployer ? formatDiff(totals.diff_school) : '—' }}
            </div>
          </div>
          <div>
            <div class="summary-label">
              勞退金-自提差額
              <template v-if="hasVoluntary">（系統 {{ formatNumber(totals.sys_emp) }}／帳單 {{ formatNumber(totals.bill_emp) }}）</template>
              <template v-else>（未匯入個人自願提繳帳單）</template>
            </div>
            <div class="pension-total-num" :class="diffClass(totals.diff_emp)">
              {{ hasVoluntary ? formatDiff(totals.diff_emp) : '—' }}
            </div>
          </div>
          <div>
            <div class="summary-label">下月補扣合計（自提）</div>
            <div class="pension-total-num diff-pos">{{ formatNumber(totals.extra_charge) }}</div>
          </div>
          <div>
            <div class="summary-label">下月退還合計（自提）</div>
            <div class="pension-total-num diff-neg">{{ formatNumber(totals.refund) }}</div>
          </div>
        </div>
        <p class="pension-note muted">校付差額為學校負擔，不計入下月補扣／退還。</p>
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
                <th rowspan="2" class="num">級距（系統→帳單工資）</th>
                <th rowspan="2" class="num">計費天數</th>
                <th rowspan="2">異動說明</th>
                <th colspan="3" class="pension-group">勞退金-校付</th>
                <th colspan="2" class="pension-group">自提率</th>
                <th colspan="3" class="pension-group">勞退金-自提</th>
                <th rowspan="2">操作</th>
              </tr>
              <tr>
                <th class="num">系統</th>
                <th class="num">帳單</th>
                <th class="num">差額</th>
                <th class="num">系統</th>
                <th class="num">帳單</th>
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
                  <span v-if="r.adjusted" class="tag tag-adjusted" title="系統已有勞退金-校付／勞退金-自提的金額調整">已調整</span>
                  <span v-if="r.rule_warning" class="tag tag-warn" title="帳單金額與「工資 × 提繳率」驗算不符，請人工確認">
                    ⚠ 驗算
                  </span>
                </td>
                <td class="mono">{{ r.employee_no ?? '—' }}</td>
                <td class="nowrap">{{ r.name }}</td>
                <td class="mono">{{ r.id_number }}</td>
                <td
                  class="num nowrap"
                  :class="{ 'cell-mismatch': r.limit_mismatch }"
                  :title="r.limit_mismatch ? '系統級距與帳單月提繳工資不同' : ''"
                >
                  {{ formatNullable(r.sys_limit) }} → {{ formatNullable(r.bill_wage) }}
                </td>
                <td class="num" :class="{ 'cell-mismatch': r.days !== null && r.days < FULL_DAYS }">
                  {{ formatNullable(r.days) }}
                </td>
                <td class="nowrap">{{ r.change_text || '—' }}</td>
                <td class="num">{{ formatNumber(r.sys_school) }}</td>
                <td class="num">{{ formatNullable(r.bill_school) }}</td>
                <td class="num" :class="diffClass(r.diff_school)">{{ formatDiff(r.diff_school) }}</td>
                <td
                  class="num"
                  :class="{ 'cell-mismatch': r.rate_mismatch }"
                  :title="r.rate_mismatch ? '系統自提率與帳單自提率不同' : ''"
                >
                  {{ formatRate(r.sys_rate) }}
                </td>
                <td class="num" :class="{ 'cell-mismatch': r.rate_mismatch }">{{ formatRate(r.bill_rate) }}</td>
                <td class="num">{{ formatNumber(r.sys_emp) }}</td>
                <td class="num">{{ formatNullable(r.bill_emp) }}</td>
                <td class="num strong" :class="diffClass(r.diff_emp)">{{ formatDiff(r.diff_emp) }}</td>
                <td class="nowrap">
                  <button
                    v-if="canApplyRow(r)"
                    type="button"
                    class="btn btn-sm"
                    :disabled="busy || confirmed"
                    :title="confirmed ? '已確認的月份不可套用調整' : '以帳單金額寫入此人勞退調整並更新自提率'"
                    @click="onApply(r)"
                  >
                    {{ applyingKey === r.id_number ? '套用中…' : '套用' }}
                  </button>
                </td>
              </tr>
            </tbody>
            <tfoot v-if="filteredRows.length > 0">
              <tr>
                <td colspan="7">篩選合計（{{ filteredRows.length }} 人）</td>
                <td class="num">{{ formatNumber(filteredSums.sys_school) }}</td>
                <td class="num">{{ hasEmployer ? formatNumber(filteredSums.bill_school) : '—' }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_school)">{{ formatDiff(filteredSums.diff_school) }}</td>
                <td></td>
                <td></td>
                <td class="num">{{ formatNumber(filteredSums.sys_emp) }}</td>
                <td class="num">{{ hasVoluntary ? formatNumber(filteredSums.bill_emp) : '—' }}</td>
                <td class="num" :class="diffClass(filteredSums.diff_emp)">{{ formatDiff(filteredSums.diff_emp) }}</td>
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
.pension-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pension-upload {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 16px 4px;
}

.pension-file {
  max-width: 320px;
}

.pension-hint {
  margin: 0 16px 12px;
  font-size: 13px;
  color: var(--c-warning);
}

.pension-import-msg {
  margin: 0 16px 12px;
}

.pension-empty {
  padding: 16px 20px;
}

.pension-empty h3 {
  margin: 0 0 8px;
}

.pension-empty p {
  margin: 6px 0;
  line-height: 1.7;
}

.pension-bills {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 16px;
}

.pension-bill-info {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 14px;
  margin: 0;
  padding: 12px 16px 14px;
}

.pension-bill-info dt {
  color: var(--c-muted, #6b7280);
}

.pension-bill-info dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.pension-file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pension-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pension-counts {
  padding: 10px 16px 0;
}

.pension-total-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px 16px;
  padding: 10px 16px 4px;
}

.pension-total-num {
  font-size: 18px;
  font-weight: 600;
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
}

.pension-note {
  margin: 0 16px 12px;
  font-size: 13px;
}

.pension-group {
  text-align: center;
}
</style>
