<script setup>
// @ts-check
import { ref, computed, watch, nextTick, onMounted } from 'vue';
import {
  computeSplit,
  normalizePensionRate,
  baseSourceName,
  DEFAULT_BASE_SOURCE_NAME,
  PENSION_RATES,
  SPLIT_FEE_KEYS,
  FEE_LABELS,
} from '@shared/splitCalc.js';
import SplitStepTable from './SplitStepTable.vue';
import { updatePayroll, createPayroll, updatePayrollAdjustments } from '../api/index.js';
import { ApiError, errorMessage } from '../api/http.js';
import { normalizeIdNumber } from '../utils/compare.js';
import { formatNumber, formatDiff, toInt } from '../utils/format.js';
import { toast } from '../stores/dialog.js';

/** @typedef {import('../api/schemas.js').Payroll} Payroll */
/** @typedef {import('../api/schemas.js').InsuranceType} InsuranceType */
/** @typedef {import('../api/index.js').PayrollUpdateBody} PayrollUpdateBody */
/** @typedef {import('../api/index.js').PayrollCreateBody} PayrollCreateBody */
/** @typedef {import('@shared/splitCalc.js').Bracket} Bracket */
/** @typedef {import('@shared/splitCalc.js').FeeAdjustment} FeeAdjustment */
/** 可調整的保費項目 */
/** @typedef {(typeof SPLIT_FEE_KEYS)[number]} AdjKey */

/**
 * 金額調整的編輯草稿（輸入原貌字串；空白 = 不調整）
 * @typedef {Object} AdjDraft
 * @property {Record<AdjKey, string>} amounts
 * @property {string} reason
 */

/**
 * 編輯中的薪資來源（金額以字串保存輸入原貌）
 * @typedef {Object} DraftItem
 * @property {number} key 前端列識別碼
 * @property {string} source_name
 * @property {string} amount
 */

/**
 * @typedef {Object} Draft
 * @property {string} employee_no
 * @property {string} name
 * @property {string} id_number
 * @property {string} birthday
 * @property {InsuranceType} insurance_type
 * @property {number} pension_rate 勞退自提率（%，0~6）
 * @property {DraftItem[]} sources 依序排列的全部薪資來源；第一列 = 基準（Step 0），其餘依序疊加
 */

/** 勞退自提率選項：只有 0~6 */
/** @type {ReadonlyArray<number>} */
const PENSION_RATE_OPTIONS = PENSION_RATES;

const props = defineProps({
  /** 編輯對象；null = 新增人員 */
  payroll: { type: /** @type {import('vue').PropType<Payroll | null>} */ (Object), default: null },
  /** 民國年（新增人員用） */
  year: { type: Number, required: true },
  /** 月份（新增人員用） */
  month: { type: Number, required: true },
  /** 上月同一人員資料（供對照）；null = 上月無此人 */
  previous: { type: /** @type {import('vue').PropType<Payroll | null>} */ (Object), default: null },
  /** 上月標籤，例如「115 年 8 月」 */
  previousLabel: { type: String, default: '上月' },
  /** 已依 salary_limit 遞增排序的級距 */
  sortedBrackets: { type: /** @type {import('vue').PropType<Bracket[]>} */ (Array), required: true },
  /** 已確認月份 → 唯讀 */
  readonly: { type: Boolean, default: false },
});

const emit = defineEmits({
  /** @param {Payroll} _p @param {boolean} _created */
  saved: (_p, _created) => true,
  close: () => true,
  /** @param {boolean} _d */
  dirty: (_d) => true,
});

let itemSeq = 0;

/** 是否為新增模式 */
const isNew = computed(() => props.payroll === null);

/**
 * @param {Payroll | null} p
 * @returns {Draft}
 */
