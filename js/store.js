// ============================================================
// 모두의 재고장 — 저장소(IndexedDB) + 공용 동기화(Supabase REST)
// ------------------------------------------------------------
//  · 이 기기의 IndexedDB 가 화면의 원본입니다(빠르고 오프라인에도 끊김 없음).
//  · js/config.js 에 Supabase URL·Publishable key 가 있고, 기기에 약국 코드가 들어 있으면
//    "공용 모드"로 동작합니다(외부 라이브러리 없이 fetch REST 만 사용).
//      1) 저장 → 이 기기에 먼저 저장(대기 표시) → Supabase inventory_records 로 올리기
//         · 실패(오프라인·코드 오류 등)하면 대기 상태로 남아 있다가 연결되면 자동 재전송
//      2) 삭제 → 이 기기에서 바로 빼고 → Supabase 는 deleted_at 소프트 삭제(PATCH)
//         · 실패하면 삭제 대기 목록(localStorage)에 남겨 두고 재전송
//      3) 동기화 → 처음엔 전체(deleted_at is null) 받고, 그 뒤엔 10초마다
//         updated_at >= (마지막 서버 시각) 인 행만 증분으로 받아 옵니다.
//         · 소프트 삭제 행도 증분으로 내려와 목록에서 빠집니다.
//         · 화면 복귀·재접속(focus / visibilitychange / online) 때도 즉시 한 번 맞춥니다.
//  · 모든 요청에 약국 코드 헤더 `x-inventory-code` 를 붙이며, 서버 RLS 가 이 코드(해시)를
//    확인합니다(supabase/schema.sql). 약국 코드가 없거나 틀리면 화면은 로컬 전용으로 남습니다.
// ============================================================
import { INVENTORY_CONFIG } from './config.js';

const DB_NAME = 'modoo_inventory';
const STORE = 'records';
const DB_VER = 1;
const FALLBACK_KEY = 'modoo_inv_records_fallback_v1';
const CODE_KEY = 'modoo_inv_access_code_v1';
const TOMB_KEY = 'modoo_inv_tombstones_v1';
const SYNC_META_KEY = 'modoo_inv_sync_meta_v1';
const STAFF_KEY = 'modoo_inv_staff_v1';
const AREAS_KEY = 'modoo_inv_areas_v1';
// 항목별 업로드 실패 기록·재시도 백오프 (v2.9.1)
const ITEM_ERR_KEY = 'modoo_inv_item_errors_v1';

const CFG = INVENTORY_CONFIG || {};
const SUPABASE_URL = String(CFG.supabaseUrl || '').trim().replace(/\/+$/, '');
const PUBLISHABLE_KEY = String(CFG.publishableKey || '').trim();
const TABLE = String(CFG.table || 'inventory_records').replace(/[^a-zA-Z0-9_]/g, '') || 'inventory_records';
const POLL_SECONDS = Math.max(3, Number(CFG.pollSeconds) || 10);
const THUMB_MAX_CHARS = 118000;

// ============================================================
// 1. 설정 · 약국 코드
// ============================================================
export function isConfigured() {
  if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(SUPABASE_URL)) return false;
  if (PUBLISHABLE_KEY.length < 20) return false;
  if (/YOUR|PLACEHOLDER|여기에|xxxx/i.test(PUBLISHABLE_KEY)) return false;
  return true;
}

export function getAccessCode() {
  try { return String(localStorage.getItem(CODE_KEY) || '').trim(); } catch (_) { return ''; }
}
export function setAccessCode(code) {
  try { localStorage.setItem(CODE_KEY, String(code || '').trim()); } catch (_) {}
}
export function clearAccessCode() {
  try { localStorage.removeItem(CODE_KEY); } catch (_) {}
}

/** 공용 모드 = 공용 설정 완료 + 약국 코드 입력됨 */
export function isRemote() {
  return isConfigured() && !!getAccessCode();
}

// ============================================================
// 2. 이 기기 저장 (IndexedDB · 실패 시 localStorage)
// ============================================================
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no-idb')); return; }
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id' });
        os.createIndex('savedAt', 'savedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('aborted'));
  });
}

function fallbackList() {
  try { return JSON.parse(localStorage.getItem(FALLBACK_KEY) || '[]'); } catch (_) { return []; }
}
function fallbackSave(list) {
  try { localStorage.setItem(FALLBACK_KEY, JSON.stringify(list)); } catch (_) {}
}

async function idbPut(rec) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(rec);
    await txDone(tx);
  } catch (_) {
    const list = fallbackList().filter((r) => r.id !== rec.id);
    list.push(rec);
    fallbackSave(list);
  }
}

async function idbGet(id) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (_) {
    return fallbackList().find((r) => r.id === id) || null;
  }
}

async function idbAll() {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch (_) {
    return fallbackList();
  }
}

async function idbDelete(id) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    await txDone(tx);
  } catch (_) {
    fallbackSave(fallbackList().filter((r) => r.id !== id));
  }
}

