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

export function recToRow(r) {
  const isPill = r.kind === 'pill';
  const isShelf = r.kind === 'shelf';
  const thumb = r.thumb && /^data:image\//.test(String(r.thumb)) && String(r.thumb).length <= THUMB_MAX_CHARS
    ? String(r.thumb) : null;
  const row = {
    id: String(r.id).slice(0, 64),
    kind: isPill ? 'pill' : 'shelf',
    group_id: r.groupId ? String(r.groupId).slice(0, 64) : null,
    drug_code: String(r.drugCode || '').slice(0, 24),
    drug_name: String(r.drugName || '(약품명 없음)').slice(0, 120),
    spec: String(r.spec || '').slice(0, 80),
    qty: isPill ? (intOrNull(r.qty) ?? 0) : null,
    detected_qty: isPill ? intOrNull(r.detectedQty) : null,
    opened: isPill ? !!r.opened : null,
    width: isShelf ? (intOrNull(r.width) ?? 1) : null,
    depth: isShelf ? (intOrNull(r.depth) ?? 1) : null,
    height: isShelf ? (intOrNull(r.height) ?? 1) : null,
    empty: isShelf ? Math.max(0, intOrNull(r.empty) ?? 0) : 0,
    full_bottles: isShelf ? intOrNull(r.fullBottles) : null,
    open_qty: isShelf ? Math.max(0, intOrNull(r.openQty) ?? 0) : 0,
    unit: String(r.unit || '정').slice(0, 10),
    pack_size: isShelf ? intOrNull(r.packSize) : null,
    total_qty: isShelf ? intOrNull(r.totalQty) : null,
    zero_state: (r.zeroState === 'ok' || r.zeroState === 'hold') ? r.zeroState : null,
    staff: String(r.staff || '').slice(0, 40),
    area: String(r.area || '').slice(0, 80),
    taken_at: isoOr(r.takenAt, new Date().toISOString()),
    taken_source: r.takenSource === 'exif' ? 'exif' : 'now',
    saved_at: isoOr(r.savedAt, new Date().toISOString()),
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
  return 'error';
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
  try {
    const all = await idbAll();
    for (const r of all) if (r._sync === 'pending') pend++;
  } catch (_) {}
  syncState.pendingRecords = pend;
  syncState.tombstones = getTombstones().length;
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
      // 이미 있는 id(오프라인 재전송 등) → 같은 행을 고쳐 씁니다 (id·created_at 은 못 바꿈)
      const { id, ...patch } = row;
      out = await rest('PATCH', `/rest/v1/${TABLE}?id=eq.${encodeURIComponent(id)}`, {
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

async function flushPending() {
  const all = await idbAll();
  const pend = all.filter((r) => r._sync === 'pending')
    .sort((a, b) => String(a.savedAt || '').localeCompare(String(b.savedAt || '')));
  for (const rec of pend) {
    await pushOnce(rec);
  }
  return pend.length;
}

async function flushTombstones() {
  const list = getTombstones();
  if (!list.length) return 0;
  const remain = [];
  for (const t of list) {
    try {
      await rest('PATCH', `/rest/v1/${TABLE}?id=eq.${encodeURIComponent(t.id)}`, {
        body: { deleted_at: t.at || new Date().toISOString() },
        prefer: 'return=representation',
        timeoutMs: 8000,
      });
    } catch (err) {
      if (err.code === 'bad-code' || err.code === 'no-table') throw err;
      remain.push(t);
    }
  }
  saveTombstones(remain);
  syncState.tombstones = remain.length;
  return list.length - remain.length;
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

async function syncTick() {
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
    await flushTombstones();
    await flushPending();
    const changed = await pullIncremental();
    emitStatus({ lastSyncAt: new Date().toISOString(), error: null });
    if (changed > 0) emitChange();
  } catch (e) {
    err = { code: (e && e.code) || 'error', message: describeError(e) };
    if (err.code === 'bad-code' || err.code === 'no-table') {
      emitStatus({ verified: false, mode: 'blocked' });
    }
  } finally {
    await refreshPendingCount().catch(() => {});
    inFlight = false;
    emitStatus({
      busy: false,
      error: err,
      online: (typeof navigator === 'undefined') ? true : navigator.onLine !== false,
    });
  }
}

/** 지금 한 번 맞추기 (수동 새로고침 버튼 · 테스트용) */
export async function refreshNow() {
  await syncTick();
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
    await refreshPendingCount();
    emitStatus({ error: null });
    return { synced: true, pending: false };
  } catch (err) {
    await refreshPendingCount();
    emitStatus({ error: { code: err.code || 'error', message: describeError(err) } });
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
    emitStatus({ error: null });
    return { synced: true };
  } catch (err) {
    addTombstone(id, at);
    await refreshPendingCount().catch(() => {});
    emitStatus({ error: { code: err.code || 'error', message: describeError(err) } });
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