function draftFromPayroll(p) {
  if (!p) {
    return {
      employee_no: '',
      name: '',
      id_number: '',
      birthday: '',
      insurance_type: '勞健',
      pension_rate: 0,
      sources: [{ key: ++itemSeq, source_name: DEFAULT_BASE_SOURCE_NAME, amount: '0' }],
    };
  }
  return {
    employee_no: p.employee_no,
    name: p.name,
    id_number: p.id_number ?? '',
    birthday: p.birthday ?? '',
    insurance_type: p.insurance_type,
    pension_rate: normalizePensionRate(p.pension_rate),
    sources: sourcesFromPayroll(p),
  };
}

/**
 * 將人員資料攤平為依序排列的薪資來源列（第一列 = 基準）。
 * @param {Payroll} p
 * @returns {DraftItem[]}
 */
function sourcesFromPayroll(p) {
  /** @type {DraftItem[]} */
  const rows = [{ key: ++itemSeq, source_name: baseSourceName(p.base_source_name), amount: String(p.base_salary) }];
  for (const it of sortedItems(p)) {
    rows.push({ key: ++itemSeq, source_name: it.source_name, amount: String(it.amount) });
  }
  return rows;
}

/**
 * 依 sort_order 排序的其他薪資來源。
 * @param {Payroll} p
 * @returns {import('../api/schemas.js').PayrollItem[]}
 */
function sortedItems(p) {
  return [...p.items].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
}

/** @type {import('vue').Ref<Draft>} */
const draft = ref(draftFromPayroll(props.payroll));
const saving = ref(false);
/** 最近一次儲存的衝突訊息（409，例：職員編號已被其他人員使用） */
const conflictMessage = ref('');
/** @type {import('vue').Ref<HTMLElement | null>} */
const itemsBody = ref(null);
/** @type {import('vue').Ref<HTMLInputElement | null>} */
const firstInput = ref(null);

/** 輸入控制項是否停用 */
const locked = computed(() => props.readonly || saving.value || savingAdj.value);

/**
 * 正規化草稿為 PUT 送出格式（不含身分證號：身分證號為識別鍵，不可修改）。
 * @param {Draft} d
 * @returns {PayrollUpdateBody}
 */
function normalize(d) {
  const [base, ...rest] = d.sources;
  return {
    employee_no: d.employee_no.trim(),
    name: d.name.trim(),
    birthday: d.birthday.trim(),
    // 第一列 = 基準（Step 0）；其餘依序為 items（順序即 sort_order）
    base_source_name: base ? baseSourceName(base.source_name) : DEFAULT_BASE_SOURCE_NAME,
    base_salary: base ? (toInt(base.amount) ?? 0) : 0,
    insurance_type: d.insurance_type,
    pension_rate: normalizePensionRate(d.pension_rate),
    items: rest.map((it) => ({ source_name: it.source_name.trim(), amount: toInt(it.amount) ?? 0 })),
  };
}

/**
 * 草稿的比較用字串（保留輸入原貌，格式錯誤的輸入也視為變更）。
 * @param {Draft} d
 * @returns {string}
 */
function draftKey(d) {
  return JSON.stringify({
    e: d.employee_no.trim(),
    n: d.name.trim(),
    id: d.id_number.trim(),
    bd: d.birthday.trim(),
    t: d.insurance_type,
    pr: d.pension_rate,
    s: d.sources.map((it) => [it.source_name, it.amount.trim()]),
  });
}

/** 原始資料的比較用字串 */
const originalKey = computed(() => draftKey(draftFromPayroll(props.payroll)));

/** 是否有未儲存變更（新增模式：有任何輸入即視為變更） */
const isDirty = computed(() => draftKey(draft.value) !== originalKey.value);