// 내부 표시용 필드(_sync, _origin, _serverUpdatedAt)는 밖으로 내보내지 않습니다.
function publicRecord(r) {
  const out = {};
  for (const k of Object.keys(r)) {
    if (k.charCodeAt(0) !== 95) out[k] = r[k];
  }
  return out;
}

// ============================================================
// 3. 레코드 ↔ DB 행 변환
// ============================================================
function isoOr(v, def) {
  const d = new Date(v);
  return isNaN(d.getTime()) ? def : d.toISOString();
}
function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function clampInt(v, min, max) {
  const n = intOrNull(v);
  if (n === null) return null;
  if (min !== null && n < min) return min;
  if (max !== null && n > max) return max;
  return n;
}

// schema.sql 의 inventory_records CHECK 제약과 1:1로 맞춘 행 값 (넘치거나 비면 서버가 400/23514 로 거부합니다)
export function recToRow(r) {
  const isPill = r.kind === 'pill';
  const isShelf = r.kind === 'shelf';
  const thumbRaw = r.thumb ? String(r.thumb) : '';
  const thumb = /^data:image\//.test(thumbRaw) && thumbRaw.length >= 22 && thumbRaw.length <= THUMB_MAX_CHARS
    ? thumbRaw : null;
  const nameRaw = String(r.drugName || '').trim();
  const nowIso = new Date().toISOString();
  const row = {
    id: String(r.id || '').slice(0, 64),
    kind: isPill ? 'pill' : 'shelf',
    group_id: r.groupId ? String(r.groupId).slice(0, 64) : null,
    drug_code: String(r.drugCode || '').slice(0, 24),
    drug_name: (nameRaw || '(약품명 없음)').slice(0, 120),
    spec: String(r.spec || '').slice(0, 80),
    qty: isPill ? (clampInt(r.qty, 0, 1000000) ?? 0) : null,
    detected_qty: isPill ? clampInt(r.detectedQty, 0, 1000000) : null,
    opened: isPill ? !!r.opened : null,
    width: isShelf ? clampInt(r.width, 1, 99) : null,
    depth: isShelf ? clampInt(r.depth, 1, 99) : null,
    height: isShelf ? clampInt(r.height, 1, 99) : null,
    empty: isShelf ? Math.max(0, intOrNull(r.empty) ?? 0) : 0,
    full_bottles: isShelf ? clampInt(r.fullBottles, 0, null) : null,
    open_qty: isShelf ? Math.max(0, intOrNull(r.openQty) ?? 0) : 0,
    unit: String(r.unit || '정').slice(0, 10) || '정',
    pack_size: isShelf ? (() => { const v = intOrNull(r.packSize); return v !== null && v > 0 ? v : null; })() : null,
    total_qty: isShelf ? clampInt(r.totalQty, 0, null) : null,
    zero_state: (r.zeroState === 'ok' || r.zeroState === 'hold') ? r.zeroState : null,
    staff: String(r.staff || '').slice(0, 40),
    area: String(r.area || '').slice(0, 80),
    taken_at: isoOr(r.takenAt, nowIso),
    taken_source: r.takenSource === 'exif' ? 'exif' : 'now',
    saved_at: isoOr(r.savedAt, nowIso),
    note: String(r.note || '').slice(0, 300),
    thumb_data: thumb,
  };
  // 스키마 제약에 걸릴 수 있는 값은 미리 안전하게 맞춥니다
  if (row.kind === 'pill' && (row.qty === null || row.qty < 0)) row.qty = 0;
  if (row.kind === 'shelf') {
    for (const k of ['width', 'depth', 'height']) {
      if (row[k] === null || row[k] < 1) row[k] = 1;
      if (row[k] > 99) row[k] = 99;
    }
    if (row.pack_size !== null && row.pack_size <= 0) row.pack_size = null;
  }
  return row;
}

// schema.sql 의 UPDATE 컬럼 권한에서 뺀 칸들 (id · kind · created_at).
//  · 예전 PATCH 는 kind 를 함께 보냈는데 UPDATE 권한이 없어서, 약국 코드가 맞아도
//    42501(권한 거부)이 나고 앱이 그것을 '약국 코드가 맞지 않아요'로 오인했습니다.
//  · 그 결과 10초마다 🟢 연결됨 ↔ 🔴 약국 코드가 맞지 않아요 로 깜빡였습니다.
export const NON_UPDATABLE_COLS = ['id', 'kind', 'created_at'];
export function rowToPatch(row) {
  const patch = {};
  for (const k of Object.keys(row)) {
    if (NON_UPDATABLE_COLS.indexOf(k) === -1) patch[k] = row[k];
  }
  return patch;
}

