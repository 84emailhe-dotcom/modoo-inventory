// 이 기기에 기록을 저장합니다 (IndexedDB). 원본 사진은 저장하지 않고,
// 약장 기록에는 작은 미리보기 썸네일만 함께 보관합니다.

const DB_NAME = 'modoo_inventory';
const STORE = 'records';
const DB_VER = 1;
const FALLBACK_KEY = 'modoo_inv_records_fallback_v1';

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
  localStorage.setItem(FALLBACK_KEY, JSON.stringify(list));
}

export async function putRecord(rec) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(rec);
    await txDone(tx);
  } catch (_) {
    const list = fallbackList();
    list.push(rec);
    fallbackSave(list);
  }
}

export async function getAllRecords() {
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

export async function deleteRecord(id) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    await txDone(tx);
  } catch (_) {
    fallbackSave(fallbackList().filter((r) => r.id !== id));
  }
}

// ---------- 설정 (localStorage) ----------
const STAFF_KEY = 'modoo_inv_staff_v1';
const AREAS_KEY = 'modoo_inv_areas_v1';

export function getStaff() {
  try { return localStorage.getItem(STAFF_KEY) || ''; } catch (_) { return ''; }
}
export function setStaff(name) {
  try { localStorage.setItem(STAFF_KEY, (name || '').trim()); } catch (_) {}
}
export function getRecentAreas() {
  try { return JSON.parse(localStorage.getItem(AREAS_KEY) || '[]'); } catch (_) { return []; }
}
export function pushRecentArea(area) {
  const a = (area || '').trim();
  if (!a) return getRecentAreas();
  let list = getRecentAreas().filter((x) => x !== a);
  list.unshift(a);
  list = list.slice(0, 8);
  try { localStorage.setItem(AREAS_KEY, JSON.stringify(list)); } catch (_) {}
  return list;
}