/** 欄位驗證錯誤 */
const validationErrors = computed(() => {
  const d = draft.value;
  /** @type {string[]} */
  const errs = [];
  if (isNew.value) {
    // 身分證號為識別鍵，僅新增時輸入
    const idNo = normalizeIdNumber(d.id_number);
    if (idNo === '') errs.push('請輸入身分證號');
    else if (idNo.length > 20) errs.push('身分證號不可超過 20 字');
  }
  const no = d.employee_no.trim();
  if (no === '') errs.push('請輸入職員編號');
  else if (no.length > 20) errs.push('職員編號不可超過 20 字');
  if (d.name.trim() === '') errs.push('請輸入姓名');
  else if (d.name.trim().length > 50) errs.push('姓名不可超過 50 字');
  if (d.birthday.trim().length > 20) errs.push('生日不可超過 20 字');
  if (d.sources.length === 0) errs.push('至少需有一筆薪資來源（基準）');
  d.sources.forEach((it, i) => {
    const name = it.source_name.trim();
    if (name === '') errs.push(`第 ${i + 1} 筆薪資來源未填名稱`);
    else if (name.length > 50) errs.push(`第 ${i + 1} 筆薪資來源名稱超過 50 字`);
    const amount = toInt(it.amount);
    if (i === 0) {
      if (amount === null) errs.push('基準薪資必須為整數');
      else if (amount < 0) errs.push('基準薪資不可為負數');
    } else if (amount === null) {
      errs.push(`第 ${i + 1} 筆金額必須為整數`);
    }
  });
  return errs;
});

/**
 * @param {string} v
 * @param {boolean} [isBase] 是否為基準列（基準不可為負數）
 * @returns {boolean}
 */
function invalidAmount(v, isBase = false) {
  const n = toInt(v);
  return n === null || (isBase && n < 0);
}

/* ---------- 金額調整（到職未滿一個月等） ---------- */

/** 依天數試算的項目：勞保三項、勞退校付、勞退自提（健保依法按月計收，不試算） */
/** @type {ReadonlyArray<AdjKey>} */
const PRORATE_KEYS = Object.freeze(['labor_emp', 'labor_school', 'labor_occupational', 'pension_school', 'pension_emp']);

/** 調整原因長度上限 */
const ADJ_REASON_MAX = 200;

/**
 * @param {Payroll | null} p
 * @returns {AdjDraft}
 */
function adjDraftFromPayroll(p) {
  /** @type {Record<AdjKey, string>} */
  const amounts = {
    labor_emp: '',
    labor_school: '',
    labor_occupational: '',
    pension_school: '',
    health_emp: '',
    health_school: '',
    pension_emp: '',
  };
  let reason = '';
  for (const a of p?.adjustments ?? []) {
    const key = SPLIT_FEE_KEYS.find((k) => k === a.fee_key);
    if (key === undefined) continue;
    amounts[key] = String(a.amount);
    if (reason === '' && a.reason !== '') reason = a.reason;
  }
  return { amounts, reason };
}

/**
 * @param {AdjDraft} d
 * @returns {string}
 */
function adjDraftKey(d) {
  return JSON.stringify({ a: SPLIT_FEE_KEYS.map((k) => d.amounts[k].trim()), r: d.reason.trim() });
}

/** @type {import('vue').Ref<AdjDraft>} */
const adjDraft = ref(adjDraftFromPayroll(props.payroll));
/** 計費天數（1~30，輸入原貌） */
const adjDays = ref('');
const savingAdj = ref(false);

/** 金額調整控制項是否停用 */
const adjLocked = computed(() => props.readonly || savingAdj.value || saving.value);

/** 調整輸入是否與已存檔不同 */
const adjDirty = computed(
  () => !isNew.value && adjDraftKey(adjDraft.value) !== adjDraftKey(adjDraftFromPayroll(props.payroll)),
);

/**
 * @param {string} v
 * @returns {boolean}
 */
function invalidAdjAmount(v) {
  if (v.trim() === '') return false;
  const n = toInt(v);
  return n === null || n < 0;
}

/**
 * 解析調整輸入（空白列略過）；有格式錯誤時回 null。
 * @param {AdjDraft} d
 * @returns {FeeAdjustment[] | null}
 */
function parseAdjustments(d) {
  /** @type {FeeAdjustment[]} */
  const items = [];
  for (const k of SPLIT_FEE_KEYS) {
    const raw = d.amounts[k].trim();
    if (raw === '') continue;
    const n = toInt(raw);
    if (n === null || n < 0) return null;
    items.push({ fee_key: k, amount: n });
  }
  return items;
}