export function rowToRec(row) {
  const rec = {
    id: row.id,
    kind: row.kind === 'pill' ? 'pill' : 'shelf',
    drugCode: row.drug_code || '',
    drugName: row.drug_name || '',
    spec: row.spec || '',
    staff: row.staff || '',
    area: row.area || '',
    takenAt: row.taken_at || new Date().toISOString(),
    takenSource: row.taken_source === 'exif' ? 'exif' : 'now',
    savedAt: row.saved_at || new Date().toISOString(),
    zeroState: (row.zero_state === 'ok' || row.zero_state === 'hold') ? row.zero_state : null,
    note: row.note || '',
    thumb: row.thumb_data || null,
    updatedAt: row.updated_at || row.saved_at,
    _origin: 'server',
    _sync: 'synced',
    _serverUpdatedAt: row.updated_at || row.saved_at,
  };
  if (rec.kind === 'pill') {
    rec.qty = row.qty ?? 0;
    rec.detectedQty = row.detected_qty ?? 0;
    rec.opened = !!row.opened;
  } else {
    rec.groupId = row.group_id || null;
    rec.width = row.width ?? 1;
    rec.depth = row.depth ?? 1;
    rec.height = row.height ?? 1;
    rec.empty = row.empty ?? 0;
    rec.fullBottles = row.full_bottles ?? 0;
    rec.openQty = row.open_qty ?? 0;
    rec.unit = row.unit || '정';
    rec.packSize = row.pack_size ?? null;
    rec.totalQty = row.total_qty ?? null;
  }
  return rec;
}

// ============================================================
// 4. Supabase REST (외부 라이브러리 없음)
// ============================================================
function classifyError(status, data) {
  const code = data && data.code ? String(data.code) : '';
  const msg = data && (data.message || data.msg || data.error_description || data.error)
    ? String(data.message || data.msg || data.error_description || data.error) : '';
  if (status === 401 || status === 403 || code === '42501' || /row-level security|permission denied/i.test(msg)) return 'bad-code';
  if (code === 'PGRST205' || code === '42P01' || /could not find the table|does not exist/i.test(msg)) return 'no-table';
  if (status === 413) return 'too-big';
  if (status === 409 || code === '23505') return 'duplicate';
  if (code === 'PGRST202' || /could not find the function/i.test(msg)) return 'no-table';
  if (status === 404) return 'not-found';
  if (code === '23514' || code === '23502' || code === '23503' || code === '22P02') return 'invalid';
  return 'error';
}

function httpStatusOf(err) {
  return err && typeof err.status === 'number' ? err.status : null;
}
function dbCodeOf(err) {
  const d = err && err.data;
  return (d && typeof d === 'object' && d.code) ? String(d.code) : '';
}
function dbMessageOf(err) {
  const d = err && err.data;
  if (!d) return '';
  if (typeof d === 'string') return d.replace(/\s+/g, ' ').trim().slice(0, 140);
  const m = d.message || d.msg || d.error_description || d.error || d.details || d.hint || '';
  return String(m).replace(/\s+/g, ' ').trim().slice(0, 140);
}
function technicalTag(err) {
  const parts = [];
  const st = httpStatusOf(err);
  if (st) parts.push(`HTTP ${st}`);
  const dc = dbCodeOf(err);
  if (dc) parts.push(dc);
  const dm = dbMessageOf(err);
  if (dm && dm.length <= 90) parts.push(dm);
  return parts.length ? ` (${parts.join(' · ')})` : '';
}

/** 개별 항목 실패의 사람이 읽는 원인 + HTTP·DB 오류 코드 (진단 문구) */
export function describeItemError(err) {
  const code = err && err.code;
  const dc = dbCodeOf(err);
  const tag = technicalTag(err);
  if (code === 'offline') return '오프라인이라 아직 못 올렸어요';
  if (code === 'too-big') return `사진 용량이 커서 서버가 받지 않았어요${tag}`;
  if (code === 'duplicate') return `같은 번호의 기록이 서버에 이미 있어요${tag}`;
  if (code === 'no-table') return `공용 재고장 테이블을 찾지 못했어요${tag}`;
  if (code === 'invalid') return `서버 규칙에 맞지 않는 값이에요${tag}`;
  if (code === 'bad-code') {
    if (dc === '42501' || /permission denied/i.test(dbMessageOf(err))) {
      return `서버가 이 기록의 저장 권한을 거부했어요${tag}`;
    }
    return `서버가 요청을 거부했어요${tag}`;
  }
  if (httpStatusOf(err)) return `서버가 오류를 돌려줬어요${tag}`;
  return '공용 연결에 문제가 생겼어요';
}

async function rest(method, path, { body, prefer, code, timeoutMs = 15000 } = {}) {
  const headers = { apikey: PUBLISHABLE_KEY, Accept: 'application/json' };
  const c = code !== undefined ? code : getAccessCode();
  if (c) headers['x-inventory-code'] = c;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (prefer) headers['Prefer'] = prefer;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  init.signal = ctl.signal;

  let res;
  try {
    res = await fetch(SUPABASE_URL + path, init);
  } catch (_) {
    clearTimeout(timer);
    const err = new Error('offline');
    err.code = 'offline';
    throw err;
  }
  clearTimeout(timer);

  let data = null;
  if (res.status !== 204) {
    try {
      const ct = res.headers.get('content-type') || '';
      data = ct.indexOf('application/json') !== -1 ? await res.json() : await res.text();
    } catch (_) { data = null; }
  }
  if (!res.ok) {
    const err = new Error(`http-${res.status}`);
    err.status = res.status;
    err.data = data;
    err.code = classifyError(res.status, data);
    throw err;
  }
  return data;
}

function describeError(err) {
  const code = err && err.code;
  if (code === 'offline') return '오프라인 — 이 기기에 저장했어요. 연결되면 자동으로 올라가요.';
  if (code === 'bad-code') return '약국 코드가 맞지 않아요. 기록 탭의 공용 연결에서 코드를 확인해 주세요.';
  if (code === 'no-table') return '공용 재고장 테이블이 아직 없어요. Supabase에서 schema.sql을 먼저 실행해 주세요.';
  if (code === 'too-big') return '사진이 너무 커서 공용으로 올리지 못했어요.';
  return '공용 연결에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.';
}

// ============================================================
// 5. 동기화 상태
// ============================================================
const syncState = {
  configured: isConfigured(),
  codeSet: !!getAccessCode(),
  mode: 'local',      // 'unconfigured' | 'need-code' | 'connecting' | 'remote' | 'blocked'
  verified: false,
  busy: false,
  online: (typeof navigator === 'undefined') ? true : navigator.onLine !== false,
  lastSyncAt: null,
  pendingRecords: 0,
  tombstones: getTombstones().length,
  itemErrors: [],     // 못 올린 항목별 진단 [{ id, drugName, detail, status, dbCode, attempts, at, nextRetryAt }]
  error: null,        // { code, message } | null
};

let lastStatus = null;
const listeners = { onChange: null, onStatus: null };
let started = false;
let inFlight = false;
let pollTimer = null;

function buildStatus() {
  const s = syncState;
  let mode = s.mode;
  if (!s.configured) mode = 'unconfigured';
  else if (!s.codeSet) mode = 'need-code';
  else if (s.verified) mode = 'remote';
  else if (s.mode === 'connecting') mode = 'connecting';
  else if (s.error && (s.error.code === 'bad-code' || s.error.code === 'no-table')) mode = 'blocked';
  lastStatus = { ...s, mode };
  return lastStatus;
}

function emitStatus(patch) {
  if (patch) Object.assign(syncState, patch);
  const st = buildStatus();
  try { if (listeners.onStatus) listeners.onStatus(st); } catch (_) {}
  return st;
}

function emitChange() {
  try { if (listeners.onChange) listeners.onChange(); } catch (_) {}
}

export function getSyncStatus() {
  return lastStatus || buildStatus();
}

async function refreshPendingCount() {
  let pend = 0;
  const pendingIds = new Set();
  try {
    const all = await idbAll();
    for (const r of all) if (r._sync === 'pending') { pend++; pendingIds.add(r.id); }
  } catch (_) {}
  syncState.pendingRecords = pend;
  syncState.tombstones = getTombstones().length;
  const tombIds = new Set(getTombstones().map((t) => t.id));
  const keep = (e) => (e.kind === 'tombstone' ? tombIds.has(e.id) : pendingIds.has(e.id));
  syncState.itemErrors = currentItemErrors().filter(keep);
  // 더 이상 대기 중이 아닌 항목의 실패 기록은 정리
  const m = getItemErrorMap();
  let touched = false;
  for (const k of Object.keys(m)) {
    if (m[k] && !keep(m[k])) { delete m[k]; touched = true; }
  }
  if (touched) saveItemErrorMap(m);
}

// ---------- 워터마크(마지막 서버 updated_at) ----------
function getWatermark() {
  try {
    const j = JSON.parse(localStorage.getItem(SYNC_META_KEY) || '{}');
    return j && typeof j.watermark === 'string' && j.watermark ? j.watermark : null;
  } catch (_) { return null; }
}
function setWatermark(iso) {
  try { localStorage.setItem(SYNC_META_KEY, JSON.stringify({ watermark: iso || null })); } catch (_) {}
}
function noteServerVersion(iso) {
  if (!iso) return;
  const cur = getWatermark();
  if (!cur || String(iso) > cur) setWatermark(iso);
}

// ---------- 삭제 대기 목록 ----------
function getTombstones() {
  try { return JSON.parse(localStorage.getItem(TOMB_KEY) || '[]'); } catch (_) { return []; }
}
function saveTombstones(list) {
  try { localStorage.setItem(TOMB_KEY, JSON.stringify(list)); } catch (_) {}
}
function addTombstone(id, at) {
  const l = getTombstones().filter((t) => t.id !== id);
  l.push({ id, at });
  saveTombstones(l);
  syncState.tombstones = l.length;
}