/** 調整區驗證錯誤 */
const adjErrors = computed(() => {
  const d = adjDraft.value;
  /** @type {string[]} */
  const errs = [];
  for (const k of SPLIT_FEE_KEYS) {
    if (invalidAdjAmount(d.amounts[k])) errs.push(`「${FEE_LABELS[k]}」調整後金額必須為 0 以上的整數`);
  }
  const hasAny = SPLIT_FEE_KEYS.some((k) => d.amounts[k].trim() !== '');
  const reason = d.reason.trim();
  if (hasAny && reason === '') errs.push('請輸入調整原因');
  else if (reason.length > ADJ_REASON_MAX) errs.push(`調整原因不可超過 ${ADJ_REASON_MAX} 字`);
  return errs;
});

/** 已存檔的調整（供試算預覽） */
/** @type {import('vue').ComputedRef<FeeAdjustment[]>} */
const savedAdjustments = computed(() =>
  (props.payroll?.adjustments ?? []).map((a) => ({ fee_key: a.fee_key, amount: a.amount })),
);

/** 預覽用調整：輸入有變更且格式正確時即時預覽輸入值，否則用已存檔的調整 */
/** @type {import('vue').ComputedRef<FeeAdjustment[]>} */
const previewAdjustments = computed(() => {
  if (isNew.value) return [];
  if (!adjDirty.value) return savedAdjustments.value;
  return parseAdjustments(adjDraft.value) ?? savedAdjustments.value;
});

/** 人員資料或金額調整有未儲存變更（通知父層：關閉／換月前提醒） */
const anyDirty = computed(() => isDirty.value || adjDirty.value);

watch(anyDirty, (v) => emit('dirty', v), { immediate: true });

/** 未調整的系統計算結果（金額調整區「系統計算」欄） */
const baseSplit = computed(() => computeSplit(normalize(draft.value), props.sortedBrackets));

/** 即時拆帳結果（每次異動即以共用演算法重算；含金額調整） */
const split = computed(() =>
  previewAdjustments.value.length === 0
    ? baseSplit.value
    : computeSplit({ ...normalize(draft.value), adjustments: previewAdjustments.value }, props.sortedBrackets),
);

/**
 * @typedef {Object} AdjRow
 * @property {AdjKey} key
 * @property {string} label
 * @property {number} system 系統計算（未調整）
 * @property {number | null} diff 調整後 − 系統計算；未調整或格式錯誤 = null
 */

/** @type {import('vue').ComputedRef<AdjRow[]>} */
const adjRows = computed(() =>
  SPLIT_FEE_KEYS.map((k) => {
    const system = baseSplit.value.total[k];
    const raw = adjDraft.value.amounts[k].trim();
    const n = raw === '' ? null : toInt(raw);
    return { key: k, label: FEE_LABELS[k], system, diff: n === null || n < 0 ? null : n - system };
  }),
);

/** 依計費天數試算（勞保三項、勞退校付、勞退自提；系統計算為 0 的項目略過） */
function prorateByDays() {
  const days = toInt(adjDays.value);
  if (days === null || days < 1 || days > 30) {
    toast('計費天數須為 1~30 的整數', 'warning');
    return;
  }
  const total = baseSplit.value.total;
  for (const k of PRORATE_KEYS) {
    if (total[k] === 0) continue;
    adjDraft.value.amounts[k] = String(Math.round((total[k] * days) / 30));
  }
  if (adjDraft.value.reason.trim() === '') adjDraft.value.reason = `計費 ${days} 天`;
}

/**
 * 送出調整（整組取代）；items 為空 = 清除。
 * @param {FeeAdjustment[]} items
 * @param {string} reason
 * @returns {Promise<void>}
 */
async function submitAdjustments(items, reason) {
  const current = props.payroll;
  if (!current) return;
  savingAdj.value = true;
  try {
    const saved = await updatePayrollAdjustments(current.id, { reason, items });
    // 先同步調整草稿再通知父層，避免父層判斷為未儲存
    adjDraft.value = adjDraftFromPayroll(saved);
    emit('saved', saved, false);
    toast(
      items.length > 0
        ? `已儲存 ${saved.employee_no} ${saved.name} 的金額調整`
        : `已清除 ${saved.employee_no} ${saved.name} 的金額調整`,
      'success',
    );
  } catch (err) {
    toast(errorMessage(err), 'error');
  } finally {
    savingAdj.value = false;
  }
}