// ---------- 항목별 실패 기록 · 재시도 백오프 (v2.9.1) ----------
//  · 실패한 항목 하나 때문에 다른 항목까지 막히지 않게 하고, 같은 항목을 10초마다
//    무한 재시도하지 않도록 항목별로 30초 → 60초 → 120초 → 최대 5분 쉬어 갑니다.
//  · 수동 새로고침(지금 새로고침)은 백오프를 무시하고 바로 다시 시도합니다.
function getItemErrorMap() {
  try {
    const j = JSON.parse(localStorage.getItem(ITEM_ERR_KEY) || '{}');
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (_) { return {}; }
}
function saveItemErrorMap(map) {
  try { localStorage.setItem(ITEM_ERR_KEY, JSON.stringify(map)); } catch (_) {}
}
function clearItemError(id) {
  const m = getItemErrorMap();
  if (Object.prototype.hasOwnProperty.call(m, id)) { delete m[id]; saveItemErrorMap(m); }
}
function clearItemErrorsByCode(code) {
  const m = getItemErrorMap();
  let touched = false;
  for (const k of Object.keys(m)) {
    if (m[k] && m[k].code === code) { delete m[k]; touched = true; }
  }
  if (touched) saveItemErrorMap(m);
}
const ITEM_BACKOFF_BASE_MS = 30 * 1000;
const ITEM_BACKOFF_MAX_MS = 5 * 60 * 1000;
function recordItemError(recLike, err) {
  const m = getItemErrorMap();
  const prev = m[recLike.id] || null;
  const attempts = ((prev && Number(prev.attempts)) || 0) + 1;
  const delay = Math.min(ITEM_BACKOFF_MAX_MS, ITEM_BACKOFF_BASE_MS * Math.pow(2, Math.min(attempts - 1, 4)));
  const entry = {
    id: recLike.id,
    drugName: String(recLike.drugName || '(약품명 없음)').slice(0, 60),
    kind: recLike.kind || '',
    code: (err && err.code) || 'error',
    status: httpStatusOf(err),
    dbCode: dbCodeOf(err),
    dbMessage: dbMessageOf(err),
    detail: describeItemError(err),
    attempts,
    at: new Date().toISOString(),
    nextRetryAt: Date.now() + delay,
  };
  m[recLike.id] = entry;
  saveItemErrorMap(m);
  return entry;
}
function currentItemErrors() {
  const m = getItemErrorMap();
  return Object.values(m)
    .filter((e) => e && e.id)
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, 8)
    .map((e) => ({ ...e }));
}
function buildItemErrorSummary() {
  const list = currentItemErrors();
  if (!list.length) return null;
  const first = list.find((e) => e.kind !== 'tombstone') || list[0];
  const more = list.length > 1 ? ` 외 ${list.length - 1}건` : '';
  if (first.kind === 'tombstone') {
    return { code: 'item-error', message: `삭제한 기록을 서버에 반영하지 못했어요 — ${first.detail}${more}` };
  }
  return { code: 'item-error', message: `'${first.drugName}' 저장을 서버가 받지 않았어요 — ${first.detail}${more}` };
}

// ============================================================
// 6. 밀어 올리기 · 당겨 오기
// ============================================================
async function pushRecordOrThrow(rec) {
  const row = recToRow(rec);
  let out;
  try {
    out = await rest('POST', `/rest/v1/${TABLE}`, { body: row, prefer: 'return=representation' });
  } catch (err) {
    if (err.code === 'duplicate') {
      // 이미 있는 id(오프라인 재전송·기존 기록 수정 등) → 같은 행을 고쳐 씁니다.
      //  · id·kind·created_at 은 UPDATE 컬럼 권한이 없어 PATCH 에 넣으면 42501 이 납니다 → 빼고 보냅니다.
      const patch = rowToPatch(row);
      out = await rest('PATCH', `/rest/v1/${TABLE}?id=eq.${encodeURIComponent(row.id)}`, {
        body: patch, prefer: 'return=representation',
      });
    } else {
      throw err;
    }
  }
  const saved = Array.isArray(out) ? out[0] : out;
  const upd = (saved && saved.updated_at) ? saved.updated_at : new Date().toISOString();
  const cur = await idbGet(rec.id);
  if (cur && cur._sync === 'pending') {
    cur._sync = 'synced';
    cur._origin = cur._origin || 'local';
    cur._serverUpdatedAt = upd;
    cur.updatedAt = upd;
    await idbPut(cur);
  }
  noteServerVersion(upd);
  return saved;
}

const inflightPush = new Map();

// 같은 기록을 putRecord(저장 직후)와 주기 동기화(flushPending)가 동시에 올리려 할 때
// 두 번 보내지 않도록 한 번의 약속을 함께 기다립니다.
function pushOnce(rec) {
  if (inflightPush.has(rec.id)) return inflightPush.get(rec.id);
  const p = pushRecordOrThrow(rec).finally(() => { inflightPush.delete(rec.id); });
  inflightPush.set(rec.id, p);
  return p;
}

async function flushPending({ force = false } = {}) {
  const all = await idbAll();
  const pend = all.filter((r) => r._sync === 'pending')
    .sort((a, b) => String(a.savedAt || '').localeCompare(String(b.savedAt || '')));
  const failed = [];
  let uploaded = 0;
  const now = Date.now();
  for (const rec of pend) {
    const info = getItemErrorMap()[rec.id];
    if (!force && info && Number(info.nextRetryAt) > now) continue; // 백오프 중 — 이번 주기에는 건너뜀
    try {
      await pushOnce(rec);
      clearItemError(rec.id);
      uploaded++;
    } catch (err) {
      const c = err && err.code;
      if (c === 'offline' || c === 'no-table') {
        // 연결·테이블 문제는 항목 탓이 아니므로 항목 실패로 기록하지 않고 전체를 멈춥니다
        failed.push({ rec, err, item: null });
        break;
      }
      // 항목 하나가 거부돼도 나머지 항목은 계속 올립니다 (예전에는 첫 실패에서 전체 중단)
      const entry = recordItemError(rec, err);
      failed.push({ rec, err, item: entry });
    }
  }
  return { total: pend.length, uploaded, failed };
}

async function flushTombstones() {
  const list = getTombstones();
  if (!list.length) return { total: 0, uploaded: 0, failed: [] };
  const remain = [];
  const failed = [];
  let uploaded = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    try {
      await rest('PATCH', `/rest/v1/${TABLE}?id=eq.${encodeURIComponent(t.id)}`, {
        body: { deleted_at: t.at || new Date().toISOString() },
        prefer: 'return=representation',
        timeoutMs: 8000,
      });
      clearItemError(t.id);
      uploaded++;
    } catch (err) {
      const c = err && err.code;
      remain.push(t);
      if (c === 'offline' || c === 'no-table') {
        for (let j = i + 1; j < list.length; j++) remain.push(list[j]);
        failed.push({ tomb: t, err, item: null });
        break;
      }
      if (c === 'bad-code') {
        const entry = recordItemError({ id: t.id, drugName: '(삭제 대기 기록)', kind: 'tombstone' }, err);
        failed.push({ tomb: t, err, item: entry });
      }
      // 그 밖의 일시 오류는 예전처럼 다음 주기에 다시 시도
    }
  }
  saveTombstones(remain);
  syncState.tombstones = remain.length;
  return { total: list.length, uploaded, failed };
}

async function pullFull() {
  const rows = await rest('GET', `/rest/v1/${TABLE}?select=*&deleted_at=is.null&order=saved_at.desc`, { timeoutMs: 25000 });
  const list = Array.isArray(rows) ? rows : [];
  const local = await idbAll();
  const localMap = new Map(local.map((r) => [r.id, r]));
  let changed = 0;

  for (const row of list) {
    const cur = localMap.get(row.id);
    if (cur && cur._sync === 'pending') { localMap.delete(row.id); continue; } // 아직 못 올린 내 기록 우선
    await idbPut(rowToRec(row));
    changed++;
    localMap.delete(row.id);
  }
  // 서버에서 사라진(소프트 삭제된) 기록 정리 — 서버와 동기화된 기록만
  for (const [id, cur] of localMap.entries()) {
    if (cur._sync === 'synced' || cur._origin === 'server') {
      await idbDelete(id);
      changed++;
    }
  }
  let maxUpd = null;
  for (const row of list) {
    if (row.updated_at && (!maxUpd || String(row.updated_at) > maxUpd)) maxUpd = row.updated_at;
  }
  setWatermark(maxUpd);
  return changed;
}

async function pullIncremental() {
  const wm = getWatermark();
  if (!wm) return pullFull();
  let changed = 0;
  let guard = 0;
  let cursor = wm;
  while (guard++ < 5) {
    const rows = await rest(
      'GET',
      `/rest/v1/${TABLE}?select=*&updated_at=gte.${encodeURIComponent(cursor)}&order=updated_at.asc&limit=300`,
      { timeoutMs: 25000 },
    );
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) break;
    const local = await idbAll();
    const localMap = new Map(local.map((r) => [r.id, r]));
    let maxUpd = cursor;
    for (const row of list) {
      if (row.updated_at && String(row.updated_at) > maxUpd) maxUpd = row.updated_at;
      const cur = localMap.get(row.id);
      if (row.deleted_at) {
        if (cur && cur._sync === 'pending') continue;
        if (cur) { await idbDelete(row.id); changed++; }
        continue;
      }
      if (cur && cur._sync === 'pending') continue;
      if (cur && cur._origin === 'server' && cur._serverUpdatedAt === row.updated_at && !row.deleted_at) continue;
      await idbPut(rowToRec(row));
      changed++;
    }
    const advanced = maxUpd !== cursor;
    cursor = maxUpd;
    setWatermark(cursor);
    if (!advanced || list.length < 300) break;
  }
  return changed;
}

// ============================================================
// 7. 동기화 실행 · 주기 · 이벤트
// ============================================================
async function verifyCodeRemote(code) {
  const data = await rest('POST', '/rest/v1/rpc/inventory_has_access', { body: {}, code, timeoutMs: 10000 });
  return data === true;
}

export async function connectWithCode(rawCode) {
  if (!isConfigured()) {
    return { ok: false, message: '공용 연결 설정(js/config.js)이 아직 안 되어 있어요.' };
  }
  const code = String(rawCode || '').trim();
  if (code.length < 4) return { ok: false, message: '약국 코드를 입력해 주세요.' };
  try {
    const ok = await verifyCodeRemote(code);
    if (!ok) return { ok: false, message: '약국 코드가 맞지 않아요. 다시 확인해 주세요.' };
  } catch (err) {
    if (err.code === 'no-table') {
      return { ok: false, message: '공용 재고장 테이블이 아직 없어요. Supabase에서 schema.sql을 먼저 실행해 주세요.' };
    }
    if (err.code === 'offline') return { ok: false, message: '인터넷 연결을 확인해 주세요.' };
    return { ok: false, message: '약국 코드를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.' };
  }
  setAccessCode(code);
  syncState.codeSet = true;
  syncState.verified = true;
  syncState.mode = 'remote';
  syncState.error = null;
  emitStatus();
  await syncTick();
  return { ok: true };
}