/**
 * 儲存前的共同檢查。
 * @returns {boolean}
 */
function canSubmitAdjustments() {
  if (props.readonly || !props.payroll) return false;
  if (isDirty.value) {
    toast('人員資料有未儲存的變更，請先儲存人員資料再儲存金額調整', 'warning');
    return false;
  }
  return true;
}

/** @returns {Promise<void>} */
async function onSaveAdjustments() {
  if (savingAdj.value) return;
  if (!canSubmitAdjustments()) return;
  if (adjErrors.value.length > 0) {
    toast(adjErrors.value[0], 'warning');
    return;
  }
  const items = parseAdjustments(adjDraft.value);
  if (items === null) return;
  await submitAdjustments(items, items.length > 0 ? adjDraft.value.reason.trim() : '');
}

/** @returns {Promise<void>} */
async function onClearAdjustments() {
  if (savingAdj.value) return;
  // 尚未存檔的輸入：只清空畫面
  if (savedAdjustments.value.length === 0) {
    adjDraft.value = adjDraftFromPayroll(props.payroll);
    adjDays.value = '';
    return;
  }
  if (!canSubmitAdjustments()) return;
  adjDays.value = '';
  await submitAdjustments([], '');
}

/** 最後一步（總薪資與最終級距） */
const lastStep = computed(() => {
  const s = split.value.steps;
  return s.length > 0 ? s[s.length - 1] : null;
});

/** 上月職員編號與本月（已存檔）不同時，回傳上月職員編號；否則 null */
const previousEmployeeNoChanged = computed(() => {
  const prev = props.previous;
  const cur = props.payroll;
  if (!prev || !cur) return null;
  return prev.employee_no.trim() !== cur.employee_no.trim() ? prev.employee_no : null;
});

/** 上月其他薪資來源（基準以外，依 sort_order） */
const previousItems = computed(() => (props.previous ? sortedItems(props.previous) : []));

/** 上月總薪資（基準 + 其他來源） */
const previousTotal = computed(() =>
  props.previous ? props.previous.base_salary + previousItems.value.reduce((s, it) => s + it.amount, 0) : 0,
);

/** @returns {Promise<void>} */
async function addItem() {
  draft.value.sources.push({ key: ++itemSeq, source_name: '', amount: '0' });
  await nextTick();
  const inputs = itemsBody.value?.querySelectorAll('input.item-name');
  const last = inputs && inputs.length > 0 ? /** @type {HTMLInputElement} */ (inputs[inputs.length - 1]) : null;
  last?.focus();
}

/**
 * @param {number} idx
 * @returns {void}
 */
function removeItem(idx) {
  // 至少保留一列（基準）
  if (draft.value.sources.length <= 1) return;
  draft.value.sources.splice(idx, 1);
}

/**
 * @param {number} idx
 * @param {-1 | 1} dir
 * @returns {void}
 */
function moveItem(idx, dir) {
  const items = draft.value.sources;
  const target = idx + dir;
  if (target < 0 || target >= items.length) return;
  const [it] = items.splice(idx, 1);
  items.splice(target, 0, it);
}

/** 以上月全部薪資來源（含基準與順序）取代目前來源（僅填入草稿，仍需按儲存） */
function applyPreviousItems() {
  if (!props.previous) return;
  draft.value.sources = sourcesFromPayroll(props.previous);
}

/** @returns {void} */
function resetDraft() {
  draft.value = draftFromPayroll(props.payroll);
}