async function syncTick(opts = {}) {
  if (inFlight) return;
  if (!isConfigured()) { emitStatus(); return; }
  if (!getAccessCode()) { syncState.codeSet = false; syncState.verified = false; emitStatus(); return; }
  inFlight = true;
  emitStatus({ codeSet: true, busy: true });

  let err = null;
  try {
    const online = (typeof navigator === 'undefined') ? true : navigator.onLine !== false;
    if (!online) {
      const e = new Error('offline'); e.code = 'offline'; throw e;
    }
    if (!syncState.verified) {
      const ok = await verifyCodeRemote(getAccessCode());
      if (!ok) {
        const e = new Error('bad-code'); e.code = 'bad-code'; throw e;
      }
      emitStatus({ verified: true, mode: 'remote', error: null });
    }

    const tombRes = await flushTombstones();
    const pendRes = await flushPending({ force: !!opts.force });

    let pullErr = null;
    let changed = 0;
    try {
      changed = await pullIncremental();
    } catch (e2) {
      pullErr = e2;
    }

    const allFailed = [...pendRes.failed, ...tombRes.failed];

    // 1) 오프라인 · 테이블 없음 → 연결 상태 문제로 처리 (예전과 같음)
    if (allFailed.some((f) => f.err && f.err.code === 'offline') || (pullErr && pullErr.code === 'offline')) {
      const e = new Error('offline'); e.code = 'offline'; throw e;
    }
    const noTable = allFailed.find((f) => f.err && f.err.code === 'no-table') || (pullErr && pullErr.code === 'no-table' ? pullErr : null);
    if (noTable) throw noTable;

    // 2) 401/403/42501 은 '약국 코드가 틀렸다'일 수도 있지만, 코드는 맞는데
    //    개별 항목의 권한·값 문제로 거부된 것일 수도 있습니다.
    //    → 무조건 🔴 로 뒤집지 말고, 서버에 코드를 1회 재확인해서 '진짜 틀렸을 때만' 🔴.
    const suspicious = [];
    for (const f of allFailed) {
      if (f.err && f.err.code === 'bad-code') suspicious.push(f.err);
    }
    if (pullErr && pullErr.code === 'bad-code') suspicious.push(pullErr);

    if (suspicious.length) {
      let confirmedBad = false;
      let verifyErr = null;
      try {
        const ok = await verifyCodeRemote(getAccessCode());
        confirmedBad = (ok === false);
      } catch (ve) {
        verifyErr = ve;
      }
      if (confirmedBad) {
        // 진짜로 코드가 폐기·변경됨 → 그때만 🔴 '약국 코드가 맞지 않아요'
        clearItemErrorsByCode('bad-code');
        const e = new Error('bad-code'); e.code = 'bad-code';
        e.status = suspicious[0].status; e.data = suspicious[0].data;
        throw e;
      }
      if (verifyErr) {
        if (verifyErr.code === 'no-table' || verifyErr.code === 'offline') throw verifyErr;
        if (verifyErr.code === 'bad-code') {
          const e = new Error('bad-code'); e.code = 'bad-code'; throw e;
        }
        // 코드 확인 자체가 실패(서버 일시 오류)하면 🔴 로 뒤집지 않고 진단만 남깁니다
      }
      // 코드는 유효함 → 🟢 연결 유지. 개별 항목 오류를 진단 문구로 보여 줍니다.
      if (pullErr && pullErr.code === 'bad-code') {
        err = { code: 'item-error', message: `공용 기록을 받아오지 못했어요 — ${describeItemError(pullErr)}` };
      }
    } else if (pullErr) {
      err = { code: 'item-error', message: `공용 기록을 받아오지 못했어요 — ${describeItemError(pullErr)}` };
    }

    await refreshPendingCount().catch(() => {});

    if (!err) err = buildItemErrorSummary();

    if (!err) {
      emitStatus({ lastSyncAt: new Date().toISOString(), error: null });
    } else {
      emitStatus({ error: err });
    }
    if (changed > 0) emitChange();
  } catch (e) {
    err = { code: (e && e.code) || 'error', message: describeError(e) };
    if (err.code === 'bad-code' || err.code === 'no-table') {
      emitStatus({ verified: false, mode: 'blocked', error: err });
    }
  } finally {
    await refreshPendingCount().catch(() => {});
    inFlight = false;
    emitStatus({
      busy: false,
      error: err,
      itemErrors: currentItemErrors(),
      online: (typeof navigator === 'undefined') ? true : navigator.onLine !== false,
    });
  }
}

/** 지금 한 번 맞추기 (수동 새로고침 버튼 · 테스트용) — 항목 백오프를 무시하고 바로 재시도 */
export async function refreshNow() {
  await syncTick({ force: true });
  return getSyncStatus();
}

/** 앱 시작 시 한 번 호출: 상태 알림 연결 + 주기/이벤트 동기화 시작 */
export function startSync({ onChange, onStatus } = {}) {
  listeners.onChange = onChange || null;
  listeners.onStatus = onStatus || null;
  if (!started) {
    started = true;
    window.addEventListener('online', () => { emitStatus({ online: true }); syncTick(); });
    window.addEventListener('offline', () => emitStatus({ online: false }));
    window.addEventListener('focus', () => { if (document.visibilityState !== 'hidden') syncTick(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncTick(); });
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      syncTick();
    }, POLL_SECONDS * 1000);
  }
  syncState.configured = isConfigured();
  syncState.codeSet = !!getAccessCode();
  refreshPendingCount().catch(() => {});
  if (!isConfigured()) { syncState.mode = 'unconfigured'; syncState.verified = false; emitStatus(); return; }
  if (!getAccessCode()) { syncState.mode = 'need-code'; syncState.verified = false; emitStatus(); return; }
  syncState.mode = 'connecting';
  emitStatus();
  syncTick();
}

/** 테스트/디버그용: 지금 상태를 강제로 다시 알립니다 */
export function resyncStatus() {
  return emitStatus();
}

// ============================================================
// 8. 앱이 쓰는 저장/삭제/조회 (기존 함수 이름·인자 그대로)
// ============================================================
export async function putRecord(rec) {
  const nowIso = new Date().toISOString();
  const local = publicRecord(rec);
  local.updatedAt = nowIso;
  if (isRemote()) local._sync = 'pending';
  await idbPut(local);

  if (!isRemote()) return { synced: false, pending: false };

  try {
    await pushOnce(local);
    clearItemError(local.id);
    await refreshPendingCount();
    emitStatus({ error: buildItemErrorSummary(), itemErrors: currentItemErrors() });
    return { synced: true, pending: false };
  } catch (err) {
    const c = err && err.code;
    let errInfo;
    if (c === 'offline' || c === 'no-table') {
      errInfo = { code: c, message: describeError(err) };
    } else {
      const entry = recordItemError(local, err);
      errInfo = { code: 'item-error', message: `'${entry.drugName}' 저장을 서버가 받지 않았어요 — ${entry.detail}` };
    }
    await refreshPendingCount();
    emitStatus({ error: errInfo, itemErrors: currentItemErrors() });
    return { synced: false, pending: true };
  }
}

export async function getAllRecords() {
  const all = await idbAll();
  return all.map(publicRecord);
}

export async function deleteRecord(id) {
  const rec = await idbGet(id).catch(() => null);
  await idbDelete(id);
  if (!rec || !isRemote()) {
    await refreshPendingCount().catch(() => {});
    emitStatus();
    return { synced: true };
  }
  if (rec._sync === 'pending') {
    // 서버에 올라간 적 없는 기록 → 이 기기에서 지우면 끝
    await refreshPendingCount().catch(() => {});
    emitStatus();
    return { synced: true };
  }
  const at = new Date().toISOString();
  try {
    await rest('PATCH', `/rest/v1/${TABLE}?id=eq.${encodeURIComponent(id)}`, {
      body: { deleted_at: at }, prefer: 'return=representation',
    });
    clearItemError(id);
    emitStatus({ error: buildItemErrorSummary(), itemErrors: currentItemErrors() });
    return { synced: true };
  } catch (err) {
    addTombstone(id, at);
    const c = err && err.code;
    let errInfo;
    if (c === 'offline' || c === 'no-table') {
      errInfo = { code: c, message: describeError(err) };
    } else {
      const entry = recordItemError({ id, drugName: (rec && rec.drugName) || '(약품명 없음)', kind: 'tombstone' }, err);
      errInfo = { code: 'item-error', message: `삭제를 서버가 받지 않았어요 — ${entry.detail}` };
    }
    await refreshPendingCount().catch(() => {});
    emitStatus({ error: errInfo, itemErrors: currentItemErrors() });
    return { synced: false };
  }
}

// ============================================================
// 9. 설정 (localStorage) — 담당자 이름 · 최근 구역
// ============================================================
export function getStaff() {
  try { return localStorage.getItem(STAFF_KEY) || ''; } catch (_) { return ''; }
}
export function setStaff(name) {
  try { localStorage.setItem(STAFF_KEY, String(name || '').trim().slice(0, 20)); } catch (_) {}
}
export function getRecentAreas() {
  try { return JSON.parse(localStorage.getItem(AREAS_KEY) || '[]'); } catch (_) { return []; }
}
export function pushRecentArea(area) {
  const a = String(area || '').trim();
  if (!a) return getRecentAreas();
  let list = getRecentAreas().filter((x) => x !== a);
  list.unshift(a);
  list = list.slice(0, 8);
  try { localStorage.setItem(AREAS_KEY, JSON.stringify(list)); } catch (_) {}
  return list;
}