/** @returns {Promise<void>} */
async function onSave() {
  if (saving.value) return;
  if (props.readonly) return;
  if (validationErrors.value.length > 0) {
    toast(validationErrors.value[0], 'warning');
    return;
  }
  saving.value = true;
  conflictMessage.value = '';
  try {
    const body = normalize(draft.value);
    const current = props.payroll;
    /** @type {Payroll} */
    let saved;
    if (current) {
      saved = await updatePayroll(current.id, body);
    } else {
      /** @type {PayrollCreateBody} */
      const createBody = { ...body, id_number: normalizeIdNumber(draft.value.id_number) };
      saved = await createPayroll(props.year, props.month, createBody);
    }
    // 先同步草稿再通知父層，避免父層判斷為未儲存
    draft.value = draftFromPayroll(saved);
    emit('saved', saved, current === null);
    toast(`${current ? '已儲存' : '已新增'} ${saved.employee_no} ${saved.name}`, 'success');
  } catch (err) {
    const msg = errorMessage(err);
    // 409：職員編號／身分證號重複或月份已確認，訊息保留於表單上方
    if (err instanceof ApiError && err.status === 409) conflictMessage.value = msg;
    toast(msg, 'error');
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  if (isNew.value) firstInput.value?.focus();
});

defineExpose({ isDirty: anyDirty });
</script>

<template>
  <form class="editor" @submit.prevent="onSave">
    <div class="editor-head">
      <h3 class="editor-title">
        <template v-if="isNew">新增人員（{{ year }} 年 {{ month }} 月）</template>
        <template v-else>{{ payroll?.employee_no }}　{{ payroll?.name }}</template>
        <span v-if="isDirty && !isNew" class="tag tag-dirty">未儲存</span>
        <span v-if="readonly" class="tag tag-confirmed">已確認（唯讀）</span>
      </h3>
      <button type="button" class="btn btn-ghost" aria-label="關閉" @click="emit('close')">關閉 ✕</button>
    </div>

    <div class="editor-grid editor-grid-basic">
      <label class="field">
        <span class="field-label">職員編號</span>
        <input
          ref="firstInput"
          v-model="draft.employee_no"
          class="input"
          :class="{ invalid: draft.employee_no.trim() === '' }"
          maxlength="20"
          autocomplete="off"
          :disabled="locked"
        />
      </label>
      <label class="field">
        <span class="field-label">姓名</span>
        <input v-model="draft.name" class="input" maxlength="50" :disabled="locked" />
      </label>
      <label class="field">
        <span class="field-label">身分證號{{ isNew ? '' : '（識別鍵，不可修改）' }}</span>
        <input
          v-model="draft.id_number"
          class="input mono"
          :class="{ invalid: isNew && draft.id_number.trim() === '' }"
          maxlength="20"
          autocomplete="off"
          :readonly="!isNew"
          :disabled="locked"
          @blur="isNew && (draft.id_number = normalizeIdNumber(draft.id_number))"
        />
      </label>
      <label class="field">
        <span class="field-label">生日（原樣保存，例 0750101）</span>
        <input v-model="draft.birthday" class="input" maxlength="20" autocomplete="off" :disabled="locked" />
      </label>
    </div>

    <div class="editor-grid editor-grid-pay">
      <div class="field">
        <span class="field-label">投保別</span>
        <div class="radio-group">
          <label class="radio">
            <input v-model="draft.insurance_type" type="radio" value="勞健" :disabled="locked" />
            勞健
          </label>
          <label class="radio">
            <input v-model="draft.insurance_type" type="radio" value="公健" :disabled="locked" />
            公健（只計健保）
          </label>
        </div>
      </div>
      <label class="field">
        <span class="field-label">勞退自提率</span>
        <select v-model.number="draft.pension_rate" class="input input-select" :disabled="locked">
          <option v-for="r in PENSION_RATE_OPTIONS" :key="r" :value="r">{{ r }}%</option>
        </select>
        <span v-if="draft.insurance_type === '公健'" class="field-hint">公健無勞退，自提不計</span>
      </label>
      <div class="field summary-field">
        <span class="field-label">總薪資／最終級距</span>
        <span class="summary-value">
          {{ formatNumber(lastStep ? lastStep.cumulative : 0) }}
          <span class="muted">／</span>
          {{ split.bracketMissing || !lastStep ? '—' : formatNumber(lastStep.salary_limit) }}
        </span>
      </div>
    </div>

    <div v-if="!isNew" class="prev-box">
      <div class="prev-head">
        <strong>{{ previousLabel }}資料對照</strong>
        <button v-if="previous" type="button" class="btn btn-sm" :disabled="locked" @click="applyPreviousItems">
          套用上月薪資來源
        </button>
      </div>
      <div v-if="!previous" class="muted">上月無此人員（新進）</div>
      <div v-else class="prev-body">
        <span v-if="previousEmployeeNoChanged !== null">
          上月職員編號：<strong class="mono">{{ previousEmployeeNoChanged }}</strong>
        </span>
        <span>
          投保別 <strong>{{ previous.insurance_type }}</strong>
        </span>
        <span>
          勞退自提率
          <strong :class="{ 'rate-zero': normalizePensionRate(previous.pension_rate) === 0 }">
            {{ normalizePensionRate(previous.pension_rate) }}%
          </strong>
        </span>
        <span>
          基準 {{ previous.base_source_name }} <strong class="num">{{ formatNumber(previous.base_salary) }}</strong>
        </span>
        <span v-if="previousItems.length === 0" class="muted">無其他薪資來源</span>
        <span v-for="it in previousItems" :key="`${it.sort_order}-${it.source_name}`" class="prev-item">
          {{ it.source_name }} <strong class="num">{{ formatNumber(it.amount) }}</strong>
        </span>
        <span>
          總薪資 <strong class="num">{{ formatNumber(previousTotal) }}</strong>
        </span>
      </div>
    </div>

    <div class="section-head">
      <h4>薪資來源（第一筆為基準 Step 0，其餘依序疊加）</h4>
      <button type="button" class="btn btn-sm" :disabled="locked" @click="addItem">＋ 新增薪資來源</button>
    </div>
    <table class="table table-compact items-table">
      <thead>
        <tr>
          <th class="num" style="width: 48px">順序</th>
          <th>來源名稱</th>
          <th class="num" style="width: 160px">金額</th>
          <th style="width: 170px">操作</th>
        </tr>
      </thead>
      <tbody ref="itemsBody">
        <tr v-for="(it, idx) in draft.sources" :key="it.key">
          <td class="num muted">{{ idx + 1 }}</td>
          <td>
            <div class="source-name-cell">
              <input
                v-model="it.source_name"
                class="input input-sm item-name"
                :class="{ invalid: it.source_name.trim() === '' }"
                maxlength="50"
                :placeholder="idx === 0 ? '例：本薪' : '例：助理加給'"
                :disabled="locked"
              />
              <span v-if="idx === 0" class="tag tag-base nowrap">基準 Step 0</span>
            </div>
          </td>
          <td>
            <input
              v-model="it.amount"
              class="input input-sm num"
              :class="{ invalid: invalidAmount(it.amount, idx === 0) }"
              inputmode="numeric"
              :title="idx === 0 ? '基準薪資（整數，不可為負數）' : undefined"
              :disabled="locked"
            />
          </td>
          <td class="nowrap">
            <button type="button" class="btn btn-icon" title="上移" :disabled="locked || idx === 0" @click="moveItem(idx, -1)">
              ▲
            </button>
            <button
              type="button"
              class="btn btn-icon"
              title="下移"
              :disabled="locked || idx === draft.sources.length - 1"
              @click="moveItem(idx, 1)"
            >
              ▼
            </button>
            <button
              type="button"
              class="btn btn-icon btn-icon-danger"
              :title="draft.sources.length <= 1 ? '至少需保留一筆薪資來源' : '刪除'"
              :disabled="locked || draft.sources.length <= 1"
              @click="removeItem(idx)"
            >
              刪除
            </button>
          </td>
        </tr>
      </tbody>
    </table>

    <div v-if="conflictMessage" class="alert alert-error">{{ conflictMessage }}</div>

    <div v-if="validationErrors.length > 0 && !readonly && isDirty" class="alert alert-warning">
      <div v-for="e in validationErrors" :key="e">{{ e }}</div>
    </div>

    <!-- 金額調整：獨立於人員資料儲存；Enter 不觸發人員表單送出 -->
    <div v-if="!isNew" class="adjust-section" @keydown.enter.prevent>
      <div class="section-head">
        <h4>金額調整（到職未滿一個月等，對照後微調）</h4>
        <span v-if="adjDirty" class="tag tag-dirty">調整未儲存</span>
        <span v-else-if="(payroll?.adjustments.length ?? 0) > 0" class="tag tag-adjusted">已調整</span>
      </div>
      <table class="table table-compact adjust-table">
        <thead>
          <tr>
            <th>項目</th>
            <th class="num" style="width: 130px">系統計算</th>
            <th class="num" style="width: 150px">調整後（空白＝不調整）</th>
            <th class="num" style="width: 110px">差額</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in adjRows" :key="r.key">
            <td>{{ r.label }}</td>
            <td class="num">{{ formatNumber(r.system) }}</td>
            <td>
              <input
                v-model="adjDraft.amounts[r.key]"
                class="input input-sm num"
                :class="{ invalid: invalidAdjAmount(adjDraft.amounts[r.key]) }"
                inputmode="numeric"
                :aria-label="`${r.label} 調整後金額`"
                :disabled="adjLocked"
              />
            </td>
            <td class="num" :class="{ changed: r.diff !== null && r.diff !== 0 }">
              {{ r.diff === null ? '' : formatDiff(r.diff) }}
            </td>
          </tr>
        </tbody>
      </table>
      <div class="adjust-bar">
        <label class="field">
          <span class="field-label">計費天數（1~30）</span>
          <input v-model="adjDays" class="input input-sm num" style="width: 90px" inputmode="numeric" :disabled="adjLocked" />
        </label>
        <button type="button" class="btn btn-sm" :disabled="adjLocked" @click="prorateByDays">依天數試算</button>
        <span class="field-hint">勞保三項、勞退校付、勞退金-自提 = 系統計算 × 天數 ÷ 30（四捨五入）；健保依法按月計收，不按日試算</span>
      </div>
      <div class="adjust-bar">
        <label class="field" style="flex: 1 1 320px">
          <span class="field-label">調整原因（有調整時必填）</span>
          <input
            v-model="adjDraft.reason"
            class="input"
            :class="{ invalid: adjErrors.includes('請輸入調整原因') }"
            :maxlength="ADJ_REASON_MAX"
            placeholder="例：115/10/16 到職"
            :disabled="adjLocked"
          />
        </label>
        <button
          type="button"
          class="btn"
          :disabled="adjLocked || (savedAdjustments.length === 0 && !adjDirty)"
          @click="onClearAdjustments"
        >
          清除調整
        </button>
        <button type="button" class="btn btn-primary" :disabled="adjLocked || !adjDirty" @click="onSaveAdjustments">
          {{ savingAdj ? '儲存中…' : '儲存調整' }}
        </button>
      </div>
      <div v-if="isDirty && adjDirty && !readonly" class="alert alert-warning">
        人員資料有未儲存的變更，請先儲存人員資料再儲存金額調整。
      </div>
      <div v-else-if="adjDirty && adjErrors.length > 0 && !readonly" class="alert alert-warning">
        <div v-for="e in adjErrors" :key="e">{{ e }}</div>
      </div>
    </div>

    <div class="section-head">
      <h4>階梯拆帳明細</h4>
      <span v-if="split.bracketMissing" class="tag tag-warn">該年度無級距資料，無法計算</span>
      <span v-else-if="split.healthOnly" class="tag tag-public">公健：只計健保（勞保、勞退為 0）</span>
    </div>
    <SplitStepTable :result="split" />

    <div class="editor-actions">
      <button type="button" class="btn" :disabled="locked || !isDirty" @click="resetDraft">還原變更</button>
      <button type="submit" class="btn btn-primary" :disabled="locked || !isDirty">
        {{ saving ? '儲存中…' : isNew ? '新增人員' : '儲存' }}
      </button>
    </div>
  </form>
</template>
