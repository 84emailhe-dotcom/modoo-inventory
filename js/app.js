// ============================================================
// 모두의 재고장(모재) v2 — 앱 화면/로직
//  탭 1 알약 카운터 · 탭 2 약장 재고(사진 → 자동 인식 → 카드 → 저장) · 탭 3 재고장 기록
//  저장: 이 기기(IndexedDB) + (약국 코드가 있으면) Supabase 공용 재고장 자동 동기화
// ============================================================
import { analyzePills } from './counter.js';
// v2.9: 정밀 AI 알약 카운터 (Kaggle YOLO11s FP16 · 2×2 타일 · ONNX Runtime Web WASM, 서버비 0원)
import { analyzePillsAI, isAiSupported, AI_MODEL_CREDIT } from './ai_counter.js';
import { getPhotoTime } from './exif.js';
import { loadDrugs, searchDrugs, searchDrugsByName, matchDrugFromAI, matchDrugForVoice, findDrugByBarcode, barcodeStats, drugCount, stockedCount, getPharmacyDrugNames, normName as normDrugName } from './drugs.js';
import { parseBarcode } from './barcode.js';
import { parseVoiceText, toKoreanAbbrev } from './voice_parse.js';
import { analyzeShelfPhoto, analyzeShelfAudio, isAnalyzeReady } from './analyze.js';
import {
  putRecord, getAllRecords, deleteRecord,
  getStaff, setStaff, getRecentAreas, pushRecentArea,
  startSync, refreshNow, getSyncStatus, connectWithCode, isConfigured,
} from './store.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const pad2 = (n) => String(n).padStart(2, '0');
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function toDate(v) {
  if (v instanceof Date) return v;
  const d = new Date(v);
  return isNaN(d.getTime()) ? new Date() : d;
}

function fmtTime(iso) {
  // "12월 28일 (일) 09:50"
  const d = toDate(iso);
  const now = new Date();
  const year = d.getFullYear() !== now.getFullYear() ? d.getFullYear() + '년 ' : '';
  return `${year}${d.getMonth() + 1}월 ${d.getDate()}일 (${DAYS[d.getDay()]}) ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtDateTimeLocal(iso) {
  // CSV용 "2026-12-28 09:50"
  const d = toDate(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtStampFile(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

let toastTimer = null;
function showToast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ============================================================
// 상태
// ============================================================
const state = {
  tab: 'counter',
  records: [],
  filter: 'all',
  recordView: 'summary', // v2.5: 재고장 기록 기본 화면 = 품목별 합계 ('detail' = 개별 기록)
  sync: null,
};

const cState = {
  img: null, imgUrl: null, origW: 0, origH: 0,
  dots: [], detected: [], actions: [], detectedCount: 0,
  dotRadius: 18,
  takenAt: null, takenSource: 'now',
  drug: null, opened: true, busy: false,
  lastResult: null,
  // v2.9: 세는 방식 — 기본값 'ai'(정밀 AI) · 사용자가 'canvas'(빠른 기본)로 바꾸면 기억
  enginePref: 'ai', activeEngine: null, engineNote: '',
  aiRunId: 0, runChain: null,
};

const sState = {
  thumb: null, photoData: null, takenAt: null, takenSource: 'now',
  photos: [], autoIndex: 0, autoTotal: 0,
  items: [], nextId: 1,
  autoBusy: false, autoStatus: null,
  replaceId: null, replaceScrollY: null,
};

// ============================================================
// 탭 전환
// ============================================================
function switchTab(name) {
  state.tab = name;
  $$('.view-tab').forEach((btn) => {
    const on = btn.dataset.tab === name;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const panels = { counter: '#tab-counter', shelf: '#tab-shelf', records: '#tab-records' };
  for (const [key, sel] of Object.entries(panels)) {
    const p = $(sel);
    const on = key === name;
    p.hidden = !on;
    p.classList.toggle('is-active', on);
  }
  if (name === 'records') renderRecords();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

// ============================================================
// 사진 불러오기 도우미
// ============================================================
function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image-load-failed')); };
    img.src = url;
  });
}

function makeThumb(img, maxSide = 360, quality = 0.55) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const s = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  c.getContext('2d').drawImage(img, 0, 0, cw, ch);
  return c.toDataURL('image/jpeg', quality);
}

// 자동 인식용 사진: 긴 변 2400px · JPEG 0.90 (v2.2) → 병·박스 라벨의 작은 포장 숫자(30C/90C 등)까지 읽도록 고해상도
//  · 작은 사진은 확대하지 않는다(Math.min(1, ...)). Edge Function 사진 한도 4MB 안에서 전송됨.
//  · 미리보기 썸네일(makeThumb 360px/0.55)은 그대로 가볍게 유지.
function makeRecogDataUrl(img, maxSide = 2400, quality = 0.90) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const s = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  c.getContext('2d').drawImage(img, 0, 0, cw, ch);
  return c.toDataURL('image/jpeg', quality);
}

// ============================================================
// 약품 자동완성
// ============================================================
function attachAutocomplete({ input, list, onSelect }) {
  let timer = null;
  let results = [];
  let seq = 0;

  function hide() { list.hidden = true; }
  function showMessage(text) {
    list.textContent = '';
    const li = el('li', 'suggest-empty', text);
    list.append(li);
    list.hidden = false;
  }
  function renderList() {
    list.textContent = '';
    if (!results.length) { showMessage('검색 결과가 없어요. 다른 이름이나 보험코드로 찾아보세요.'); return; }
    results.forEach((d, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      const btn = el('button', 'suggest-item');
      btn.type = 'button';
      btn.dataset.idx = String(i);
      btn.append(el('div', 'suggest-name', d.name));
      btn.append(el('div', 'suggest-sub', `${drugCodeText(d.code)} · 규격 ${d.specText || '—'}`));
      li.append(btn);
      list.append(li);
    });
    list.hidden = false;
  }

  async function runSearch() {
    const q = input.value.trim();
    if (!q) { hide(); return; }
    const mySeq = ++seq;
    if (!isLoadedDrugs()) {
      showMessage('약품 목록을 불러오는 중…');
      try { await loadDrugs(); } catch (e) { if (mySeq === seq) showMessage('약품 목록을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'); return; }
      if (mySeq !== seq) return;
    }
    results = searchDrugs(q, 12);
    renderList();
  }

  input.addEventListener('focus', () => { loadDrugs().catch(() => {}); });
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 130);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (!list.hidden && results.length) selectDrug(results[0]);
    } else if (ev.key === 'Escape') { hide(); }
  });
  list.addEventListener('pointerdown', (ev) => { ev.preventDefault(); });
  list.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.suggest-item');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    if (results[idx]) selectDrug(results[idx]);
  });
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.search-wrap')) hide();
  });

  function selectDrug(d) {
    hide();
    input.value = '';
    results = [];
    onSelect(d);
  }
}
let _drugsLoaded = false;
function isLoadedDrugs() { return _drugsLoaded; }
async function ensureDrugsLoaded() {
  try { await loadDrugs(); _drugsLoaded = true; } catch (_) {}
}

// ============================================================
// 탭 1 · 알약 카운터
// ============================================================
function renderPillCanvas() {
  const canvas = $('#pillCanvas');
  if (!cState.img) return;
  const wrap = $('#pillStageWrap');
  const cssW = Math.max(120, wrap.clientWidth || 320);
  const cssH = Math.max(80, Math.round(cssW * cState.origH / cState.origW));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.height = cssH + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.drawImage(cState.img, 0, 0, cssW, cssH);

  const k = cssW / cState.origW;
  for (const d of cState.dots) {
    const x = d.x * k, y = d.y * k;
    const r = Math.max(5, Math.min(9, (d.r || cState.dotRadius) * k * 0.62));
    // 흰 테두리 + 초록 점
    ctx.beginPath();
    ctx.arc(x, y, r + 2, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = d.kind === 'manual' ? '#0E9BE0' : '#18B865';
    ctx.fill();
  }
}

function updatePillCounts() {
  const n = cState.dots.length;
  $('#pillTotal').textContent = String(n);
  $('#pillTotalChip').textContent = String(n);
  $('#pillDetected').textContent = String(cState.detectedCount);
  const adj = n - cState.detectedCount;
  $('#pillAdjust').textContent = adj > 0 ? `+${adj}` : String(adj);
  $('#pillUndoBtn').disabled = cState.actions.length === 0;
  $('#pillResetBtn').disabled = cState.actions.length === 0;
}

// ---------- v2.9 · 세는 방식 (정밀 AI 기본 ↔ 빠른 기본 Canvas) ----------
const ENGINE_PREF_KEY = 'modoo_inv_counter_engine_v1';
function loadEnginePref() {
  try {
    const v = localStorage.getItem(ENGINE_PREF_KEY);
    if (v === 'canvas' || v === 'ai') return v;
  } catch (_) {}
  return 'ai';
}
function saveEnginePref(v) {
  try { localStorage.setItem(ENGINE_PREF_KEY, v); } catch (_) {}
}
function setPillBusyText(text) {
  const t = $('#pillBusyText');
  if (t) t.textContent = text;
}
function setEngineButtons(engine, disabled = false) {
  const ai = $('#pillEngineAiBtn'), fast = $('#pillEngineFastBtn');
  if (!ai || !fast) return;
  ai.classList.toggle('is-on', engine === 'ai');
  fast.classList.toggle('is-on', engine === 'canvas');
  ai.setAttribute('aria-pressed', engine === 'ai' ? 'true' : 'false');
  fast.setAttribute('aria-pressed', engine === 'canvas' ? 'true' : 'false');
  ai.disabled = disabled; fast.disabled = disabled;
}
function setEngineNote(text) {
  cState.engineNote = text || '';
  const n = $('#pillEngineNote');
  if (!n) return;
  n.textContent = text || '';
  n.hidden = !text;
}

function applyPillResult(res, engine) {
  cState.lastResult = res;
  cState.activeEngine = engine;
  cState.detected = res.dots.map((d) => ({ ...d }));
  cState.dots = res.dots.map((d) => ({ ...d }));
  cState.detectedCount = res.dots.length;
  const radii = res.dots.map((d) => d.r).filter((r) => r > 0).sort((a, b) => a - b);
  cState.dotRadius = radii.length ? radii[Math.floor(radii.length / 2)] : Math.max(12, cState.origW * 0.012);
  cState.actions = [];
}

// 한 번에 하나씩 순서대로 실행(사진을 빨리 바꿔도 ORT 세션이 겹쳐 돌지 않게)
async function runPillAnalysis(engine, opts = {}) {
  const runId = ++cState.aiRunId;
  cState.busy = true;
  $('#pillBusy').hidden = false;
  setEngineButtons(cState.enginePref, true);
  setEngineNote('');
  const task = async () => {
    if (runId !== cState.aiRunId) return;
    let usedEngine = engine;
    let res = null;
    try {
      if (engine === 'ai') {
        if (!isAiSupported()) throw new Error('AI 미지원 브라우저');
        setPillBusyText('AI 모델 준비 중… 0%');
        res = await analyzePillsAI(cState.img, {
          onProgress: (p) => {
            if (runId !== cState.aiRunId) return;
            if (p.phase === 'loading') setPillBusyText(`AI 모델 준비 중… ${p.percent}%`);
          },
          onTile: (i, n) => {
            if (runId !== cState.aiRunId) return;
            setPillBusyText(`정밀 AI로 세는 중… ${i}/${n}`);
          },
        });
        usedEngine = 'ai';
      } else {
        setPillBusyText('세는 중…');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        res = analyzePills(cState.img);
        usedEngine = 'canvas';
      }
    } catch (err) {
      if (runId !== cState.aiRunId) return;
      if (engine === 'ai' && opts.autoFallback !== false) {
        // v2.9: 네트워크 오프라인 · WebAssembly 실패 등 → 기존 v2.8.2 Canvas 로 자동 폴백
        console.warn('정밀 AI 로드 실패 → 기본 인식으로 폴백', err);
        try {
          setPillBusyText('기본 인식으로 세는 중…');
          await new Promise((r) => setTimeout(r, 30));
          res = analyzePills(cState.img);
          usedEngine = 'canvas';
        } catch (e2) {
          console.error('pill analyze failed', e2);
          showToast('알약을 세다가 문제가 생겼어요. 사진을 다시 찍어 주세요.');
        }
      } else {
        console.error('pill analyze failed', err);
        showToast('알약을 세다가 문제가 생겼어요. 사진을 다시 찍어 주세요.');
      }
    }
    if (runId !== cState.aiRunId) return;
    if (res) applyPillResult(res, usedEngine);
    cState.busy = false;
    $('#pillBusy').hidden = true;
    setEngineButtons(usedEngine, false);
    if (usedEngine === 'canvas' && engine === 'ai' && opts.autoFallback !== false) {
      setEngineNote('AI 모델을 불러오지 못해 기본 인식으로 셌어요');
    }
    renderPillCanvas();
    updatePillCounts();
  };
  cState.runChain = (cState.runChain || Promise.resolve()).catch(() => {}).then(task);
  await cState.runChain;
}

async function onPillEngineClick(pref) {
  if (cState.busy) return;
  cState.enginePref = pref;
  saveEnginePref(pref);
  if (!cState.img) { setEngineButtons(pref, false); return; }
  if (cState.activeEngine === pref && !cState.engineNote) { setEngineButtons(pref, false); return; }
  await runPillAnalysis(pref, { autoFallback: pref === 'ai' });
}

function resetPillFlow() {
  if (cState.imgUrl) { try { URL.revokeObjectURL(cState.imgUrl); } catch (_) {} }
  cState.aiRunId++;
  cState.img = null; cState.imgUrl = null; cState.origW = 0; cState.origH = 0;
  cState.dots = []; cState.detected = []; cState.actions = []; cState.detectedCount = 0;
  cState.takenAt = null; cState.takenSource = 'now';
  cState.drug = null; cState.opened = true; cState.busy = false; cState.lastResult = null;
  cState.activeEngine = null;
  setEngineNote('');
  setEngineButtons(cState.enginePref, false);
  setPillBusyText('세는 중…');
  $('#pillStageWrap').hidden = true;
  $('#pillCountCard').hidden = true;
  $('#pillSaveCard').hidden = true;
  $('#pillPhotoActions').hidden = false;
  $('#pillDrugChip').hidden = true;
  $('#pillDrugList').hidden = true;
  $('.search-wrap', $('#pillSaveCard')).hidden = false;
  $('#pillDrugSearch').value = '';
  setPillOpened(true);
  const c = $('#pillCanvas');
  c.width = 0; c.height = 0;
}

function setPillOpened(opened) {
  cState.opened = opened;
  const ob = $('#pillOpenedBtn'), sb = $('#pillSealedBtn');
  ob.classList.toggle('is-on', opened);
  sb.classList.toggle('is-on', !opened);
  ob.setAttribute('aria-pressed', opened ? 'true' : 'false');
  sb.setAttribute('aria-pressed', !opened ? 'true' : 'false');
}

async function handlePillFile(file) {
  if (!file) return;
  let loaded;
  try {
    loaded = await loadImageFromFile(file);
  } catch (_) {
    showToast('사진을 열지 못했어요. 다른 사진으로 다시 해 주세요.');
    return;
  }
  if (cState.imgUrl) { try { URL.revokeObjectURL(cState.imgUrl); } catch (_) {} }
  const info = await getPhotoTime(file);
  cState.img = loaded.img; cState.imgUrl = loaded.url;
  cState.origW = loaded.img.naturalWidth; cState.origH = loaded.img.naturalHeight;
  cState.takenAt = info.takenAt; cState.takenSource = info.source;
  cState.dots = []; cState.detected = []; cState.actions = []; cState.detectedCount = 0;
  cState.drug = null; cState.opened = true;
  $('#pillDrugChip').hidden = true;
  $('#pillDrugList').hidden = true;
  $('.search-wrap', $('#pillSaveCard')).hidden = false;
  $('#pillDrugSearch').value = '';
  setPillOpened(true);

  $('#pillPhotoActions').hidden = true;
  $('#pillStageWrap').hidden = false;
  $('#pillCountCard').hidden = false;
  $('#pillSaveCard').hidden = false;
  $('#pillBusy').hidden = false;
  setPillBusyText('세는 중…');
  $('#pillPhotoCaption').textContent =
    `촬영 시각 ${fmtTime(cState.takenAt)} · ${info.source === 'exif' ? '사진 정보(EXIF)' : '지금 시각'}`;
  updatePillCounts();

  // 화면에 "세는 중…"을 먼저 그린 뒤 감지 실행 (v2.9: 기본값 = 정밀 AI, 실패하면 Canvas 자동 폴백)
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  cState.busy = false;
  await runPillAnalysis(cState.enginePref, { autoFallback: true });
}

function onPillCanvasClick(ev) {
  if (!cState.img || cState.busy) return;
  const canvas = $('#pillCanvas');
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const k = rect.width / cState.origW;
  const ox = (ev.clientX - rect.left) / k;
  const oy = (ev.clientY - rect.top) / k;
  const hitR = 12 / k; // CSS 12px 이내의 가장 가까운 점
  let bestIdx = -1, bestD = Infinity;
  for (let i = 0; i < cState.dots.length; i++) {
    const d = cState.dots[i];
    const dx = d.x - ox, dy = d.y - oy;
    const dd = dx * dx + dy * dy;
    if (dd <= hitR * hitR && dd < bestD) { bestD = dd; bestIdx = i; }
  }
  if (bestIdx >= 0) {
    const [removed] = cState.dots.splice(bestIdx, 1);
    cState.actions.push({ type: 'remove', dot: removed, index: bestIdx });
  } else {
    const dot = { x: ox, y: oy, r: cState.dotRadius, kind: 'manual' };
    cState.dots.push(dot);
    cState.actions.push({ type: 'add', dot });
  }
  updatePillCounts();
  renderPillCanvas();
}

function undoPillAction() {
  const a = cState.actions.pop();
  if (!a) return;
  if (a.type === 'add') {
    const idx = cState.dots.indexOf(a.dot);
    if (idx >= 0) cState.dots.splice(idx, 1);
  } else {
    const at = Math.min(a.index, cState.dots.length);
    cState.dots.splice(at, 0, a.dot);
  }
  updatePillCounts();
  renderPillCanvas();
}

function resetPillDots() {
  cState.dots = cState.detected.map((d) => ({ ...d }));
  cState.actions = [];
  updatePillCounts();
  renderPillCanvas();
}

function setPillDrug(drug) {
  cState.drug = drug;
  if (!drug) {
    $('#pillDrugChip').hidden = true;
    $('.search-wrap', $('#pillSaveCard')).hidden = false;
    $('#pillDrugSearch').focus();
    return;
  }
  $('#pillDrugChipName').textContent = drug.name;
  $('#pillDrugChipSub').textContent = `${drugCodeText(drug.code)} · 규격 ${drug.specText || '—'}`;
  $('#pillDrugChip').hidden = false;
  $('.search-wrap', $('#pillSaveCard')).hidden = true;
  $('#pillDrugList').hidden = true;
}

async function savePillRecord() {
  if (!cState.img) { showToast('먼저 사진을 찍거나 불러와 주세요.'); return; }
  const qty = cState.dots.length;
  if (qty <= 0) { showToast('센 알약이 없어요. 사진을 다시 찍어 주세요.'); return; }
  if (!cState.drug) { showToast('약품명을 먼저 골라 주세요.'); $('#pillDrugSearch').focus(); return; }
  const now = new Date();
  const rec = {
    id: `r_${now.getTime()}_${Math.random().toString(36).slice(2, 7)}`,
    kind: 'pill',
    drugCode: cState.drug.code,
    drugName: cState.drug.name,
    spec: cState.drug.specText || '',
    qty,
    detectedQty: cState.detectedCount,
    opened: cState.opened,
    staff: getStaff(),
    takenAt: toDate(cState.takenAt || now).toISOString(),
    takenSource: cState.takenSource,
    savedAt: now.toISOString(),
    area: '',
    zeroState: null,
    note: '',
    thumb: null,
  };
  let res;
  try {
    res = await putRecord(rec);
  } catch (e) {
    console.error(e);
    showToast('저장에 실패했어요. 다시 시도해 주세요.');
    return;
  }
  await refreshRecords();
  // v2.8.1: 약품 단위 표기 통일 (캡슐 약은 '캡슐'로)
  const pillUnit = unitFromSpec(cState.drug.specText) || unitFromName(cState.drug.name) || '정';
  showToast(res && res.pending
    ? `이 기기에 저장했어요 · ${cState.drug.name} ${qty}${pillUnit} (연결되면 자동으로 올라가요)`
    : `재고장에 저장했어요 · ${cState.drug.name} ${qty}${pillUnit}`, 2800);
  resetPillFlow();
}

// ============================================================
// 탭 2 · 약장 재고 (간소화)
// ============================================================
function parsePack(specText) {
  if (!specText) return null;
  const m = /(\d[\d,]*)/.exec(specText);
  if (!m) return null;
  const n = parseInt(m[1].replace(/,/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function guessUnit(specText) {
  const s = String(specText || '');
  if (s.includes('캡슐') || s.includes('캡') || /\d\s*C\b/i.test(s)) return '캡슐';
  if (s.includes('포')) return '포';
  if (s.includes('mL') || s.includes('ml') || s.includes('시럽')) return 'mL';
  return '정';
}

// 약품을 바꿀 때 규격 끝의 단위만 갈아끼울 수 있는 단순 단위(30캡슐 ↔ 30정 ↔ 30포)
const SIMPLE_UNITS = ['정', '캡슐', '포'];

// 보험코드 표시: 비급여(gtin:) 는 표준코드로 보여 줍니다
function drugCodeText(code) {
  const c = String(code || '').trim();
  if (!c) return '보험코드 미연결';
  if (c.startsWith('gtin:')) return `표준코드 ${c.slice(5)}`;
  return `보험코드 ${c}`;
}

// 약품명에서 괄호(성분명) 앞 제품명만 정규화
function normDrugHead(name) {
  const s = String(name || '');
  const i = s.indexOf('(');
  return normDrugName(i > 0 ? s.slice(0, i) : s);
}
function strengthTokenOf(s) {
  const m = normDrugName(s).match(/(\d+(?:\.\d+)?)(mg|mcg|ml|g|%)/);
  return m ? `${parseFloat(m[1])}${m[2]}` : '';
}

// 겹침 판정 키: 보험코드 + 규격 (보험코드가 없으면 정규화한 약품명+함량 + 규격)
//  v2.6: 규격 칸에 숫자만("500") 적어도 약품 기본 단위(정/캡슐/포/mL)를 붙여 비교합니다
//  · 500(정) ↔ 500정, 30C ↔ 30캡슐, 100T ↔ 100정 을 같은 규격으로 봅니다
function normSpecKey(spec, unit) {
  let t = String(spec || '').toLowerCase().replace(/\s+/g, '');
  if (/^\d[\d,]*$/.test(t)) t = t.replace(/,/g, '') + String(unit || '정').trim().toLowerCase();
  t = t.replace(/(\d+)(캡슐|캡|c)(?=$|[\/·(]|병|ptp)/g, '$1c');
  t = t.replace(/(\d+)(정|t)(?=$|[\/·(]|병|ptp)/g, '$1t');
  return t;
}
// 저장·표시용 규격 정규화: 순수 숫자 "500" → "500정"(약품 기본 단위)
function normalizeSpecInput(spec, unit) {
  const t = String(spec || '').trim();
  if (!t) return '';
  const compact = t.replace(/\s+/g, '');
  if (/^\d[\d,]*$/.test(compact)) {
    const u = String(unit || '정').trim() || '정';
    return `${compact.replace(/,/g, '')}${u}`;
  }
  return t;
}
function overlapKeyOf(it) {
  const code = String((it.drug && it.drug.code) || '').trim();
  const spec = normSpecKey(it.specText, it.drug && it.drug.unit);
  if (code) return `code:${code}|${spec}`;
  const rawName = String((it.drug && it.drug.name) || '');
  const head = normDrugHead(rawName);
  const base = head.replace(/(\d+(?:\.\d+)?)(mg|mcg|ml|g|%)/g, '');
  const inName = strengthTokenOf(rawName.replace(/^.*?\(/, ''));
  const strength = strengthTokenOf(it.strength || '') || inName;
  return `name:${base}|${strength}|${spec}`;
}
// 겹침 자동 통합 문구: "사진 1·2 겹침 통합 (최대 2통)" / 합산 모드 "사진 1·2 따로 합산 (3통)"
function mergedNoteText(m) {
  if (!m || !m.photos || !m.photos.length) return '';
  const photos = m.photos.join('·');
  const sumN = Math.min(20, m.counts.reduce((a, b) => a + b, 0));
  const maxN = Math.min(20, Math.max(...m.counts));
  if (m.mode === 'sum') return `사진 ${photos} 따로 합산 (${sumN}통)`;
  return `사진 ${photos} 겹침 통합 (최대 ${maxN}통)`;
}
// 다른 사진에서 같은 약(보험코드+규격 / 약품명+함량+규격)이 또 나왔는지 다시 계산
//  · 자동 통합된 카드(overlapMerged)는 통합 전에 이미 한 카드라 다시 겹침을 따지지 않습니다
function refreshAllOverlaps() {
  for (const it of sState.items) {
    if (!it.photoId || it.overlapKept || it.overlapMerged) continue;
    const key = overlapKeyOf(it);
    const other = sState.items.find((x) => x.id !== it.id && x.photoId && x.photoId !== it.photoId && !x.overlapKept && !x.overlapMerged && overlapKeyOf(x) === key);
    it.overlapWith = other ? other.id : null;
  }
}

function createShelfItem(drug, opts = {}) {
  const id = sState.nextId++;
  const qtyRaw = opts.qty === undefined ? 1 : Number(opts.qty);
  const qty = Math.max(0, Math.min(999, Number.isFinite(qtyRaw) ? Math.round(qtyRaw) : 1));
  const it = {
    id,
    drug,
    specText: opts.specText !== undefined ? String(opts.specText || '') : (drug.specText || ''),
    w: qty, d: 1, h: 1,
    empty: 0,
    openQty: 0,
    zeroState: null,
    auto: false, confidence: null, openBox: !!opts.openBox, unmatched: !!opts.unmatched,
    manualConfirmed: !!opts.manualConfirmed, visibleCount: null,
    strength: opts.strength || '',
    note: opts.note || '',
    source: opts.source || '',
    photoId: null, photoNo: null, takenAt: null, takenSource: null, thumb: null,
    overlapWith: null, overlapKept: false, overlapMerged: null,
  };
  sState.items.push(it);
  return it;
}

function addShelfItem(drug) {
  createShelfItem(drug);
  renderShelfItems();
}

// v2.7: 바코드 연속 스캔·말로 부르기 — 같은 약+규격이 이미 있으면 새 카드 대신 완통을 더합니다
function addOrIncrementShelfItem(drug, qty, opts = {}) {
  const add = Math.max(0, Math.round(Number(qty) || 0));
  const specText = opts.specText !== undefined ? String(opts.specText || '') : (drug.specText || '');
  const key = overlapKeyOf({ drug, specText });
  const existing = sState.items.find((x) => overlapKeyOf(x) === key);
  if (existing) {
    const before = Number(existing.w) || 0;
    setItemBottles(existing, before + add);
    renderShelfItems();
    return { item: existing, isNew: false, before, total: existing.w };
  }
  const it = createShelfItem(drug, { ...opts, qty: add, specText });
  renderShelfItems();
  return { item: it, isNew: true, before: 0, total: it.w };
}

function getItem(id) { return sState.items.find((it) => it.id === id); }

function itemComputed(it) {
  const total = it.w * it.d * it.h;
  const empty = Math.min(it.empty, total);
  const bottles = total - empty;
  const pack = parsePack(it.specText);
  const unit = it.drug.unit || '정';
  const totalQty = pack ? bottles * pack + (it.openQty || 0) : null;
  return { total, empty, bottles, pack, unit, totalQty };
}

// v2.6: 완통 수 설정 — 가로×세로×높이·빈자리 UI를 없애고 w=완통, d=h=1, empty=0 으로 저장
function setItemBottles(it, n) {
  const v = Math.max(0, Math.min(999, Math.round(Number(n) || 0)));
  it.w = v;
  it.d = 1;
  it.h = 1;
  it.empty = 0;
}

function updateItemComputed(id) {
  const it = getItem(id);
  const card = $(`.item-card[data-id="${id}"]`);
  if (!it || !card) return;
  const c = itemComputed(it);
  it.empty = c.empty;
  const qtyInput = card.querySelector('.qty-input');
  if (qtyInput && document.activeElement !== qtyInput) qtyInput.value = String(it.w);

  // 하단 합계 줄: 1통 {pack}{unit} 기준 → 총수량 {totalQty}{unit} (개봉 {openQty}{unit} 포함)
  const formula = card.querySelector('[data-role="formula"]');
  formula.textContent = '';
  if (c.pack) {
    formula.append(document.createTextNode(`1통 ${c.pack}${c.unit} 기준 → 총수량 `));
    formula.append(el('b', '', `${(c.totalQty || 0).toLocaleString('ko-KR')}${c.unit}`));
    if ((it.openQty || 0) > 0) {
      formula.append(document.createTextNode(` (개봉 ${Number(it.openQty).toLocaleString('ko-KR')}${c.unit} 포함)`));
    }
  } else if ((it.openQty || 0) > 0) {
    formula.append(document.createTextNode(`개봉 ${Number(it.openQty).toLocaleString('ko-KR')}${c.unit} · `));
    formula.append(document.createTextNode(`규격을 '100정/병'처럼 적으면 총수량이 자동 계산돼요`));
  } else {
    formula.textContent = `규격을 '100정/병'처럼 적으면 총수량이 자동 계산돼요`;
  }

  const openInput = card.querySelector('.open-input');
  if (document.activeElement !== openInput) openInput.value = String(it.openQty || 0);

  card.querySelector('.open-unit').textContent = c.unit;
  card.querySelector('[data-action="qty-sub"]').disabled = (it.w || 0) <= 0;
  card.querySelector('[data-action="qty-reset"]').disabled = (it.w || 0) <= 0;
}

function buildShelfItemCard(it) {
  const card = el('div', 'item-card');
  card.dataset.id = String(it.id);
  const c = itemComputed(it);
  const overlapTarget = it.overlapWith != null ? sState.items.find((x) => x.id === it.overlapWith) : null;
  if (overlapTarget) card.classList.add('has-overlap');
  if (it.overlapMerged) card.classList.add('has-merged');

  // 머리글
  const head = el('div', 'item-head');
  const title = el('div', 'item-title');
  title.append(el('div', 'item-name', it.drug.name));
  const subParts = [drugCodeText(it.drug.code)];
  if (it.auto && it.visibleCount) subParts.push(`앞줄 보이는 개수 ${it.visibleCount}개`);
  title.append(el('div', 'item-sub', subParts.join(' · ')));

  // v2.5: 배지 줄과 '약품 바꾸기'는 매칭이 끝난 카드(보험코드 연결·우리 사입)를 포함한
  //       모든 품목 카드에 항상 보입니다. 자동 인식으로 보험코드가 붙은 약도 1탭으로 바꿀 수 있어요.
  const badges = el('div', 'item-badges');
  if (it.auto) badges.append(el('span', 'item-badge auto', `자동 인식 ${Math.round((it.confidence ?? 0.5) * 100)}%`));
  if (it.source === 'barcode') badges.append(el('span', 'item-badge barcode', '바코드'));
  if (it.source === 'voice') badges.append(el('span', 'item-badge voice', '말로 부르기'));
  if (it.drug && it.drug.stocked) badges.append(el('span', 'item-badge stocked', '우리 사입'));
  if (it.auto && (it.confidence ?? 1) < 0.6 && !it.manualConfirmed) badges.append(el('span', 'item-badge warn', '확인 필요'));
  if (it.openBox) badges.append(el('span', 'item-badge openbox', '열린 박스'));
  if (overlapTarget) badges.append(el('span', 'item-badge overlap', '겹침 의심'));
  if (it.overlapMerged) badges.append(el('span', 'item-badge merged', '겹침 통합'));
  if (it.unmatched) badges.append(el('span', 'item-badge danger', '약품 확인 필요'));
  const rep = el('button', 'link-btn item-replace-btn', '약품 바꾸기');
  rep.type = 'button';
  rep.dataset.action = 'item-replace';
  rep.dataset.id = String(it.id);
  badges.append(rep);
  title.append(badges);
  head.append(title);

  const del = el('button', 'item-del', '✕');
  del.type = 'button';
  del.dataset.action = 'item-del';
  del.dataset.id = String(it.id);
  del.setAttribute('aria-label', `${it.drug.name} 품목 빼기`);
  head.append(del);
  card.append(head);

  // 규격 — 접힌 칸 밖에 바로 노출 (아보다트 30C vs 90C처럼 같은 약의 다른 규격을 한눈에 보고 1탭으로 고침)
  const specRow = el('div', 'item-spec-row card-spec');
  const specId = `spec_${it.id}`;
  const specLabel = el('label', '', '규격');
  specLabel.htmlFor = specId;
  const specInput = el('input', 'spec-input');
  specInput.type = 'text';
  specInput.id = specId;
  specInput.value = it.specText;
  specInput.placeholder = '예: 30C, 90C, 100정/병';
  specInput.autocomplete = 'off';
  specInput.setAttribute('aria-label', `${it.drug.name} 포장 규격`);
  specRow.append(specLabel, specInput);
  card.append(specRow);

  // 겹침 자동 통합 — 다른 사진에 같은 약이 또 나오면 1장 카드로 합치고 가장 큰 앞줄 개수를 가로에 넣음
  //  · 통짜로 찍은 두 더미라면 1탭 '따로 세기 (+합산)' 로 합산
  if (it.overlapMerged) {
    const mb = el('div', 'merged-box');
    mb.append(el('div', 'merged-text', mergedNoteText(it.overlapMerged)));
    const isSum = it.overlapMerged.mode === 'sum';
    const toggle = el('button', 'merged-btn', isSum ? '겹침으로 되돌리기' : '따로 세기 (+합산)');
    toggle.type = 'button';
    toggle.dataset.action = 'merged-toggle';
    toggle.dataset.id = String(it.id);
    toggle.setAttribute('aria-label', isSum ? '겹침 통합으로 되돌리기' : '따로 세어 합산하기');
    mb.append(toggle);
    card.append(mb);
  }

  // 겹침 의심 — 규격을 고친 뒤처럼 통합할 수 없는 경우에만 선택지로 남김
  if (overlapTarget) {
    const ob = el('div', 'overlap-box');
    const tname = `${overlapTarget.drug.name}${overlapTarget.specText ? ' · ' + overlapTarget.specText : ''}`;
    ob.append(el('div', 'overlap-text', `사진 ${overlapTarget.photoNo || '?'}의 「${tname}」과(와) 겹쳐 보여요.`));
    const btns = el('div', 'overlap-actions');
    const mergeBtn = el('button', 'overlap-btn merge', '합산');
    mergeBtn.type = 'button';
    mergeBtn.dataset.action = 'overlap-merge';
    mergeBtn.dataset.id = String(it.id);
    const dropBtn = el('button', 'overlap-btn drop', '제외');
    dropBtn.type = 'button';
    dropBtn.dataset.action = 'overlap-drop';
    dropBtn.dataset.id = String(it.id);
    const keepBtn = el('button', 'overlap-btn keep', '그대로 두기');
    keepBtn.type = 'button';
    keepBtn.dataset.action = 'overlap-keep';
    keepBtn.dataset.id = String(it.id);
    btns.append(mergeBtn, dropBtn, keepBtn);
    ob.append(btns);
    card.append(ob);
  }

  if (it.note) card.append(el('div', 'item-note', it.note));

  // v2.6: 완통 큰 숫자 입력 + 1/5/10 버튼 (가로×세로×높이 · 빈자리 UI 제거)
  const qtyBox = el('div', 'qty-box');
  const qtyMain = el('div', 'qty-main');
  const qtyId = `qty_${it.id}`;
  const qtyLabel = el('label', 'qty-label', '완통');
  qtyLabel.htmlFor = qtyId;
  const qtyInput = el('input', 'qty-input');
  qtyInput.type = 'number';
  qtyInput.inputMode = 'numeric';
  qtyInput.min = '0';
  qtyInput.max = '999';
  qtyInput.step = '1';
  qtyInput.id = qtyId;
  qtyInput.autocomplete = 'off';
  qtyInput.value = String(it.w);
  qtyInput.setAttribute('aria-label', `${it.drug.name} 완통 수`);
  qtyMain.append(qtyLabel, qtyInput, el('span', 'qty-unit', '통'));

  const qtyBtns = el('div', 'qty-buttons');
  const qtyDefs = [
    ['+1', 'qty-add', 1, ''],
    ['+5', 'qty-add', 5, ''],
    ['+10', 'qty-add', 10, ''],
    ['−1', 'qty-sub', 1, 'minus'],
    ['초기화', 'qty-reset', 0, 'reset'],
  ];
  for (const [label, action, delta, cls] of qtyDefs) {
    const b = el('button', 'qty-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.dataset.action = action;
    b.dataset.id = String(it.id);
    if (action === 'qty-add') b.dataset.delta = String(delta);
    qtyBtns.append(b);
  }

  // 하단 합계 줄
  const qtySummary = el('div', 'qty-summary');
  qtySummary.dataset.role = 'formula';
  qtyBox.append(qtyMain, qtyBtns, qtySummary);
  card.append(qtyBox);

  // 개봉(낱알/PTP 잔여) — 큰 입력칸
  const openRow = el('div', 'open-row' + (it.openBox ? ' attention' : ''));
  const openId = `open_${it.id}`;
  const openLabel = el('label', '', '개봉 (낱알 / PTP 잔여)');
  openLabel.htmlFor = openId;
  const openWrap = el('div', 'open-input-wrap');
  const openInput = el('input', 'open-input');
  openInput.type = 'text';
  openInput.inputMode = 'numeric';
  openInput.id = openId;
  openInput.autocomplete = 'off';
  openInput.value = String(it.openQty || 0);
  openWrap.append(openInput, el('span', 'open-unit', c.unit));
  openRow.append(openLabel, openWrap);
  card.append(openRow);

  // v2.8.2: ATC 카세트 리필 메모(영점 OK/보류) UI 제거 — 카세트 안 약도 직접 꺼내 세기로 함
  //         (기존 저장 레코드의 zeroState 값은 그대로 보존)

  return card;
}

// v2.6: 품목 카드 가나다순 정렬 (약품명 → 보험코드 → 규격 → id)
function shelfItemsSorted() {
  return sState.items.slice().sort((a, b) => {
    const an = String((a.drug && a.drug.name) || '');
    const bn = String((b.drug && b.drug.name) || '');
    return an.localeCompare(bn, 'ko')
      || String((a.drug && a.drug.code) || '').localeCompare(String((b.drug && b.drug.code) || ''))
      || String(a.specText || '').localeCompare(String(b.specText || ''), 'ko')
      || (a.id - b.id);
  });
}

function renderShelfItems() {
  const box = $('#shelfItems');
  box.textContent = '';
  for (const it of shelfItemsSorted()) {
    box.append(buildShelfItemCard(it));
    updateItemComputed(it.id);
  }
  const count = sState.items.length;
  const empty = count === 0;
  $('#shelfItemsEmpty').hidden = !empty;
  $('.search-wrap', $('#tab-shelf')).hidden = false;
  const countBadge = $('#shelfItemCount');
  if (countBadge) countBadge.textContent = String(count);
  const saveBtn = $('#shelfSaveBtn');
  saveBtn.disabled = empty;
  saveBtn.textContent = empty ? '재고장 저장' : `재고장 저장 (${count}품목)`;
}

function onShelfItemsClick(ev) {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const it = getItem(id);
  if (!it) return;
  const action = btn.dataset.action;
  if (action === 'item-del') {
    sState.items = sState.items.filter((x) => x.id !== id);
    if (sState.replaceId === id) sState.replaceId = null;
    sState.items.forEach((x) => { if (x.overlapWith === id) x.overlapWith = null; });
    renderShelfItems();
    return;
  }
  if (action === 'merged-toggle') {
    // 겹침 자동 통합 카드: 기본은 가장 큰 앞줄 개수(최대) → 1탭으로 진짜 두 더미일 때만 합산
    const m = it.overlapMerged;
    if (!m) return;
    const maxN = Math.min(20, Math.max(1, Math.max(...m.counts)));
    const sumN = Math.min(20, Math.max(1, m.counts.reduce((a, b) => a + b, 0)));
    m.mode = m.mode === 'sum' ? 'max' : 'sum';
    it.w = m.mode === 'sum' ? sumN : maxN;
    renderShelfItems();
    return;
  }
  if (action === 'overlap-drop') {
    // 겹침 의심 항목을 이번 재고장에서 제외
    sState.items = sState.items.filter((x) => x.id !== id);
    sState.items.forEach((x) => { if (x.overlapWith === id) x.overlapWith = null; });
    renderShelfItems();
    return;
  }
  if (action === 'overlap-merge') {
    // 앞 사진의 같은 항목에 보이는 개수를 합산하고 이 카드는 뺌
    const target = it.overlapWith != null ? getItem(it.overlapWith) : null;
    if (!target) { it.overlapWith = null; renderShelfItems(); return; }
    target.w = Math.min(20, Math.max(1, target.w + it.w));
    target.openBox = target.openBox || it.openBox;
    target.visibleCount = target.w;
    sState.items = sState.items.filter((x) => x.id !== id);
    sState.items.forEach((x) => { if (x.overlapWith === id) x.overlapWith = target.id; });
    renderShelfItems();
    return;
  }
  if (action === 'overlap-keep') {
    // 같은 약이지만 다른 칸 등 별도 항목으로 그대로 둠
    it.overlapKept = true;
    it.overlapWith = null;
    renderShelfItems();
    return;
  }
  if (action === 'item-replace') {
    // v2.6: 페이지 맨 위로 튀지 않고, 그 자리에서 바텀시트로 약품을 바꿉니다
    openReplaceSheet(id);
    return;
  }
  if (action === 'qty-add') {
    setItemBottles(it, (Number(it.w) || 0) + (Number(btn.dataset.delta) || 0));
    updateItemComputed(id);
    return;
  }
  if (action === 'qty-sub') {
    setItemBottles(it, (Number(it.w) || 0) - 1);
    updateItemComputed(id);
    return;
  }
  if (action === 'qty-reset') {
    setItemBottles(it, 0);
    updateItemComputed(id);
    return;
  }
  if (action === 'zero-ok') {
    it.zeroState = it.zeroState === 'ok' ? null : 'ok';
    updateItemComputed(id);
    return;
  }
  if (action === 'zero-hold') {
    it.zeroState = it.zeroState === 'hold' ? null : 'hold';
    updateItemComputed(id);
  }
}

function onShelfItemsInput(ev) {
  const t = ev.target;
  const card = t.closest('.item-card');
  if (!card) return;
  const it = getItem(Number(card.dataset.id));
  if (!it) return;
  if (t.classList.contains('spec-input')) {
    it.specText = t.value.trim();
    updateItemComputed(it.id);
  } else if (t.classList.contains('qty-input')) {
    // v2.6: 완통 직접 타이핑 (0~999)
    const digits = String(t.value || '').replace(/[^\d]/g, '').slice(0, 3);
    const n = digits ? parseInt(digits, 10) : 0;
    setItemBottles(it, Number.isFinite(n) ? n : 0);
    updateItemComputed(it.id);
  } else if (t.classList.contains('open-input')) {
    const digits = t.value.replace(/[^\d]/g, '').slice(0, 6);
    const n = digits ? parseInt(digits, 10) : 0;
    it.openQty = Number.isFinite(n) ? n : 0;
    if (digits !== t.value) t.value = digits;
    updateItemComputed(it.id);
  }
}

function onShelfItemsChange(ev) {
  const t = ev.target;
  if (!t) return;
  const card = t.closest('.item-card');
  if (!card) return;
  const it = getItem(Number(card.dataset.id));
  if (!it) return;
  if (t.classList.contains('qty-input')) {
    const n = Math.max(0, Math.min(999, parseInt(String(t.value || '').replace(/[^\d]/g, ''), 10) || 0));
    setItemBottles(it, n);
    t.value = String(n);
    updateItemComputed(it.id);
    return;
  }
  if (!t.classList.contains('spec-input')) return;
  // v2.6: 숫자만 적은 규격은 약품 기본 단위를 붙여 통일 (500 → 500정)
  const unit = (it.drug && it.drug.unit) || guessUnit(it.specText);
  it.specText = normalizeSpecInput(t.value, unit);
  t.value = it.specText;
  // 규격을 고쳤으면 겹침 판정을 다시 한다 (예: 30C ↔ 90C 로 나누면 겹침 해제)
  it.overlapKept = false;
  refreshAllOverlaps();
  renderShelfItems();
}

// ============================================================
// v2.6 · '약품 바꾸기' 바텀시트 (스크롤 이동 없이 그 자리에서 검색·교체)
// ============================================================
let replaceResults = [];

function renderReplaceResults(q) {
  const list = $('#replaceDrugList');
  if (!list) return;
  const query = String(q || '').trim();
  list.textContent = '';
  if (!query) {
    replaceResults = [];
    list.append(el('li', 'sheet-hint', '약품명이나 보험코드를 입력하면 가나다순으로 보여 드려요.'));
    list.hidden = false;
    return;
  }
  if (!isLoadedDrugs()) {
    replaceResults = [];
    list.append(el('li', 'suggest-empty', '약품 목록을 불러오는 중…'));
    list.hidden = false;
    return;
  }
  replaceResults = searchDrugsByName(query, 60);
  if (!replaceResults.length) {
    list.append(el('li', 'suggest-empty', '검색 결과가 없어요. 다른 이름이나 보험코드로 찾아보세요.'));
    list.hidden = false;
    return;
  }
  replaceResults.forEach((d, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    const btn = el('button', 'suggest-item');
    btn.type = 'button';
    btn.dataset.idx = String(i);
    btn.dataset.action = 'replace-pick';
    btn.append(el('div', 'suggest-name', d.name));
    btn.append(el('div', 'suggest-sub', `${drugCodeText(d.code)} · 규격 ${d.specText || '—'}`));
    li.append(btn);
    list.append(li);
  });
  list.hidden = false;
}

function openReplaceSheet(itemId) {
  const it = getItem(itemId);
  const sheet = $('#replaceSheet');
  if (!it || !sheet) return;
  sState.replaceId = itemId;
  sState.replaceScrollY = window.scrollY || window.pageYOffset || 0;
  $('#replaceSheetSub').textContent = `「${it.drug.name}」을(를) 바꿀 약품을 찾아 주세요`;
  const search = $('#replaceDrugSearch');
  search.value = '';
  renderReplaceResults('');
  sheet.hidden = false;
  requestAnimationFrame(() => {
    try { search.focus({ preventScroll: true }); } catch (_) { search.focus(); }
  });
  // 약품 목록이 아직이면 불러온 뒤 현재 검색어로 다시 그립니다
  if (!isLoadedDrugs()) {
    ensureDrugsLoaded().then(() => {
      if (sState.replaceId === itemId) renderReplaceResults(search.value);
    });
  }
}

function closeReplaceSheet(restoreScroll = true) {
  const sheet = $('#replaceSheet');
  const y = sState.replaceScrollY;
  if (sheet) sheet.hidden = true;
  sState.replaceId = null;
  sState.replaceScrollY = null;
  if (restoreScroll && typeof y === 'number' && Math.abs((window.scrollY || 0) - y) > 0) {
    window.scrollTo({ top: y, behavior: 'auto' });
  }
  return y;
}

function flashShelfCard(id) {
  const card = $(`.item-card[data-id="${id}"]`);
  if (!card) return;
  card.classList.add('just-replaced');
  setTimeout(() => card.classList.remove('just-replaced'), 1400);
}

// 약품 교체: 수량(완통·개봉 잔여)은 그대로 두고 품명·보험코드·단위·규격만 새 약품에 맞게
function replaceShelfItemDrug(it, d) {
  const prevDrug = it.drug || {};
  const prevSpec = String(it.specText || '').trim();
  const prevDefaultSpec = String(prevDrug.specText || prevDrug.spec || '').trim();
  const nextSpec = String(d.specText || d.spec || '').trim();
  const nextUnit = String(d.unit || guessUnit(nextSpec));
  const wasUnmatched = !!it.unmatched;
  it.drug = d;
  // 규격: 비어 있거나, 미매칭이거나, 이전 약품의 대표 규격을 그대로 쓰던 카드면
  // 새 약품의 대표 규격으로 바꿉니다. 사용자가 직접 적은 규격은 단위만 맞춥니다.
  if (nextSpec && (!prevSpec || wasUnmatched || prevSpec === prevDefaultSpec)) {
    it.specText = nextSpec;
  } else if (prevSpec && SIMPLE_UNITS.includes(nextUnit)) {
    const m = prevSpec.match(/^(\d[\d,]*)\s*(정|캡슐|포)$/);
    if (m && m[2] !== nextUnit) it.specText = `${m[1]}${nextUnit}`;
  }
  // 숫자만 적은 규격(500)도 새 약품 단위로 통일
  it.specText = normalizeSpecInput(it.specText, nextUnit);
  it.unmatched = false;
  it.manualConfirmed = true; // 사용자가 직접 고른 약품이므로 '확인 필요' 경고는 내립니다
  it.overlapMerged = null;
  it.overlapWith = null;
  refreshAllOverlaps();
  if (it.note) {
    it.note = it.note
      .replace(/ · 약품 수동 확인 필요/g, '')
      .replace(/약품 수동 확인 필요 · /g, '')
      .replace(/^약품 수동 확인 필요$/, '');
  }
  renderShelfItems();
  flashShelfCard(it.id);
  showToast(`${d.name}(으)로 바꿨어요`);
}

function pickReplaceDrug(d) {
  const id = sState.replaceId;
  const it = id != null ? getItem(id) : null;
  const y = sState.replaceScrollY;
  if (!d) return;
  // 모달만 닫고 스크롤은 원래 보던 위치 그대로
  closeReplaceSheet(false);
  if (it) replaceShelfItemDrug(it, d);
  if (typeof y === 'number' && Math.abs((window.scrollY || 0) - y) > 0) {
    window.scrollTo({ top: y, behavior: 'auto' });
  }
}

// ============================================================
// v2.7 · 📷 바코드 스캔 (API 비용 0 · BarcodeDetector + 수동 숫자 입력)
// ============================================================
const BARCODE_WANTED_FORMATS = ['ean_13', 'ean_8', 'code_128', 'data_matrix', 'qr_code'];
const BARCODE_DEBOUNCE_MS = 1500;
// v2.7.1: 카메라 고해상도(1920×1080) + 연속 자동초점 → 실패 시 1280×720 → 최후 facingMode:'environment'
const BARCODE_CAM_TIERS = [
  {
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1920, min: 1280 },
      height: { ideal: 1080, min: 720 },
      focusMode: { ideal: 'continuous' },
    },
    audio: false,
  },
  { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
  { video: { facingMode: 'environment' }, audio: false },
];
const bState = {
  open: false,
  stream: null,
  detector: null,
  timer: null,
  busy: false,
  lastCode: '',
  lastAt: 0,
  log: [],
  // v2.7.1 카메라 트랙(자동초점·줌·해상도 배지)
  track: null,
  caps: null,
  zoom: null,
  zoomSupported: false,
  zoomMin: 1,
  zoomMax: 1,
  // v2.8 선명한 사진 스캔
  photoBusy: false,
};

function shortDrugName(name) {
  return String(name || '').replace(/밀리그램/g, 'mg').replace(/\(.*$/, '').trim().slice(0, 40);
}

function vibrate(ms = 40) {
  try { if (navigator.vibrate) navigator.vibrate(ms); } catch (_) {}
}

function setBarcodeStatus(text) {
  const box = $('#barcodeStatus');
  if (box) box.textContent = text || '';
}

function appendBarcodeLog(entry) {
  bState.log.unshift(entry);
  if (bState.log.length > 6) bState.log.length = 6;
  const list = $('#barcodeLog');
  if (!list) return;
  list.textContent = '';
  for (const e of bState.log) {
    const li = el('li', e.matched ? '' : 'is-miss');
    li.append(el('span', 'barcode-log-name', e.text));
    const d = new Date(e.at || Date.now());
    li.append(el('span', 'barcode-log-sub', `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`));
    list.append(li);
  }
}

function resetBarcodeDebounce() {
  bState.lastCode = '';
  bState.lastAt = 0;
}

/**
 * 바코드 원문 하나 처리 — 카메라(BarcodeDetector) · 수동 숫자 입력 · QA 테스트가 모두 이 함수를 씁니다.
 * · 같은 바코드는 1.5초 디바운스(손 떨림 연속 중복 방지)
 * · 같은 약이 이미 목록에 있으면 완통 +1 (중복 카드 X), 새 약이면 완통 1 카드로 가나다순 삽입
 */
function handleBarcodeValue(rawValue, opts = {}) {
  const parsed = parseBarcode(rawValue);
  if (!parsed) return { ok: false, matched: false, message: '바코드 내용이 비어 있어요.' };
  if (parsed.kind === 'text') {
    const msg = '바코드 숫자가 아니라 글자예요. 약품의 EAN-13 · GS1 바코드를 비춰 주세요.';
    setBarcodeStatus(msg);
    return { ok: false, matched: false, parsed, message: msg };
  }
  const codeKey = String(parsed.digits || parsed.code || '');
  const now = Date.now();
  if (!opts.noDebounce && bState.lastCode === codeKey && now - bState.lastAt < BARCODE_DEBOUNCE_MS) {
    return { ok: true, debounced: true, matched: false, parsed };
  }
  bState.lastCode = codeKey;
  bState.lastAt = now;

  const drug = findDrugByBarcode(parsed);
  if (!drug) {
    const msg = parsed.kind === 'insurance'
      ? `보험코드 ${codeKey} — 약품 목록에서 찾지 못했어요.`
      : `바코드 ${codeKey} — 우리 사입 목록의 표준코드에 없어요. 약품명으로 직접 추가해 주세요.`;
    setBarcodeStatus(msg);
    appendBarcodeLog({ matched: false, text: `못 찾음 · ${codeKey}`, at: now });
    if (opts.source !== 'silent') showToast('목록에 없는 바코드예요', 2000);
    return { ok: true, matched: false, parsed, message: msg };
  }

  const res = addOrIncrementShelfItem(drug, 1, {
    source: 'barcode',
    note: `바코드 ${parsed.gtin13 || parsed.code}`,
  });
  const shortName = shortDrugName(drug.name);
  const msg = res.isNew ? `${shortName} · 완통 1` : `${shortName} · 완통 +1 (${res.total}통)`;
  setBarcodeStatus(msg);
  appendBarcodeLog({ matched: true, text: msg, at: now });
  vibrate(40);
  showToast(msg, 1800);
  return { ok: true, matched: true, drug, parsed, isNew: res.isNew, total: res.total, before: res.before, message: msg };
}

async function detectBarcodeSupport() {
  if (typeof window.BarcodeDetector === 'undefined') return [];
  try {
    if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      const list = await window.BarcodeDetector.getSupportedFormats();
      return BARCODE_WANTED_FORMATS.filter((f) => list.includes(f));
    }
    return BARCODE_WANTED_FORMATS.slice();
  } catch (_) {
    return [];
  }
}

function stopBarcodeCamera() {
  if (bState.timer) { clearInterval(bState.timer); bState.timer = null; }
  bState.busy = false;
  if (bState.stream) {
    try { bState.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    bState.stream = null;
  }
  const video = $('#barcodeVideo');
  if (video) {
    try { video.pause(); } catch (_) {}
    video.srcObject = null;
  }
  bState.detector = null;
  bState.track = null;
  bState.caps = null;
  bState.zoom = null;
  bState.zoomSupported = false;
  const badge = $('#barcodeResBadge');
  if (badge) { badge.textContent = ''; badge.hidden = true; }
  renderBarcodeZoomChips();
  const hint = $('#barcodeRefocusHint');
  if (hint) hint.textContent = '화면을 탭하면 초점을 다시 맞춰요';
}

// v2.7.1: 카메라 트랙의 실제 해상도(videoWidth×videoHeight)를 시트 구석에 작게 표시
function updateBarcodeResBadge() {
  const video = $('#barcodeVideo');
  const badge = $('#barcodeResBadge');
  if (!badge) return;
  const w = (video && video.videoWidth) || 0;
  const h = (video && video.videoHeight) || 0;
  if (w && h) {
    badge.textContent = `${w}×${h}`;
    badge.hidden = false;
  } else {
    badge.textContent = '';
    badge.hidden = true;
  }
}

// v2.7.1: 줌 버튼(1x · 1.5x · 2x) 표시 — 기기가 줌을 지원할 때만 노출
function renderBarcodeZoomChips() {
  const group = $('#barcodeZoomGroup');
  if (!group) return;
  const supported = !!bState.zoomSupported && !!bState.track;
  group.hidden = !supported;
  if (!supported) return;
  group.querySelectorAll('.barcode-zoom-chip').forEach((btn) => {
    const z = Number(btn.dataset.zoom);
    const ok = z >= bState.zoomMin - 1e-6 && z <= bState.zoomMax + 1e-6;
    btn.hidden = !ok;
    const active = ok && Math.abs((bState.zoom || 1) - z) < 0.05;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

async function applyBarcodeZoom(z) {
  const track = bState.track;
  if (!track || !bState.zoomSupported) return false;
  const val = Math.min(bState.zoomMax, Math.max(bState.zoomMin, Number(z) || 1));
  try {
    await track.applyConstraints({ advanced: [{ zoom: val }] });
    bState.zoom = val;
    renderBarcodeZoomChips();
    return true;
  } catch (_) {
    return false;
  }
}

// v2.7.1: 트랙 열림 직후 연속 자동초점 + 기본 1.5x 줌 적용
async function tuneBarcodeTrack(stream) {
  bState.track = null;
  bState.caps = null;
  bState.zoom = null;
  bState.zoomSupported = false;
  let track = null;
  try { track = (stream && stream.getVideoTracks) ? stream.getVideoTracks()[0] : null; } catch (_) {}
  if (!track) { renderBarcodeZoomChips(); return; }
  bState.track = track;
  let caps = {};
  try { caps = (typeof track.getCapabilities === 'function' && track.getCapabilities()) || {}; } catch (_) {}
  bState.caps = caps || {};
  // ① 연속 자동초점
  const focusModes = Array.isArray(bState.caps.focusMode) ? bState.caps.focusMode : [];
  if (focusModes.includes('continuous')) {
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) {}
  }
  // ② 줌 — 지원 시 기본 1.5x(최대가 1.5 미만이면 1x)
  const zoom = bState.caps.zoom;
  if (zoom && Number.isFinite(zoom.max) && Number.isFinite(zoom.min) && zoom.max > zoom.min) {
    bState.zoomSupported = true;
    bState.zoomMin = Number(zoom.min);
    bState.zoomMax = Number(zoom.max);
    const preferred = (bState.zoomMax >= 1.5 && bState.zoomMin <= 1.5) ? 1.5 : 1;
    bState.zoom = Math.min(bState.zoomMax, Math.max(bState.zoomMin, preferred));
    await applyBarcodeZoom(bState.zoom);
  }
  renderBarcodeZoomChips();
}

// v2.7.1: 비디오 화면 탭 → 수동 재초점(single-shot 후 continuous 복귀)
async function refocusBarcodeCamera() {
  const track = bState.track;
  if (!track) return false;
  const modes = (bState.caps && Array.isArray(bState.caps.focusMode)) ? bState.caps.focusMode : [];
  const hint = $('#barcodeRefocusHint');
  try {
    if (modes.includes('single-shot')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
      if (hint) hint.textContent = '초점 다시 맞추는 중…';
      setTimeout(async () => {
        if (bState.track !== track) return;
        if (modes.includes('continuous')) {
          try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) {}
        }
        if (hint) hint.textContent = '화면을 탭하면 초점을 다시 맞춰요';
      }, 900);
      return true;
    }
    if (modes.includes('continuous')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      return true;
    }
  } catch (_) {}
  return false;
}

// v2.7.1: 고해상도 → 720p → 기본 순 폴백으로 카메라 스트림 열기
async function openBarcodeStream() {
  let lastErr = null;
  for (const constraints of BARCODE_CAM_TIERS) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = (err && err.name) || '';
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError' || name === 'NotReadableError') break;
    }
  }
  throw lastErr || new Error('getUserMedia 실패');
}

function startBarcodeLoop() {
  if (bState.timer) { clearInterval(bState.timer); bState.timer = null; }
  bState.timer = setInterval(async () => {
    const video = $('#barcodeVideo');
    if (bState.busy || !bState.detector || !video || video.readyState < 2) return;
    bState.busy = true;
    try {
      const codes = await bState.detector.detect(video);
      for (const c of codes || []) {
        if (c && c.rawValue) handleBarcodeValue(c.rawValue, { source: 'camera' });
      }
    } catch (_) {
      // 프레임 한 장을 못 읽는 건 흔한 일이라 조용히 넘어갑니다
    } finally {
      bState.busy = false;
    }
  }, 220);
}

async function openBarcodeSheet() {
  const sheet = $('#barcodeSheet');
  if (!sheet) return;
  ensureDrugsLoaded();
  resetBarcodeDebounce();
  bState.log = [];
  const list = $('#barcodeLog');
  if (list) list.textContent = '';
  sheet.hidden = false;
  bState.open = true;
  const wrap = $('#barcodeCamWrap');
  const manual = $('#barcodeManualInput');
  if (manual) manual.value = '';
  if (wrap) wrap.hidden = false;
  setBarcodeStatus('바코드를 카메라 창 가운데에 비춰 주세요.');

  const formats = await detectBarcodeSupport();
  if (!formats.length) {
    // 미지원 브라우저: 안내 문구 + 수동 숫자 입력칸 즉시 노출
    if (wrap) wrap.hidden = true;
    setBarcodeStatus('이 브라우저는 바코드 자동 인식을 지원하지 않아요. 아래 칸에 바코드 숫자를 직접 입력해 주세요.');
    if (manual) { try { manual.focus({ preventScroll: true }); } catch (_) { manual.focus(); } }
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (wrap) wrap.hidden = true;
    setBarcodeStatus('카메라를 열 수 없어요. 아래 칸에 바코드 숫자를 직접 입력해 주세요.');
    return;
  }
  try {
    const stream = await openBarcodeStream();
    if (!bState.open) { // 여는 사이 시트가 닫혔으면 바로 정리
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      return;
    }
    bState.stream = stream;
    const video = $('#barcodeVideo');
    video.srcObject = stream;
    video.onloadedmetadata = updateBarcodeResBadge;
    video.onresize = updateBarcodeResBadge;
    try { await video.play(); } catch (_) {}
    updateBarcodeResBadge();
    await tuneBarcodeTrack(stream); // v2.7.1 연속 자동초점 · 기본 1.5x 줌
    updateBarcodeResBadge();
    try {
      bState.detector = new window.BarcodeDetector({ formats });
    } catch (_) {
      bState.detector = new window.BarcodeDetector();
    }
    startBarcodeLoop();
  } catch (err) {
    if (wrap) wrap.hidden = true;
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    setBarcodeStatus(denied
      ? '카메라 권한이 꺼져 있어요. 주소창의 카메라 권한을 허용하거나, 아래 칸에 바코드 숫자를 직접 입력해 주세요.'
      : '카메라를 열 수 없어요. 아래 칸에 바코드 숫자를 직접 입력해 주세요.');
  }
}

function closeBarcodeSheet() {
  const sheet = $('#barcodeSheet');
  if (sheet) sheet.hidden = true;
  bState.open = false;
  stopBarcodeCamera();
  resetBarcodeDebounce();
}

function onBarcodeManualSubmit() {
  const input = $('#barcodeManualInput');
  const raw = ((input && input.value) || '').replace(/[^\d]/g, '');
  if (!raw) {
    setBarcodeStatus('바코드 숫자를 입력해 주세요.');
    if (input) input.focus();
    return;
  }
  const res = handleBarcodeValue(raw, { source: 'manual' });
  if (res && res.matched && input) {
    input.value = '';
    input.focus();
  }
}

// ============================================================
// v2.8 · 📸 선명한 사진으로 스캔 (카메라 앱 고화질 정지 사진 → BarcodeDetector)
//  · 라이브 카메라 피드가 작은 2D DataMatrix 를 못 읽는 실기 피드백("해상도가 모자라") 대응
//  · ① 원본 전체 → ② 중앙 60% 크롭 → ③ 안내 후 수동 입력 유지
// ============================================================
async function loadPhotoBitmap(file) {
  if (typeof window.createImageBitmap === 'function') {
    try { return await window.createImageBitmap(file); } catch (_) {}
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { try { URL.revokeObjectURL(url); } catch (_) {} resolve(img); };
    img.onerror = () => { try { URL.revokeObjectURL(url); } catch (_) {} reject(new Error('image load failed')); };
    img.src = url;
  });
}

function cropCenterCanvas(img, ratio = 0.6) {
  const w = img.width || img.videoWidth || 0;
  const h = img.height || img.videoHeight || 0;
  if (!w || !h) return null;
  const cw = Math.max(1, Math.round(w * ratio));
  const ch = Math.max(1, Math.round(h * ratio));
  const sx = Math.round((w - cw) / 2);
  const sy = Math.round((h - ch) / 2);
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  try { ctx.drawImage(img, sx, sy, cw, ch, 0, 0, cw, ch); } catch (_) { return null; }
  return canvas;
}

async function safeDetectBarcode(detector, source) {
  try {
    const r = await detector.detect(source);
    return Array.isArray(r) ? r : [];
  } catch (_) {
    return [];
  }
}

async function ensurePhotoDetector() {
  if (bState.detector) return bState.detector;
  if (typeof window.BarcodeDetector === 'undefined') return null;
  const formats = await detectBarcodeSupport();
  try {
    return formats.length ? new window.BarcodeDetector({ formats }) : new window.BarcodeDetector();
  } catch (_) {
    try { return new window.BarcodeDetector(); } catch (_) { return null; }
  }
}

async function scanBarcodeFromPhoto(file) {
  if (!file || bState.photoBusy) return null;
  const btn = $('#barcodePhotoBtn');
  bState.photoBusy = true;
  if (btn) { btn.disabled = true; btn.textContent = '🔎 사진에서 바코드 찾는 중…'; }
  setBarcodeStatus('사진에서 바코드를 찾고 있어요…');
  try {
    const detector = await ensurePhotoDetector();
    if (!detector) {
      setBarcodeStatus('이 브라우저는 바코드 자동 인식을 지원하지 않아요. 아래 칸에 바코드 숫자를 직접 입력해 주세요.');
      return null;
    }
    const bitmap = await loadPhotoBitmap(file);
    if (!bitmap) {
      setBarcodeStatus('사진을 열지 못했어요. 다시 찍거나 아래 칸에 바코드 숫자를 직접 입력해 주세요.');
      return null;
    }
    // ① 원본 전체
    let codes = await safeDetectBarcode(detector, bitmap);
    if (!codes.length) {
      // ② 중앙 60% 크롭 — 병의 작은 2D DataMatrix 대응
      const cropped = cropCenterCanvas(bitmap, 0.6);
      if (cropped) codes = await safeDetectBarcode(detector, cropped);
    }
    const first = (codes || []).find((c) => c && c.rawValue);
    if (first) {
      return handleBarcodeValue(first.rawValue, { source: 'photo', noDebounce: true });
    }
    // ③ 그래도 못 찾으면 1회 안내 + 수동 입력 유지
    setBarcodeStatus('사진에서 바코드를 찾지 못했어요. 바코드가 크게 보이도록 바짝 찍거나, 아래 칸에 숫자를 직접 입력해 주세요.');
    showToast('사진에서 바코드를 찾지 못했어요', 2200);
    return null;
  } catch (_) {
    setBarcodeStatus('사진에서 바코드를 읽지 못했어요. 다시 찍거나 아래 칸에 숫자를 직접 입력해 주세요.');
    return null;
  } finally {
    bState.photoBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📸 선명한 사진으로 스캔';
    }
  }
}

function onBarcodePhotoPicked(ev) {
  const input = ev && ev.target;
  const file = input && input.files && input.files[0];
  if (input) input.value = ''; // 같은 사진을 다시 고를 수 있게
  if (!file) return Promise.resolve(null);
  return scanBarcodeFromPhoto(file);
}

// ============================================================
// v2.8 · 🎤 말로 부르기 (Gemini 음성 인식 — MediaRecorder → hyper-handler mode:"audio")
//   · 지원: isAnalyzeReady() + getUserMedia + MediaRecorder → 짧게 녹음 후 Gemini 받아쓰기
//   · 미지원(로컬 전용·구형 브라우저): 기존 v2.7 SpeechRecognition 폴백 그대로
// ============================================================
const vState = {
  recognition: null,
  listening: false,
  speechBase: '',
  stopRequested: false,
  parsed: [],
  preview: [],
  // v2.8 Gemini 녹음
  recorder: null,
  stream: null,
  chunks: [],
  recStartedAt: 0,
  recTimer: null,
  recMime: '',
  uploading: false,
  geminiItems: null,   // Gemini 가 돌려준 항목(편집 전까지 미리보기 우선)
  drugHints: null,     // 우리 약국 사입 약품명 후보 캐시
  sheetClosed: false,
};

const REC_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
const REC_MAX_SECONDS = 60;

function voiceRecognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function geminiVoiceSupported() {
  return isAnalyzeReady()
    && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
    && typeof window.MediaRecorder !== 'undefined';
}

function pickRecMime() {
  if (typeof window.MediaRecorder === 'undefined' || typeof window.MediaRecorder.isTypeSupported !== 'function') return '';
  return REC_MIMES.find((m) => window.MediaRecorder.isTypeSupported(m)) || '';
}

function formatRecTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function setVoiceStatus(text, isError) {
  const box = $('#voiceStatus');
  if (!box) return;
  box.textContent = text || '';
  box.className = 'voice-status' + (isError ? ' is-error' : '');
}

function setVoiceMicUi() {
  const btn = $('#voiceMicBtn');
  if (!btn) return;
  const uploading = !!vState.uploading;
  const listening = !!vState.listening && !uploading;
  btn.classList.toggle('is-listening', listening);
  btn.classList.toggle('is-uploading', uploading);
  btn.disabled = uploading;
  if (uploading) btn.textContent = '✨ 받아쓰는 중…';
  else if (listening) btn.textContent = '■ 말하기 멈추기';
  else btn.textContent = '🎤 말하기 시작';
  btn.setAttribute('aria-pressed', listening ? 'true' : 'false');
}

/** Gemini 항목 → 기존 voice 미리보기/추가 파이프라인이 쓰는 item 모양 */
function toVoiceItem(it) {
  const src = it || {};
  // v2.8.1: Gemini 항목도 영문 약어 → 한글 표기 (예: 글루코파지XR서방정 → 글루코파지엑스알서방정)
  const name = toKoreanAbbrev(String(src.name || '').trim());
  return {
    raw: name,
    name,
    strength: String(src.strength || '').trim().toLowerCase(), // 예: '10/5mg'
    spec: String(src.pack_size || src.spec || '').trim(),      // 예: '30정'
    qty: Math.max(1, Math.min(999, parseInt(src.qty, 10) || 1)),
    unit: '통',
    confidence: typeof src.confidence === 'number' ? src.confidence : null,
  };
}

function updateVoicePreview() {
  const area = $('#voiceText');
  const box = $('#voicePreview');
  const addBtn = $('#voiceAddBtn');
  const text = (area && area.value) || '';
  // v2.8: Gemini 가 돌려준 항목이 있으면 그걸 우선 사용(사용자가 글을 고치면 geminiItems 를 비우고 로컬 파서로)
  const res = vState.geminiItems ? { items: vState.geminiItems } : parseVoiceText(text);
  vState.parsed = res.items;
  vState.preview = res.items.map((item) => ({ item, drug: matchDrugForVoice(item) }));
  if (box) {
    box.textContent = '';
    for (const { item, drug } of vState.preview) {
      const li = el('li', 'voice-preview-item' + (drug ? '' : ' is-miss'));
      const top = el('div', 'voice-pv-top');
      top.append(el('span', 'voice-pv-name', drug ? drug.name : item.name));
      top.append(el('span', 'voice-pv-qty', `${item.qty}${item.unit || '통'}`));
      li.append(top);
      if (drug) {
        const specText = item.spec || drug.specText || '';
        const bits = [drugCodeText(drug.code)];
        if (specText) bits.push(`규격 ${specText}`);
        if (item.strength) bits.push(`함량 ${item.strength}`);
        bits.push(drug.stocked ? '우리 사입' : '전국 마스터');
        if (typeof item.confidence === 'number' && item.confidence < 0.6) bits.push('확인 필요(신뢰도 낮음)');
        li.append(el('div', 'voice-pv-sub', bits.join(' · ')));
      } else {
        li.append(el('div', 'voice-pv-sub',
          `${item.spec ? '규격 ' + item.spec + ' · ' : ''}목록에서 못 찾았어요 — 그대로 추가하면 ‘약품 확인 필요’로 들어가요`));
      }
      box.append(li);
    }
  }
  if (addBtn) {
    const n = vState.preview.length;
    addBtn.disabled = n === 0;
    addBtn.textContent = n ? `목록에 추가 (${n}품목)` : '목록에 추가';
  }
}

function onVoiceTextInput() {
  // 받아쓴 글을 사용자가 직접 고치면 Gemini 항목은 버리고 로컬 파서(v2.7.1)로 다시 미리보기
  if (vState.geminiItems) vState.geminiItems = null;
  updateVoicePreview();
}

// ---------- v2.8 Gemini 녹음 ----------
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s); // data URL 접두사 제거(순수 base64)
    };
    fr.onerror = () => reject(new Error('read failed'));
    fr.readAsDataURL(blob);
  });
}

async function getVoiceDrugHints() {
  if (Array.isArray(vState.drugHints) && vState.drugHints.length) return vState.drugHints;
  await ensureDrugsLoaded();
  const names = getPharmacyDrugNames(300);
  if (names.length) vState.drugHints = names;
  return names;
}

function cleanupGeminiStream() {
  const stream = vState.stream;
  vState.stream = null;
  if (stream) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  }
}

function clearRecTimer() {
  if (vState.recTimer) { clearInterval(vState.recTimer); vState.recTimer = null; }
}

async function startGeminiRecording() {
  if (vState.uploading) return;
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (_) {
    setVoiceStatus('마이크 권한이 필요해요. 주소창의 마이크 권한을 허용하거나 아래 칸에 직접 입력해 주세요.', true);
    return;
  }
  const sheet = $('#voiceSheet');
  if (vState.sheetClosed || !sheet || sheet.hidden) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    return;
  }
  const mime = pickRecMime();
  let rec;
  try {
    rec = mime ? new window.MediaRecorder(stream, { mimeType: mime }) : new window.MediaRecorder(stream);
  } catch (_) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    setVoiceStatus('녹음을 시작하지 못했어요. 아래 칸에 직접 입력해 주세요.', true);
    return;
  }
  vState.chunks = [];
  vState.recMime = mime;
  vState.stopRequested = false;
  vState.recStartedAt = Date.now();
  rec.ondataavailable = (e) => { if (e.data && e.data.size) vState.chunks.push(e.data); };
  rec.onstop = () => { finishGeminiRecording(); };
  rec.onerror = () => {
    clearRecTimer();
    vState.listening = false;
    cleanupGeminiStream();
    vState.recorder = null;
    setVoiceMicUi();
    setVoiceStatus('녹음에 문제가 생겼어요. 다시 시도하거나 아래 칸에 직접 입력해 주세요.', true);
  };
  vState.recorder = rec;
  vState.stream = stream;
  try {
    rec.start(250); // 250ms 청크
  } catch (_) {
    cleanupGeminiStream();
    vState.recorder = null;
    setVoiceStatus('녹음을 시작하지 못했어요. 아래 칸에 직접 입력해 주세요.', true);
    return;
  }
  vState.listening = true;
  setVoiceMicUi();
  setVoiceStatus('듣고 있어요… 약 이름·함량·규격·통 수를 말해 주세요.');
  clearRecTimer();
  vState.recTimer = setInterval(() => {
    if (!vState.listening || !vState.recorder) return;
    const sec = Math.floor((Date.now() - vState.recStartedAt) / 1000);
    if (sec >= REC_MAX_SECONDS) { // 60초에 자동 정지
      stopGeminiRecording();
      return;
    }
    setVoiceStatus(`● 녹음 중 ${formatRecTime(sec)} — 멈추려면 ‘말하기 멈추기’를 누르세요 (최대 60초)`);
  }, 1000);
}

function stopGeminiRecording() {
  clearRecTimer();
  if (!vState.recorder) { vState.listening = false; setVoiceMicUi(); return; }
  vState.listening = false;
  setVoiceMicUi();
  const rec = vState.recorder;
  try {
    if (rec.state !== 'inactive') rec.stop();
  } catch (_) {
    cleanupGeminiStream();
    vState.recorder = null;
  }
  // rec.stop() → onstop → finishGeminiRecording()
}

async function toggleGeminiRecording() {
  if (vState.uploading) return;
  if (vState.listening) { stopGeminiRecording(); return; }
  await startGeminiRecording();
}

function applyGeminiVoiceResult(res) {
  // v2.8.1: 받아쓴 원문(transcript)도 영문 약어 → 한글 표기로 보여 줌
  const transcript = toKoreanAbbrev(String((res && res.transcript) || '').trim());
  const rawItems = (res && Array.isArray(res.items)) ? res.items : [];
  const items = rawItems.map(toVoiceItem).filter((it) => it.name);
  const area = $('#voiceText');
  if (area) {
    // 기존에 직접 쳐 둔 글은 남기고 받아쓴 원문을 이어 붙임
    const existing = (area.value || '').trim();
    area.value = [existing, transcript].filter(Boolean).join(' ').trim();
  }
  if (items.length) {
    vState.geminiItems = items;
    updateVoicePreview();
    setVoiceStatus('받아쓰기 완료! 내용을 확인하고 고칠 부분이 있으면 아래 칸에서 고친 뒤 ‘목록에 추가’를 눌러 주세요.');
    return;
  }
  // 항목이 없으면 받아쓴 원문을 로컬 파서로 (Gemini 가 JSON 이 아닌 글만 준 경우)
  vState.geminiItems = null;
  updateVoicePreview();
  if (transcript) {
    setVoiceStatus('받아쓰기 완료! 내용을 확인하고 고칠 부분이 있으면 아래 칸에서 고친 뒤 ‘목록에 추가’를 눌러 주세요.');
  } else {
    setVoiceStatus('녹음에서 말씀을 받아쓰지 못했어요. 다시 말해 주세요.', true);
  }
}

async function finishGeminiRecording() {
  const rec = vState.recorder;
  const stream = vState.stream;
  const chunks = vState.chunks;
  const mime = (rec && rec.mimeType) || vState.recMime || 'audio/webm';
  const startedAt = vState.recStartedAt || Date.now();
  vState.recorder = null;
  vState.stream = null;
  vState.chunks = [];
  clearRecTimer();
  if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {} }
  vState.listening = false;
  setVoiceMicUi();
  const sheet = $('#voiceSheet');
  if (vState.sheetClosed || !sheet || sheet.hidden) return; // 시트를 닫으면 결과 무시

  const totalBytes = chunks.reduce((n, c) => n + ((c && c.size) || 0), 0);
  const recMs = Date.now() - startedAt;
  if (!totalBytes || recMs < 300) {
    setVoiceStatus('녹음이 너무 짧아요. 다시 말해 주세요.', true);
    return;
  }
  const blob = new Blob(chunks, { type: mime });
  vState.uploading = true;
  setVoiceMicUi();
  setVoiceStatus('Gemini가 약품명으로 정리하는 중… (보통 5~15초)');
  try {
    const audioBase64 = await blobToBase64(blob);
    const drugHints = await getVoiceDrugHints();
    const res = await analyzeShelfAudio({
      audioBase64,
      mimeType: blob.type || mime || 'audio/webm',
      drugHints,
    });
    if (vState.sheetClosed || sheet.hidden) return;
    applyGeminiVoiceResult(res);
  } catch (err) {
    if (vState.sheetClosed || sheet.hidden) return;
    setVoiceStatus((err && err.message) || '음성 인식을 하지 못했어요. 잠시 후 다시 시도해 주세요.', true);
  } finally {
    vState.uploading = false;
    if (!vState.sheetClosed && !sheet.hidden) setVoiceMicUi();
  }
}

// 시트 닫기·다시 열기 — 진행 중인 녹음/타이머 정리
function abortGeminiRecording() {
  clearRecTimer();
  const rec = vState.recorder;
  vState.recorder = null;
  vState.chunks = [];
  vState.recStartedAt = 0;
  vState.listening = false;
  if (rec) {
    rec.ondataavailable = null;
    rec.onstop = null;
    rec.onerror = null;
    try { if (rec.state !== 'inactive') rec.stop(); } catch (_) {}
  }
  cleanupGeminiStream();
}

// ---------- v2.7 SpeechRecognition 폴백 (Gemini 미지원 환경) ----------
function stopVoiceListening() {
  vState.stopRequested = true;
  if (vState.recognition) {
    try { vState.recognition.stop(); } catch (_) {}
  }
  vState.listening = false;
  setVoiceMicUi();
  setVoiceStatus('말하기를 멈췄어요. 내용을 확인하고 ‘목록에 추가’를 눌러 주세요.');
}

function startLocalSpeechListening() {
  const Ctor = voiceRecognitionCtor();
  if (!Ctor) {
    setVoiceStatus('이 브라우저는 음성 인식을 지원하지 않아요. 아래 칸에 직접 입력하거나 붙여넣어 주세요.', true);
    return;
  }
  if (vState.listening) { stopVoiceListening(); return; }
  const area = $('#voiceText');
  vState.speechBase = ((area && area.value) || '').trim();
  vState.stopRequested = false;

  if (!vState.recognition) {
    const rec = new Ctor();
    rec.lang = 'ko-KR';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => {
      vState.listening = true;
      setVoiceMicUi();
      setVoiceStatus('듣고 있어요… 약 이름·규격·통 수를 말해 주세요.');
    };
    rec.onresult = (ev) => {
      let finalText = '';
      let interim = '';
      for (let i = 0; i < ev.results.length; i++) {
        const r = ev.results[i];
        const t = r && r[0] ? r[0].transcript : '';
        if (r.isFinal) finalText += t;
        else interim += t;
      }
      const a = $('#voiceText');
      const base = vState.speechBase ? vState.speechBase + ' ' : '';
      if (a) a.value = toKoreanAbbrev((base + finalText + interim).trim());
      vState.geminiItems = null;
      updateVoicePreview();
    };
    rec.onerror = (ev) => {
      const code = ev && ev.error;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceStatus('마이크 권한이 필요해요. 주소창의 마이크 권한을 허용하거나 아래 칸에 직접 입력해 주세요.', true);
        vState.stopRequested = true;
      } else if (code === 'no-speech') {
        setVoiceStatus('소리가 들리지 않았어요. 다시 말해 보거나 아래 칸에 직접 입력해 주세요.', true);
        vState.stopRequested = true;
      } else if (code === 'aborted') {
        // 사용자가 멈춘 경우는 조용히 넘어갑니다
      } else if (code !== 'network') {
        setVoiceStatus('음성 인식에 문제가 있어요. 아래 칸에 직접 입력해 주세요.', true);
        vState.stopRequested = true;
      }
    };
    rec.onend = () => {
      if (vState.listening && !vState.stopRequested) {
        // continuous 모드에서 브라우저가 자동으로 끊은 경우 다시 이어서 듣기
        try { rec.start(); return; } catch (_) {}
      }
      vState.listening = false;
      setVoiceMicUi();
      if (!vState.stopRequested) setVoiceStatus('듣기를 마쳤어요. 내용을 확인하고 ‘목록에 추가’를 눌러 주세요.');
    };
    vState.recognition = rec;
  }
  try {
    vState.recognition.start();
    vState.listening = true;
    setVoiceMicUi();
    setVoiceStatus('듣고 있어요… 약 이름·규격·통 수를 말해 주세요.');
  } catch (_) {
    try { vState.recognition.stop(); } catch (_) {}
    vState.listening = false;
    setVoiceMicUi();
  }
}

/** #voiceMicBtn 클릭 — Gemini 녹음 모드(지원 시) 또는 기존 SpeechRecognition 폴백 */
function startVoiceListening() {
  if (geminiVoiceSupported()) {
    toggleGeminiRecording();
    return;
  }
  startLocalSpeechListening();
}

function openVoiceSheet() {
  const sheet = $('#voiceSheet');
  if (!sheet) return;
  sheet.hidden = false;
  vState.sheetClosed = false;
  abortGeminiRecording();
  vState.uploading = false;
  vState.geminiItems = null;
  vState.stopRequested = true;
  if (vState.recognition) { try { vState.recognition.stop(); } catch (_) {} }
  vState.listening = false;
  setVoiceMicUi();
  const area = $('#voiceText');
  if (area) area.value = '';
  updateVoicePreview();
  const gemini = geminiVoiceSupported();
  if (gemini) {
    setVoiceStatus('‘말하기 시작’을 누르고 약 이름·함량·규격·통 수를 말해 주세요. 잠시 뒤 받아써요.');
  } else if (!voiceRecognitionCtor()) {
    setVoiceStatus('이 브라우저는 음성 인식을 지원하지 않아요. 아래 칸에 직접 입력하거나 붙여넣어 주세요.', true);
  } else {
    setVoiceStatus('‘말하기 시작’을 누르고 말하거나, 아래 칸에 직접 입력해 주세요.');
  }
  if (area) { try { area.focus({ preventScroll: true }); } catch (_) { area.focus(); } }
  ensureDrugsLoaded().then(() => {
    if (!vState.drugHints) {
      const names = getPharmacyDrugNames(300);
      if (names.length) vState.drugHints = names;
    }
    if (!sheet.hidden) updateVoicePreview();
  });
}

function closeVoiceSheet() {
  const sheet = $('#voiceSheet');
  if (sheet) sheet.hidden = true;
  vState.sheetClosed = true;
  vState.stopRequested = true;
  if (vState.recognition) { try { vState.recognition.stop(); } catch (_) {} }
  abortGeminiRecording();
  vState.uploading = false;
  vState.geminiItems = null;
  setVoiceMicUi();
}

function addVoiceItems() {
  updateVoicePreview();
  if (!vState.preview.length) {
    showToast('먼저 약 이름과 통 수를 말하거나 입력해 주세요.');
    return { added: 0, merged: 0 };
  }
  let added = 0;
  let merged = 0;
  for (const { item, drug } of vState.preview) {
    const matched = drug || null;
    const targetDrug = matched || {
      code: '',
      name: item.name,
      spec: item.spec || '',
      unit: guessUnit(item.spec),
      specText: item.spec || '',
      stocked: false,
    };
    const opts = {
      source: 'voice',
      specText: item.spec || (matched ? matched.specText : '') || '',
      strength: item.strength || '',
      manualConfirmed: true, // 말한 내용을 미리보기로 확인하고 추가함
      unmatched: !matched,
    };
    if (!matched) opts.note = '말로 부르기 · 약품 확인 필요';
    else if (item.strength) opts.note = `말로 부르기 · 함량 ${item.strength}`;
    else opts.note = '말로 부르기';
    const res = addOrIncrementShelfItem(targetDrug, item.qty || 1, opts);
    if (res.isNew) added++; else merged++;
  }
  closeVoiceSheet();
  showToast(`말로 부르기로 ${added + merged}품목을 담았어요${merged ? ` (기존 ${merged}품목은 완통 합산)` : ''}`, 2600);
  return { added, merged };
}

// ---------- 약장 사진 · 자동 인식 ----------
function setAutoStatus(text, kind) {
  const box = $('#shelfAutoStatus');
  if (!box) return;
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.textContent = text;
  box.className = 'auto-status' + (kind ? ' ' + kind : '');
  box.hidden = false;
}

// 자동 인식이 아직 꺼져 있을 때의 안내 문구
//  · 서버 설정(공용 설정)은 됐고 약국 코드만 없으면 → 코드를 넣으면 켜진다고 안내
//  · 서버 설정 자체가 비어 있으면 → 기존 문구 유지
function autoNotReadyMessage() {
  return isConfigured()
    ? '재고장 기록 탭에서 약국 코드를 넣으면 켜져요'
    : '설정 후 자동 인식 가능 (지금은 직접 검색 추가)';
}

function updateAutoButton() {
  const btn = $('#shelfAutoBtn');
  const hint = $('#shelfAutoHint');
  if (!btn) return;
  const ready = isAnalyzeReady();
  const photos = sState.photos || [];
  const pending = photos.filter((p) => !p.done);
  const hasPhoto = photos.length > 0 || !!sState.photoData;
  const total = photos.length;
  const multi = total > 1;
  const doneAll = photos.length > 0 && pending.length === 0;

  if (sState.autoBusy) {
    btn.disabled = true;
    btn.textContent = '';
    const sp = el('span', 'spinner spinner-light');
    sp.setAttribute('aria-hidden', 'true');
    const label = multi && sState.autoIndex
      ? ` 사진 ${sState.autoIndex}/${sState.autoTotal || total} 인식 중…`
      : ' 사진에서 약품 찾는 중…';
    btn.append(sp, document.createTextNode(label));
    hint.hidden = true;
    return;
  }
  btn.textContent = '';
  const icon = el('span', 'auto-icon', '✨');
  icon.setAttribute('aria-hidden', 'true');
  let btnLabel = ' 사진에서 자동 인식';
  if (multi && doneAll) btnLabel = ` 사진 ${total}장 인식 완료`;
  else if (multi && pending.length > 1) btnLabel = ` 사진 ${pending.length}장에서 자동 인식`;
  btn.append(icon, document.createTextNode(btnLabel));

  if (!ready) {
    btn.disabled = true;
    hint.textContent = autoNotReadyMessage();
    hint.hidden = false;
  } else if (!hasPhoto) {
    btn.disabled = true;
    hint.textContent = '약장 사진을 먼저 찍으면 사진 속 약품을 한 번에 찾아 드려요.';
    hint.hidden = false;
  } else if (doneAll) {
    btn.disabled = true;
    hint.hidden = true;
  } else {
    btn.disabled = false;
    hint.hidden = true;
  }
}

function applyRecognizedItems(items, opts = {}) {
  const photo = opts.photo || null;
  let matchedCount = 0;
  let unmatchedCount = 0;
  let added = 0;
  let mergedCount = 0;
  for (const it of items) {
    const name = String((it && it.drug_name) || '').trim();
    if (name.length < 2) continue;
    const match = matchDrugFromAI(it);
    let drug;
    let unmatched = false;
    if (match) {
      drug = match;
    } else {
      unmatched = true;
      const spec = String(it.pack_size || '').trim();
      drug = { code: '', name: name.slice(0, 120), spec: spec || '1', unit: guessUnit(spec), specText: spec || '' };
    }
    const visible = Math.min(20, Math.max(1, parseInt(it.visible_count, 10) || 1));
    const packSize = String(it.pack_size || '').trim();
    // 사진에 규격이 안 보였으면 약품 목록의 규격(우리 사입 품목은 가장 많이 사입한 포장)으로 채웁니다
    const specText = packSize || drug.specText || '';
    const conf = (typeof it.confidence === 'number' && Number.isFinite(it.confidence)) ? it.confidence : 0.5;
    const strength = String(it.strength || '').trim().slice(0, 40);
    const noteBits = [`자동 인식 ${Math.round(conf * 100)}%`];
    if (it.has_open_box) noteBits.push('열린 박스');
    if (it.note) noteBits.push(String(it.note).slice(0, 60));
    if (unmatched) noteBits.push('약품 수동 확인 필요');
    if (photo && opts.multi && opts.photoNo) noteBits.push(`사진 ${opts.photoNo}`);

    const newItem = {
      id: sState.nextId++,
      drug,
      specText,
      w: visible, d: 1, h: 1,
      empty: 0,
      openQty: 0,
      zeroState: null,
      auto: true,
      confidence: conf,
      openBox: !!it.has_open_box,
      unmatched,
      manualConfirmed: false,
      visibleCount: visible,
      strength,
      note: noteBits.join(' · '),
      photoId: photo ? photo.id : null,
      photoNo: photo ? (opts.photoNo || photo.idx + 1) : null,
      takenAt: photo ? photo.takenAt : null,
      takenSource: photo ? photo.takenSource : null,
      thumb: photo ? photo.thumb : null,
      overlapWith: null,
      overlapKept: false,
      overlapMerged: null,
    };

    // v2.4 겹침 자동 통합: 같은 배치의 “다른 사진”에 같은 약(보험코드+규격 / 이름+함량+규격)이
    //  또 나오면 별도 카드를 만들지 않고 이미 있는 1장 카드로 합칩니다.
    //  · 가로 값은 합산이 아니라 가장 크게 보인 앞줄 개수(최대). 두 더미라면 카드의 '따로 세기 (+합산)' 1탭.
    if (photo) {
      const pno = opts.photoNo || photo.idx + 1;
      const key = overlapKeyOf(newItem);
      const existing = sState.items.find((x) => x.photoId && x.photoId !== photo.id && !x.overlapKept
        && !x.manualSplit && overlapKeyOf(x) === key);
      if (existing) {
        const prev = existing.overlapMerged;
        const photos = prev ? prev.photos.slice() : [existing.photoNo];
        const counts = prev ? prev.counts.slice() : [existing.visibleCount ?? existing.w];
        if (photos[photos.length - 1] === pno) {
          // 같은 사진의 같은 약을 또 읽은 경우 → 그 사진의 개수는 큰 쪽
          counts[counts.length - 1] = Math.max(counts[counts.length - 1], visible);
        } else {
          photos.push(pno);
          counts.push(visible);
        }
        const mode = prev ? prev.mode : 'max';
        existing.overlapMerged = { photos, counts, mode };
        existing.openBox = existing.openBox || newItem.openBox;
        existing.visibleCount = Math.max(existing.visibleCount ?? 1, visible);
        const maxN = Math.min(20, Math.max(1, Math.max(...counts)));
        const sumN = Math.min(20, Math.max(1, counts.reduce((a, b) => a + b, 0)));
        existing.w = mode === 'sum' ? sumN : maxN;
        mergedCount++;
        continue;
      }
    }
    sState.items.push(newItem);
    added++;
    // 겹침으로 합쳐진 항목은 이미 있는 카드의 상태를 그대로 쓰므로 여기서만 셉니다
    if (match) matchedCount++; else unmatchedCount++;
  }
  renderShelfItems();
  return { added, matchedCount, unmatchedCount, mergedCount };
}

async function runShelfAutoRecognize() {
  if (sState.autoBusy) return;
  if (!isAnalyzeReady()) {
    showToast(autoNotReadyMessage());
    return;
  }
  // 단일 사진 호환: photos 가 비어 있으면 현재 photoData 로 1장 배치를 만든다
  if (!sState.photos.length && sState.photoData) {
    sState.photos = [{
      id: 'ph_single', idx: 0, thumb: sState.thumb, photoData: sState.photoData,
      takenAt: sState.takenAt, takenSource: sState.takenSource, done: false,
    }];
  }
  const total = sState.photos.length;
  if (!total) {
    showToast('먼저 약장 사진을 찍어 주세요.');
    return;
  }
  const multi = total > 1;
  sState.autoBusy = true;
  sState.autoTotal = total;
  sState.autoIndex = 1;
  setAutoStatus(multi ? `사진 1/${total} 인식 중… (보통 5~15초)` : '사진에서 약품을 찾는 중… (보통 5~15초)', 'busy');
  updateAutoButton();
  const sum = { added: 0, merged: 0, matched: 0, unmatched: 0, okPhotos: 0, failedPhotos: 0, errors: [] };
  try {
    await ensureDrugsLoaded();
    const area = ($('#shelfArea').value || '').trim();
    for (let i = 0; i < total; i++) {
      const ph = sState.photos[i];
      if (ph.done) continue;
      sState.autoIndex = i + 1;
      if (multi) setAutoStatus(`사진 ${i + 1}/${total} 인식 중… (보통 5~15초)`, 'busy');
      updateAutoButton();
      try {
        // 여러 장은 1장씩 순차로(동시 호출 없음) — Gemini 한도·429를 피한다
        const res = await analyzeShelfPhoto({ image: ph.photoData, area });
        const items = (res && Array.isArray(res.items)) ? res.items : [];
        const r = applyRecognizedItems(items, { photo: ph, photoNo: i + 1, multi });
        if (r.added > 0 || r.mergedCount > 0) {
          sum.added += r.added;
          sum.matched += r.matchedCount;
          sum.unmatched += r.unmatchedCount;
          sum.merged += r.mergedCount;
          sum.okPhotos++;
          ph.done = true;
          ph.photoData = null; // 인식이 끝난 사진의 전송본은 메모리에서 비움 (썸네일·EXIF 시각은 유지)
        }
      } catch (err) {
        sum.failedPhotos++;
        sum.errors.push(`사진 ${i + 1}: ${(err && err.message) ? err.message : '자동 인식에 실패했어요.'}`);
      }
      if (multi) renderShelfPhotos();
    }

    const unmatched = sum.unmatched;
    const merged = sum.merged;
    const failed = sum.failedPhotos;
    if (!multi) {
      // 단일 사진: 기존 안내 문구 유지
      if (sum.added === 0) {
        if (failed > 0) setAutoStatus(sum.errors[0], 'error');
        else setAutoStatus('사진에서 약을 찾지 못했어요. 약이 잘 보이게 다시 찍어 보세요.', 'warn');
        return;
      }
      setAutoStatus(
        `${sum.added}품목을 찾았어요${unmatched ? ` · ${unmatched}품목은 약품 확인 필요` : ''}. 가려진 곳만 고쳐 주세요.`,
        unmatched ? 'warn' : 'ok',
      );
      showToast(`사진에서 ${sum.added}품목을 한 번에 찾았어요`, 3000);
      return;
    }
    if (sum.added === 0 && merged === 0 && failed > 0) {
      setAutoStatus(sum.errors[0] || '자동 인식에 실패했어요. 잠시 후 다시 시도해 주세요.', 'error');
      return;
    }
    if (sum.added === 0 && merged === 0) {
      setAutoStatus('사진에서 약을 찾지 못했어요. 약이 잘 보이게 다시 찍어 보세요.', 'warn');
      return;
    }
    const bits = [`${sum.okPhotos}/${total}장에서 ${sum.added}품목을 찾았어요`];
    if (merged) bits.push(`겹침 통합 ${merged}건`);
    if (unmatched) bits.push(`${unmatched}품목은 약품 확인 필요`);
    if (failed) bits.push(`사진 ${failed}장 실패`);
    setAutoStatus(`${bits.join(' · ')}. 가려진 곳만 고쳐 주세요.`, (unmatched || failed) ? 'warn' : 'ok');
    showToast(`사진 ${sum.okPhotos}장에서 ${sum.added}품목을 찾았어요${merged ? ` (겹침 통합 ${merged}건)` : ''}`, 3000);
  } catch (err) {
    setAutoStatus((err && err.message) ? err.message : '자동 인식에 실패했어요. 잠시 후 다시 시도해 주세요.', 'error');
  } finally {
    sState.autoBusy = false;
    sState.autoIndex = 0;
    sState.autoTotal = 0;
    updateAutoButton();
  }
}

function fmtClock(v) {
  const d = toDate(v);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function renderShelfPhotos() {
  const photos = sState.photos || [];
  const strip = $('#shelfPhotoStrip');
  if (!photos.length) {
    $('#shelfPhotoImg').removeAttribute('src');
    if (strip) { strip.hidden = true; strip.textContent = ''; }
    return;
  }
  const single = photos.length === 1;
  $('#shelfPhotoImg').src = photos[0].thumb || '';
  if (single) {
    $('#shelfPhotoTime').textContent =
      `촬영 시각 ${fmtTime(photos[0].takenAt)} · ${photos[0].takenSource === 'exif' ? '사진 정보(EXIF)' : '지금 시각'}`;
    if (strip) { strip.hidden = true; strip.textContent = ''; }
    return;
  }
  if (strip) {
    strip.hidden = false;
    strip.textContent = '';
    photos.forEach((ph, i) => {
      const cell = el('div', 'photo-thumb-cell' + (ph.done ? ' is-done' : ''));
      const im = el('img', 'photo-thumb');
      im.src = ph.thumb || '';
      im.alt = `약장 사진 ${i + 1}`;
      cell.append(im);
      cell.append(el('span', 'photo-thumb-time', `${i + 1} · ${fmtClock(ph.takenAt)}${ph.done ? ' ✓' : ''}`));
      strip.append(cell);
    });
  }
  const times = photos.map((p) => fmtClock(p.takenAt)).join(' · ');
  const allExif = photos.every((p) => p.takenSource === 'exif');
  const anyExif = photos.some((p) => p.takenSource === 'exif');
  $('#shelfPhotoTime').textContent =
    `사진 ${photos.length}장 · 촬영 시각 ${times}${allExif ? ' · 사진 정보(EXIF)' : anyExif ? ' · 일부 지금 시각' : ' · 지금 시각'}`;
}

async function handleShelfFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  const photos = [];
  const stamp = Date.now();
  let failedLoad = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    let loaded;
    try {
      loaded = await loadImageFromFile(file);
    } catch (_) {
      failedLoad++;
      continue;
    }
    // 사진마다 자기 EXIF 촬영 시각을 따로 보관 (여러 장이면 사진별로 기록)
    const info = await getPhotoTime(file);
    let thumb = null;
    let photoData = null;
    try { thumb = makeThumb(loaded.img); } catch (_) { thumb = null; }
    try { photoData = makeRecogDataUrl(loaded.img); } catch (_) { photoData = null; }
    URL.revokeObjectURL(loaded.url);
    photos.push({
      id: `ph_${stamp}_${i}`,
      idx: i,
      thumb,
      photoData,
      takenAt: info.takenAt,
      takenSource: info.source,
      done: false,
    });
  }
  if (!photos.length) {
    showToast('사진을 열지 못했어요. 다른 사진으로 다시 해 주세요.');
    return;
  }
  if (failedLoad > 0) showToast(`사진 ${failedLoad}장은 열지 못했어요`);
  sState.photos = photos;
  // 첫 사진은 기존 단일 사진 상태에도 그대로 반영
  sState.thumb = photos[0].thumb;
  sState.photoData = photos[0].photoData;
  sState.takenAt = photos[0].takenAt;
  sState.takenSource = photos[0].takenSource;
  setAutoStatus(null);
  renderShelfPhotos();
  $('#shelfPhotoBox').hidden = false;
  $('#shelfPhotoActions').hidden = true;
  updateAutoButton();
}

function clearShelfPhoto() {
  sState.thumb = null;
  sState.photoData = null;
  sState.takenAt = null;
  sState.takenSource = 'now';
  sState.photos = [];
  setAutoStatus(null);
  const strip = $('#shelfPhotoStrip');
  if (strip) { strip.hidden = true; strip.textContent = ''; }
  $('#shelfPhotoImg').removeAttribute('src');
  $('#shelfPhotoBox').hidden = true;
  $('#shelfPhotoActions').hidden = false;
  updateAutoButton();
}

function renderAreaChips() {
  const box = $('#shelfAreaChips');
  box.textContent = '';
  for (const a of getRecentAreas()) {
    const b = el('button', 'area-chip', a);
    b.type = 'button';
    b.dataset.area = a;
    box.append(b);
  }
}

function resetShelfFlow() {
  sState.items = [];
  sState.nextId = 1;
  sState.replaceId = null;
  sState.replaceScrollY = null;
  const sheet = $('#replaceSheet');
  if (sheet) sheet.hidden = true;
  sState.autoBusy = false;
  sState.autoIndex = 0;
  sState.autoTotal = 0;
  clearShelfPhoto();
  $('#shelfArea').value = '';
  $('#shelfNote').value = '';
  const extra = $('#shelfExtra');
  if (extra) extra.open = false;
  $('#shelfDrugSearch').value = '';
  $('#shelfDrugList').hidden = true;
  renderShelfItems();
}

async function saveShelfRecords() {
  if (sState.items.length === 0) { showToast('품목을 먼저 추가해 주세요.'); return; }
  const now = new Date();
  const savedAt = now.toISOString();
  const fallbackTakenAt = sState.takenAt ? toDate(sState.takenAt).toISOString() : savedAt;
  const area = ($('#shelfArea').value || '').trim();
  const userMemo = ($('#shelfNote').value || '').trim();
  const staff = (($('#shelfStaffInput') && $('#shelfStaffInput').value) || getStaff() || '').trim().slice(0, 20);
  if (staff) setStaff(staff);
  // 사진별로 그룹·썸네일·EXIF 촬영 시각을 따로 기록 (여러 장 배치)
  const groupIdByPhoto = new Map();
  const thumbUsed = new Set();
  let groupSeq = 0;
  let saved = 0;
  let pending = 0;
  for (let i = 0; i < sState.items.length; i++) {
    const it = sState.items[i];
    const c = itemComputed(it);
    const mergedNote = it.overlapMerged ? mergedNoteText(it.overlapMerged) : '';
    const note = [it.note, mergedNote, userMemo].filter(Boolean).join(' · ').slice(0, 300);
    const photoKey = it.photoId || 'manual';
    let groupId = groupIdByPhoto.get(photoKey);
    if (!groupId) {
      groupId = `g_${now.getTime()}_${groupSeq++}_${Math.random().toString(36).slice(2, 6)}`;
      groupIdByPhoto.set(photoKey, groupId);
    }
    const takenAt = it.takenAt ? toDate(it.takenAt).toISOString() : fallbackTakenAt;
    const takenSource = it.takenAt ? (it.takenSource || 'now') : sState.takenSource;
    let thumb = null;
    if (!thumbUsed.has(photoKey)) {
      thumb = it.photoId ? (it.thumb || null) : (sState.thumb || null);
      thumbUsed.add(photoKey);
    }
    const rec = {
      id: `r_${now.getTime() + i}_${Math.random().toString(36).slice(2, 7)}`,
      kind: 'shelf',
      groupId,
      drugCode: it.drug.code || '',
      drugName: it.drug.name,
      // v2.6: 숫자만 적은 규격은 약품 기본 단위를 붙여 저장 (500 → 500정)
      spec: normalizeSpecInput(it.specText, c.unit),
      width: it.w, depth: it.d, height: it.h,
      empty: c.empty,
      fullBottles: c.bottles,
      openQty: it.openQty || 0,
      unit: c.unit,
      packSize: c.pack,
      totalQty: c.totalQty,
      zeroState: it.zeroState,
      staff,
      takenAt, takenSource,
      savedAt,
      area,
      note,
      thumb,
    };
    try {
      const res = await putRecord(rec);
      saved++;
      if (res && res.pending) pending++;
    } catch (e) {
      console.error(e);
    }
  }
  if (saved === 0) { showToast('저장에 실패했어요. 다시 시도해 주세요.'); return; }
  if (area) {
    pushRecentArea(area);
    renderAreaChips();
  }
  await refreshRecords();
  showToast(pending
    ? `약장 재고 ${saved}품목을 이 기기에 저장했어요 · ${pending}건은 연결되면 자동으로 올라가요`
    : `약장 재고 ${saved}품목을 저장했어요`, 3000);
  resetShelfFlow();
}

// ============================================================
// 탭 3 · 재고장 기록
// ============================================================
async function refreshRecords() {
  const all = await getAllRecords();
  all.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
  state.records = all;
  const nAll = all.length;
  const nPill = all.filter((r) => r.kind === 'pill').length;
  const nShelf = all.filter((r) => r.kind === 'shelf').length;
  $('#recordCountBadge').textContent = String(nAll);
  $('#filterCountAll').textContent = String(nAll);
  $('#filterCountPill').textContent = String(nPill);
  $('#filterCountShelf').textContent = String(nShelf);
  renderRecords();
}

function filteredRecords() {
  const f = state.filter;
  if (f === 'pill') return state.records.filter((r) => r.kind === 'pill');
  if (f === 'shelf') return state.records.filter((r) => r.kind === 'shelf');
  return state.records;
}

function statBox(label, value, unit, primary) {
  const s = el('span', 'stat' + (primary ? ' primary' : ''));
  s.append(document.createTextNode(label + ' '));
  s.append(el('b', '', String(value)));
  if (unit) s.append(el('small', '', unit));
  return s;
}

function buildRecordCard(r) {
  const card = el('article', 'rec-card');
  card.dataset.id = r.id;

  const top = el('div', 'rec-top');
  top.append(el('span', 'rec-kind ' + (r.kind === 'pill' ? 'kind-pill' : 'kind-shelf'),
    r.kind === 'pill' ? '알약 카운터' : '약장 재고'));
  const time = el('time', 'rec-time', `촬영 ${fmtTime(r.takenAt)}`);
  time.dateTime = r.takenAt || '';
  top.append(time);
  // v2.8.1: 개별 기록 카드에도 '수정' 버튼 (삭제 옆)
  const edit = el('button', 'rec-edit', '수정');
  edit.type = 'button';
  edit.dataset.action = 'rec-edit';
  edit.dataset.id = r.id;
  edit.setAttribute('aria-label', `${r.drugName || '기록'} 수정`);
  top.append(edit);
  const del = el('button', 'rec-del', '삭제');
  del.type = 'button';
  del.dataset.action = 'rec-del';
  del.dataset.id = r.id;
  top.append(del);
  card.append(top);

  card.append(el('div', 'rec-name', r.drugName || '(약품명 없음)'));
  card.append(el('div', 'rec-spec', `규격 ${r.spec || '—'} · 보험코드 ${r.drugCode || '—'}`));

  const stats = el('div', 'rec-stats');
  if (r.kind === 'pill') {
    const pillUnit = recordUnitOf(r);
    stats.append(statBox('총', r.qty, pillUnit, true));
    stats.append(statBox('자동 감지', r.detectedQty, pillUnit, false));
    const adj = (r.qty || 0) - (r.detectedQty || 0);
    const adjStat = el('span', 'stat');
    adjStat.append(document.createTextNode('손보정 '));
    adjStat.append(el('b', '', adj > 0 ? `+${adj}` : String(adj)));
    stats.append(adjStat);
    stats.append(el('span', 'rec-badge ' + (r.opened ? 'opened' : 'sealed'),
      r.opened ? '개봉 · 낱알' : '미개봉 · 통째'));
  } else {
    const unit = r.unit || '정';
    if (r.totalQty !== null && r.totalQty !== undefined) {
      stats.append(statBox('총수량', Number(r.totalQty).toLocaleString('ko-KR'), unit, true));
    }
    stats.append(statBox('완통', r.fullBottles, '통', !(r.totalQty !== null && r.totalQty !== undefined)));
    stats.append(statBox('개봉', r.openQty || 0, unit, false));
    const dimStat = el('span', 'stat');
    dimStat.append(document.createTextNode(`${r.width} × ${r.depth} × ${r.height}`));
    stats.append(dimStat);
    if (r.empty > 0) stats.append(statBox('빈자리', r.empty, '개', false));
    // v2.8.2: 영점 배지 UI 제거 (기존 레코드의 zeroState 필드는 CSV 내보내기에는 그대로 유지)
  }
  card.append(stats);

  if (r.note) card.append(el('div', 'rec-note', r.note));

  const meta = el('div', 'rec-meta');
  if (r.staff) {
    const staffM = el('span');
    staffM.append(document.createTextNode('담당자 '));
    staffM.append(el('b', '', r.staff));
    meta.append(staffM);
  }
  if (r.area) {
    const areaM = el('span');
    areaM.append(document.createTextNode('구역 '));
    areaM.append(el('b', '', r.area));
    meta.append(areaM);
  }
  const savedM = el('span');
  savedM.append(document.createTextNode('저장 '));
  savedM.append(el('b', '', fmtTime(r.savedAt)));
  meta.append(savedM);
  card.append(meta);

  if (r.thumb) {
    const bottom = el('div', 'rec-bottom');
    const img = el('img', 'rec-thumb');
    img.src = r.thumb;
    img.alt = '약장 사진 미리보기';
    img.loading = 'lazy';
    bottom.append(img);
    card.append(bottom);
  }
  return card;
}

// v2.5: 재고장 기록 기본 화면 = 품목별 합계
//  · 약장 재고·알약 카운터를 보험코드 + 규격(30C/30캡슐처럼 같은 규격은 통일)으로 묶어 한 카드로 합산합니다
//    (보험코드가 없으면 약품명(공백 제거 · 소문자) + 규격).
//  · v2.8.1: kind 분리를 없애 알약 카운터 + 약장 재고를 자동 합산하고,
//    캡슐/정/포 등 실제 단위를 규격·약품명에서 추출해 표기를 통일합니다.
//  · 원본 개별 기록(촬영 시각 · 수정 · 삭제)은 '개별 기록' 전환에서 그대로 보고, CSV 내보내기도 원본 그대로입니다.
function unitFromSpec(spec) {
  const s = String(spec || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('캡슐') || /캡(?=$|[\s\/·(])/.test(s) || /\d\s*c(?=$|[\s\/·(])/.test(s)) return '캡슐';
  if (s.includes('포') || /\d\s*p(?=$|[\s\/·(])/.test(s)) return '포';
  if (s.includes('ml') || s.includes('시럽')) return 'mL';
  if (s.includes('정') || /\d\s*t(?=$|[\s\/·(])/.test(s)) return '정';
  return '';
}
function unitFromName(name) {
  const s = String(name || '');
  if (s.includes('캡슐')) return '캡슐';
  if (/포$/.test(s.replace(/\s+/g, ''))) return '포';
  if (s.includes('시럽')) return 'mL';
  return '';
}
// 기록 1건의 표시 단위 — 약장 기록은 저장된 unit, 알약 카운터 기록은 규격·약품명에서 추출
function recordUnitOf(r) {
  if (r.kind === 'pill') {
    return unitFromSpec(r.spec) || unitFromName(r.drugName) || '정';
  }
  const u = String(r.unit || '').trim();
  if (u) return u;
  return unitFromSpec(r.spec) || unitFromName(r.drugName) || '정';
}

function summaryKeyOf(r) {
  const code = String(r.drugCode || '').trim();
  const spec = normSpecKey(r.spec, recordUnitOf(r));
  const base = code
    ? `code:${code}`
    : `name:${String(r.drugName || '').toLowerCase().replace(/\s+/g, '')}`;
  // v2.8.1: kind(pill/shelf) 분리 없이 보험코드 + 규격만으로 합칩니다
  return `${base}|${spec}`;
}

function buildSummaryGroups(records) {
  const map = new Map();
  for (const r of records) {
    const key = summaryKeyOf(r);
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        drugName: r.drugName || '(약품명 없음)',
        drugCode: r.drugCode || '',
        spec: '',
        specNumeric: true,
        unit: '',
        shelfUnit: '',
        pillUnit: '',
        bottles: 0, openQty: 0, totalQty: 0, hasTotalQty: false, pillQty: 0,
        shelfCount: 0, pillCount: 0,
        records: [],
      };
      map.set(key, g);
    }
    g.records.push(r);
    if (r.kind === 'pill') {
      g.pillCount += 1;
      g.pillQty += Number(r.qty) || 0;
      if (!g.pillUnit) g.pillUnit = recordUnitOf(r);
    } else {
      g.shelfCount += 1;
      g.bottles += Number(r.fullBottles) || 0;
      g.openQty += Number(r.openQty) || 0;
      const u = String(r.unit || '').trim() || recordUnitOf(r);
      if (!g.shelfUnit) g.shelfUnit = u;
      if (r.totalQty !== null && r.totalQty !== undefined && Number.isFinite(Number(r.totalQty))) {
        g.totalQty += Number(r.totalQty);
        g.hasTotalQty = true;
      }
    }
    // 표시 규격은 숫자만 있는 것보다 단위가 붙은 규격을 우선합니다
    const rawSpec = String(r.spec || '').trim();
    const rawNumeric = /^\d[\d,]*$/.test(rawSpec);
    if (!g.spec || (g.specNumeric && rawSpec && !rawNumeric)) {
      const u = g.shelfUnit || g.pillUnit || recordUnitOf(r);
      g.spec = normalizeSpecInput(rawSpec, u);
      g.specNumeric = rawNumeric;
    }
  }
  for (const g of map.values()) {
    // 같은 그룹 안에 약장 기록 단위가 있으면 그 단위를 우선 사용
    g.unit = g.shelfUnit || g.pillUnit || '정';
    if (g.spec && g.specNumeric) g.spec = normalizeSpecInput(g.spec, g.unit);
  }
  return Array.from(map.values()).sort((a, b) =>
    a.drugName.localeCompare(b.drugName, 'ko') || String(a.spec).localeCompare(String(b.spec), 'ko'));
}

function buildSummaryCard(g) {
  const card = el('article', 'sum-card');
  card.dataset.key = g.key;
  const head = el('div', 'sum-head');
  const title = el('div', 'sum-title');
  title.append(el('div', 'rec-name', g.drugName));
  const mixed = g.pillCount > 0 && g.shelfCount > 0;
  const pillOnly = g.pillCount > 0 && g.shelfCount === 0;
  const subParts = [];
  if (pillOnly) subParts.push('알약 카운터');
  subParts.push(drugCodeText(g.drugCode));
  if (g.spec) subParts.push(g.spec);
  if (mixed) subParts.push('알약 카운터 포함');
  title.append(el('div', 'rec-spec', subParts.join(' · ')));
  head.append(title);

  // v2.8.1: 품목별 합계 카드에서도 원본 기록을 바로 고칠 수 있는 '수정' 버튼
  const editBtn = el('button', 'rec-edit', '수정');
  editBtn.type = 'button';
  editBtn.dataset.action = 'summary-edit';
  editBtn.dataset.key = g.key;
  editBtn.setAttribute('aria-label', `${g.drugName} 기록 수정`);
  head.append(editBtn);
  card.append(head);

  const totals = el('div', 'sum-totals');
  const unit = g.unit || '정';
  if (pillOnly) {
    totals.append(el('b', '', `총 ${g.pillQty.toLocaleString('ko-KR')}${unit}`));
  } else if (mixed) {
    const openAll = g.openQty + g.pillQty;
    const grand = g.hasTotalQty ? g.totalQty + g.pillQty : null;
    if (g.bottles === 0) {
      totals.append(el('b', '', `총 ${openAll.toLocaleString('ko-KR')}${unit}`));
    } else {
      const parts = [`총 ${g.bottles.toLocaleString('ko-KR')}통`];
      if (openAll > 0) parts.push(`개봉 ${openAll.toLocaleString('ko-KR')}${unit}`);
      let main = parts.join(' + ');
      if (grand !== null) main += ` · ${grand.toLocaleString('ko-KR')}${unit}`;
      totals.append(el('b', '', main));
    }
  } else {
    const bits = [`총 ${g.bottles.toLocaleString('ko-KR')}통`];
    if (g.hasTotalQty) bits.push(`${g.totalQty.toLocaleString('ko-KR')}${unit}`);
    else if (g.openQty > 0) bits.push(`개봉 ${g.openQty.toLocaleString('ko-KR')}${unit}`);
    totals.append(el('b', '', bits.join(' · ')));
    if (g.hasTotalQty && g.openQty > 0) {
      totals.append(el('span', 'sum-sub', `개봉 잔여 ${g.openQty.toLocaleString('ko-KR')}${unit} 포함`));
    }
  }
  card.append(totals);
  return card;
}

// ============================================================
// v2.8.1 · 재고장 기록 수정 바텀시트
//  · 개별 기록 카드 '수정' / 품목별 합계 카드 '수정'
//  · 합계 카드에 원본 기록이 2건 이상이면 어떤 기록을 고칠지 먼저 고름
//  · 저장: 기존 id 그대로 putRecord() → IndexedDB + 공용 재고장 동기화,
//          savedAt 갱신 · takenAt(촬영 시각) 원본 보존
// ============================================================
const eState = {
  recordId: null,
  original: null,
  draft: null,
  drug: null,
  drugDefaultSpec: '',
  drugChanged: false,
  searchResults: [],
  scrollY: 0,
  mode: null, // 'pick' | 'form'
  opened: true,
};

function recordKindLabel(r) {
  return r.kind === 'pill' ? '알약 카운터' : '약장 재고';
}

function recordSummaryLine(r) {
  const unit = recordUnitOf(r);
  if (r.kind === 'pill') {
    return `${recordKindLabel(r)} · ${(Number(r.qty) || 0).toLocaleString('ko-KR')}${unit}`;
  }
  const bits = [`${Number(r.fullBottles) || 0}통`];
  if (r.totalQty !== null && r.totalQty !== undefined) bits.push(`${Number(r.totalQty).toLocaleString('ko-KR')}${unit}`);
  else if ((r.openQty || 0) > 0) bits.push(`개봉 ${Number(r.openQty).toLocaleString('ko-KR')}${unit}`);
  return `${recordKindLabel(r)} · ${bits.join(' · ')}`;
}

function findRecordById(id) {
  return state.records.find((r) => r.id === id) || null;
}

function openEditPickSheet(group) {
  const sheet = $('#editSheet');
  if (!sheet) return;
  eState.mode = 'pick';
  eState.recordId = null;
  eState.original = null;
  eState.draft = null;
  eState.drug = null;
  eState.searchResults = [];
  eState.scrollY = window.scrollY || window.pageYOffset || 0;
  $('#editSheetTitle').textContent = '기록 수정';
  $('#editPickSub').textContent = `「${group.drugName}${group.spec ? ' · ' + group.spec : ''}」 기록이 ${group.records.length}건 있어요. 고칠 기록을 눌러 주세요.`;
  const list = $('#editPickList');
  list.textContent = '';
  const recs = group.records.slice().sort((a, b) => String(b.takenAt || '').localeCompare(String(a.takenAt || '')));
  recs.forEach((r) => {
    const li = document.createElement('li');
    const b = el('button', 'suggest-item edit-pick-item');
    b.type = 'button';
    b.dataset.action = 'edit-pick';
    b.dataset.id = r.id;
    b.append(el('div', 'suggest-name', recordSummaryLine(r)));
    b.append(el('div', 'suggest-sub', `촬영 ${fmtTime(r.takenAt)} · 저장 ${fmtTime(r.savedAt)}${r.spec ? ' · ' + r.spec : ''}`));
    li.append(b);
    list.append(li);
  });
  list.hidden = false;
  $('#editPickView').hidden = false;
  $('#editFormView').hidden = true;
  sheet.hidden = false;
  requestAnimationFrame(() => { try { list.scrollTop = 0; } catch (_) {} });
}

function renderEditDrugInfo() {
  const d = eState.drug || {};
  $('#editDrugName').textContent = d.name || '(약품명 없음)';
  $('#editDrugSub').textContent = `${drugCodeText(d.code)} · 규격 ${d.specText || '—'}`;
}

function setEditOpened(on) {
  eState.opened = !!on;
  const a = $('#editOpenedBtn');
  const b = $('#editSealedBtn');
  if (a) { a.classList.toggle('is-on', !!on); a.setAttribute('aria-pressed', on ? 'true' : 'false'); }
  if (b) { b.classList.toggle('is-on', !on); b.setAttribute('aria-pressed', on ? 'false' : 'true'); }
}

function openEditSheet(recordId) {
  const sheet = $('#editSheet');
  if (!sheet) return;
  const r = findRecordById(recordId);
  if (!r) { showToast('기록을 찾지 못했어요.'); return; }
  eState.mode = 'form';
  eState.recordId = r.id;
  eState.original = r;
  eState.draft = { ...r };
  eState.drug = {
    code: r.drugCode || '',
    name: r.drugName || '',
    specText: r.spec || '',
    unit: recordUnitOf(r),
  };
  eState.drugDefaultSpec = r.spec || '';
  eState.drugChanged = false;
  eState.searchResults = [];
  eState.scrollY = window.scrollY || window.pageYOffset || 0;

  const isPill = r.kind === 'pill';
  $('#editSheetTitle').textContent = `${recordKindLabel(r)} 수정`;
  $('#editFormSub').textContent = `촬영 ${fmtTime(r.takenAt)} · 저장 ${fmtTime(r.savedAt)}`;
  $('#editDrugSearchWrap').hidden = true;
  $('#editDrugSearch').value = '';
  $('#editDrugList').hidden = true;
  $('#editDrugList').textContent = '';

  $('#editQtyLabel').textContent = isPill ? '알약 수량' : '완통';
  $('#editQtyUnit').textContent = isPill ? eState.drug.unit : '통';
  const qtyInput = $('#editQtyInput');
  qtyInput.min = '0';
  qtyInput.max = '9999';
  qtyInput.value = String(isPill ? (Number(r.qty) || 0) : (Number(r.fullBottles) || 0));

  // ± 버튼: 약장 = +1/+5/+10/−1/초기화 · 알약 카운터 = +1/+5/+10/−1
  const stepBox = $('#editStepBtns');
  stepBox.textContent = '';
  const steps = [['+1', 1, ''], ['+5', 5, ''], ['+10', 10, ''], ['−1', -1, 'minus']];
  if (!isPill) steps.push(['초기화', null, 'reset']);
  for (const [label, delta, cls] of steps) {
    const b = el('button', 'qty-btn edit-step-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.dataset.action = 'edit-step';
    if (delta === null) b.dataset.reset = '1';
    else b.dataset.delta = String(delta);
    stepBox.append(b);
  }
  stepBox.classList.toggle('cols-4', isPill);

  $('#editOpenField').hidden = isPill;
  $('#editOpenedField').hidden = !isPill;
  if (isPill) {
    setEditOpened(r.opened !== false);
  } else {
    $('#editOpenInput').value = String(Number(r.openQty) || 0);
    $('#editOpenUnit').textContent = eState.drug.unit;
  }
  $('#editSpecInput').value = r.spec || '';
  renderEditDrugInfo();
  $('#editPickView').hidden = true;
  $('#editFormView').hidden = false;
  sheet.hidden = false;
}

function closeEditSheet(restoreScroll = true) {
  const sheet = $('#editSheet');
  const y = eState.scrollY;
  if (sheet) sheet.hidden = true;
  eState.mode = null;
  eState.recordId = null;
  eState.original = null;
  eState.draft = null;
  eState.drug = null;
  eState.searchResults = [];
  if (restoreScroll && typeof y === 'number' && Math.abs((window.scrollY || 0) - y) > 0) {
    window.scrollTo({ top: y, behavior: 'auto' });
  }
}

function onEditStep(btn) {
  const input = $('#editQtyInput');
  if (!input) return;
  let cur = parseInt(String(input.value || '0').replace(/[^\d]/g, ''), 10);
  if (!Number.isFinite(cur)) cur = 0;
  let next;
  if (btn.dataset.reset) next = 0;
  else next = cur + (Number(btn.dataset.delta) || 0);
  next = Math.max(0, Math.min(9999, next));
  input.value = String(next);
}

function renderEditDrugResults(q) {
  const list = $('#editDrugList');
  if (!list) return;
  const query = String(q || '').trim();
  list.textContent = '';
  if (!query) {
    eState.searchResults = [];
    list.append(el('li', 'sheet-hint', '약품명이나 보험코드를 입력하면 가나다순으로 보여 드려요.'));
    list.hidden = false;
    return;
  }
  if (!isLoadedDrugs()) {
    eState.searchResults = [];
    list.append(el('li', 'suggest-empty', '약품 목록을 불러오는 중…'));
    list.hidden = false;
    return;
  }
  eState.searchResults = searchDrugsByName(query, 60);
  if (!eState.searchResults.length) {
    list.append(el('li', 'suggest-empty', '검색 결과가 없어요. 다른 이름이나 보험코드로 찾아보세요.'));
    list.hidden = false;
    return;
  }
  eState.searchResults.forEach((d, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    const btn = el('button', 'suggest-item');
    btn.type = 'button';
    btn.dataset.idx = String(i);
    btn.dataset.action = 'edit-drug-pick';
    btn.append(el('div', 'suggest-name', d.name));
    btn.append(el('div', 'suggest-sub', `${drugCodeText(d.code)} · 규격 ${d.specText || '—'}`));
    li.append(btn);
    list.append(li);
  });
  list.hidden = false;
}

function applyEditDrugPick(d) {
  if (!d || !eState.draft) return;
  const specInput = $('#editSpecInput');
  const rawSpec = String(specInput.value || '').trim();
  const nextSpec = String(d.specText || d.spec || '').trim();
  const nextUnit = String(d.unit || '정');
  const prevDefault = String(eState.drugDefaultSpec || '').trim();
  // 규격이 비어 있거나 이전 약품 기본 규격 그대로(숫자만 포함)면 새 약품 기본 규격으로
  if (nextSpec && (!rawSpec || rawSpec === prevDefault || /^\d[\d,]*$/.test(rawSpec))) {
    specInput.value = nextSpec;
  } else if (rawSpec && SIMPLE_UNITS.includes(nextUnit)) {
    const m = rawSpec.match(/^(\d[\d,]*)\s*(정|캡슐|포)$/);
    if (m && m[2] !== nextUnit) specInput.value = `${m[1]}${nextUnit}`;
  }
  specInput.value = normalizeSpecInput(specInput.value, nextUnit);
  eState.drug = { code: d.code || '', name: d.name || '', specText: nextSpec, unit: nextUnit };
  eState.drugChanged = true;
  eState.drugDefaultSpec = nextSpec;
  if (eState.draft.kind === 'pill') {
    $('#editQtyUnit').textContent = nextUnit;
  } else {
    $('#editOpenUnit').textContent = nextUnit;
  }
  $('#editDrugSearchWrap').hidden = true;
  $('#editDrugSearch').value = '';
  $('#editDrugList').hidden = true;
  $('#editDrugList').textContent = '';
  eState.searchResults = [];
  renderEditDrugInfo();
  showToast(`${d.name}(으)로 바꿨어요`, 1800);
}

async function saveEditSheet() {
  const r = eState.original;
  if (!r) return;
  const isPill = r.kind === 'pill';
  const qtyDigits = String($('#editQtyInput').value || '').replace(/[^\d]/g, '');
  const qtyNum = qtyDigits ? parseInt(qtyDigits, 10) : 0;
  if (isPill && (!Number.isFinite(qtyNum) || qtyNum < 1)) {
    showToast('알약 수량을 1 이상 넣어 주세요.');
    $('#editQtyInput').focus();
    return;
  }
  if (!isPill && (!Number.isFinite(qtyNum) || qtyNum < 0)) {
    showToast('완통 수를 0 이상 넣어 주세요.');
    $('#editQtyInput').focus();
    return;
  }
  const unit = (eState.drug && eState.drug.unit) || recordUnitOf(r) || '정';
  const spec = normalizeSpecInput($('#editSpecInput').value, unit);
  const nowIso = new Date().toISOString();
  const updated = {
    ...r,
    drugCode: (eState.drug && eState.drug.code) || '',
    drugName: (eState.drug && eState.drug.name) || r.drugName || '',
    spec,
    unit,
    savedAt: nowIso,
  };
  if (isPill) {
    updated.qty = qtyNum;
    updated.opened = eState.opened !== false;
  } else {
    const bottles = Math.max(0, Math.min(999, qtyNum));
    const openDigits = String($('#editOpenInput').value || '').replace(/[^\d]/g, '');
    const openQty = openDigits ? parseInt(openDigits, 10) : 0;
    const pack = parsePack(spec);
    updated.fullBottles = bottles;
    updated.width = bottles;
    updated.depth = 1;
    updated.height = 1;
    updated.empty = 0;
    updated.openQty = Number.isFinite(openQty) ? openQty : 0;
    updated.packSize = pack;
    updated.totalQty = pack ? bottles * pack + (updated.openQty || 0) : null;
  }
  const saveBtn = $('#editSaveBtn');
  saveBtn.disabled = true;
  try {
    await putRecord(updated);
  } catch (e) {
    console.error(e);
    saveBtn.disabled = false;
    showToast('수정을 저장하지 못했어요. 다시 시도해 주세요.');
    return;
  }
  saveBtn.disabled = false;
  const y = eState.scrollY;
  closeEditSheet(false);
  await refreshRecords();
  if (typeof y === 'number') window.scrollTo({ top: y, behavior: 'auto' });
  showToast('수정됐어요');
}

async function deleteEditRecord() {
  const r = eState.original;
  if (!r) return;
  if (!confirm('이 기록을 지울까요? 되돌릴 수 없어요.')) return;
  await deleteRecord(r.id);
  closeEditSheet(false);
  await refreshRecords();
  showToast('기록을 지웠어요');
}

function renderRecords() {
  const list = $('#recordList');
  list.textContent = '';
  const recs = filteredRecords();
  const summary = state.recordView !== 'detail';
  if (summary) {
    for (const g of buildSummaryGroups(recs)) list.append(buildSummaryCard(g));
  } else {
    for (const r of recs) list.append(buildRecordCard(r));
  }
  const empty = recs.length === 0;
  $('#recordEmpty').hidden = !empty;
  if (empty) {
    $('#recordEmpty').querySelector('p').textContent = state.records.length === 0
      ? '아직 저장된 기록이 없어요.'
      : '이 조건에 맞는 기록이 없어요.';
  }
  $$('.filter-chip').forEach((b) => {
    const on = b.dataset.filter === state.filter;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('#recordViewToggle .rv-btn').forEach((b) => {
    const on = (b.dataset.recordView === 'detail') === !summary;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function buildCsv(records) {
  const headers = [
    '구분', '저장시각', '촬영시각', '약품명', '보험코드', '규격', '완통', '개봉', '총수량',
    '가로', '세로', '높이', '빈자리', '영점상태', '담당자', '구역', '알약수량', '자동감지수', '개봉여부', '비고',
  ];
  const lines = [headers.map(csvCell).join(',')];
  for (const r of records) {
    const isPill = r.kind === 'pill';
    const zero = r.zeroState === 'ok' ? '영점 OK' : r.zeroState === 'hold' ? '영점 보류' : '';
    const adj = (r.qty || 0) - (r.detectedQty || 0);
    const packNote = (!isPill && r.packSize) ? `1통 ${r.packSize}${r.unit || ''}` : '';
    const memo = [packNote, r.note || ''].filter(Boolean).join(' · ');
    const row = isPill
      ? [
        '알약 카운터', fmtDateTimeLocal(r.savedAt), fmtDateTimeLocal(r.takenAt),
        r.drugName, r.drugCode, r.spec, '', '', r.qty,
        '', '', '', '', '', r.staff || '', r.area || '',
        r.qty, r.detectedQty,
        r.opened ? '개봉(낱알)' : '미개봉(통째)',
        r.note || `손보정 ${adj > 0 ? '+' + adj : adj}`,
      ]
      : [
        '약장 재고', fmtDateTimeLocal(r.savedAt), fmtDateTimeLocal(r.takenAt),
        r.drugName, r.drugCode, r.spec, r.fullBottles, r.openQty || 0,
        r.totalQty === null || r.totalQty === undefined ? '' : r.totalQty,
        r.width, r.depth, r.height, r.empty || 0, zero, r.staff || '', r.area || '',
        '', '', '', memo,
      ];
    lines.push(row.map(csvCell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function downloadBlob(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function exportCsv() {
  if (!state.records.length) { showToast('내보낼 기록이 없어요.'); return; }
  const csv = buildCsv(state.records);
  downloadBlob(`모두의_재고장_기록_${fmtStampFile()}.csv`, csv, 'text/csv;charset=utf-8');
  showToast(`${state.records.length}건을 CSV로 내보냈어요`);
}

function exportJson() {
  if (!state.records.length) { showToast('내보낼 기록이 없어요.'); return; }
  const records = state.records.map((r) => {
    const { thumb, ...rest } = r;
    return { ...rest, hasThumb: !!thumb };
  });
  const payload = {
    app: '모두의 재고장',
    version: 2,
    exportedAt: new Date().toISOString(),
    count: records.length,
    records,
  };
  downloadBlob(`모두의_재고장_기록_${fmtStampFile()}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  showToast(`${records.length}건을 JSON으로 내보냈어요`);
}

// ============================================================
// 공용 연결 상태 카드
// ============================================================
function renderSyncCard(st) {
  const s = st || getSyncStatus();
  if (!s) return;
  state.sync = s;
  const dot = $('#syncDot');
  const text = $('#syncStatusText');
  const hint = $('#syncHint');
  const pending = $('#syncPending');
  const itemErrEl = $('#syncItemErrors');
  const codeRow = $('#syncCodeRow');
  const msg = $('#syncCodeMsg');
  const refreshBtn = $('#syncRefreshBtn');
  const changeBtn = $('#syncChangeBtn');
  const foot = $('#recordsFootnote');

  const errCode = s.error ? s.error.code : null;
  dot.className = 'sync-dot';
  refreshBtn.hidden = true;
  changeBtn.hidden = true;
  if (itemErrEl) { itemErrEl.hidden = true; itemErrEl.textContent = ''; }

  if (s.mode === 'unconfigured') {
    dot.classList.add('off');
    text.textContent = '이 기기에만 저장 중';
    hint.textContent = '지금은 이 폰에만 저장돼요. 공용 설정(js/config.js)이 끝나면 약국 코드 하나로 직원 폰이 모두 같은 재고장을 씁니다.';
    codeRow.hidden = true;
    msg.hidden = true;
  } else if (s.mode === 'need-code') {
    dot.classList.add('warn');
    text.textContent = '공용 연결 준비됨 — 약국 코드를 넣어 주세요';
    hint.textContent = '약국 코드는 대표님이 Supabase에서 정한 코드예요. 한 번 넣으면 이 폰에만 기억해요.';
    codeRow.hidden = false;
    msg.hidden = true;
  } else if (s.mode === 'connecting') {
    dot.classList.add('warn');
    text.textContent = '공용 재고장에 연결하는 중…';
    hint.textContent = errCode === 'offline' ? '오프라인 상태예요. 인터넷이 연결되면 자동으로 이어서 맞춰요.' : '잠시만 기다려 주세요.';
    codeRow.hidden = true;
    msg.hidden = true;
  } else if (s.mode === 'blocked') {
    dot.classList.add('err');
    text.textContent = errCode === 'bad-code' ? '약국 코드가 맞지 않아요' : '공용 재고장 테이블이 아직 없어요';
    hint.textContent = s.error ? s.error.message : '';
    codeRow.hidden = errCode !== 'bad-code';
    if (errCode === 'bad-code') msg.hidden = true;
  } else if (s.mode === 'remote') {
    if (errCode === 'offline') {
      dot.classList.add('warn');
      text.textContent = '오프라인 — 이 기기에 저장 중';
      hint.textContent = '인터넷이 연결되면 자동으로 공용 재고장과 맞춰요.';
    } else if (errCode === 'item-error') {
      // 연결(🟢)은 그대로 — 개별 항목이 서버에 거부된 원인만 따로 보여 줍니다 (예전처럼 🔴 로 뒤집어 깜빡이지 않음)
      dot.classList.add('ok');
      text.textContent = '공용 재고장 연결됨';
      hint.textContent = `다른 직원이 저장하면 자동으로 보여요 · 마지막 확인 ${s.lastSyncAt ? fmtTime(s.lastSyncAt) : '—'}`;
    } else if (errCode) {
      dot.classList.add('err');
      text.textContent = '공용 연결에 문제가 있어요';
      hint.textContent = s.error.message;
    } else {
      dot.classList.add('ok');
      text.textContent = '공용 재고장 연결됨';
      hint.textContent = `다른 직원이 저장하면 자동으로 보여요 · 마지막 확인 ${s.lastSyncAt ? fmtTime(s.lastSyncAt) : '—'}`;
    }
    codeRow.hidden = true;
    refreshBtn.hidden = false;
    changeBtn.hidden = false;
    msg.hidden = true;
    // 못 올린 항목별 실제 원인 (약품명 · HTTP 코드 · 원인)
    const itemErrs = Array.isArray(s.itemErrors) ? s.itemErrors : [];
    if (itemErrEl && errCode === 'item-error' && itemErrs.length) {
      const lines = itemErrs.slice(0, 3).map((e) => `• '${e.drugName}' — ${e.detail}`);
      if (itemErrs.length > 3) lines.push(`• 외 ${itemErrs.length - 3}건`);
      itemErrEl.textContent = `못 올린 원인\n${lines.join('\n')}`;
      itemErrEl.hidden = false;
    }
  }

  const pend = (s.pendingRecords || 0) + (s.tombstones || 0);
  if (pend > 0) {
    pending.hidden = false;
    pending.textContent = s.mode === 'remote'
      ? `아직 못 올린 항목 ${pend}건 — 잠시 후 자동으로 다시 시도해요`
      : `아직 못 올린 항목 ${pend}건 — 연결되면 자동으로 올라가요`;
  } else {
    pending.hidden = true;
  }

  if (foot) {
    foot.textContent = s.mode === 'remote'
      ? '공용 재고장 · 약국 직원 모두가 같은 기록을 봐요. 원본 사진은 저장하지 않고, 약장 사진은 작은 미리보기만 남겨요.'
      : '기록은 이 기기에만 저장해요. 원본 사진은 저장하지 않고, 약장 사진은 작은 미리보기만 남겨요.';
  }
}

async function onConnectClick() {
  const input = $('#syncCodeInput');
  const msg = $('#syncCodeMsg');
  const btn = $('#syncCodeBtn');
  const code = (input.value || '').trim();
  if (!code) {
    msg.textContent = '약국 코드를 입력해 주세요.';
    msg.className = 'field-error';
    msg.hidden = false;
    input.focus();
    return;
  }
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = '확인 중…';
  msg.hidden = true;
  let res;
  try {
    res = await connectWithCode(code);
  } catch (_) {
    res = { ok: false, message: '약국 코드를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.' };
  }
  btn.disabled = false;
  btn.textContent = prev || '연결';
  if (res.ok) {
    input.value = '';
    msg.hidden = true;
    showToast('공용 재고장에 연결됐어요');
  } else {
    msg.textContent = res.message;
    msg.className = 'field-error';
    msg.hidden = false;
  }
}

// ============================================================
// 이벤트 연결
// ============================================================
function pickFile(input, useCamera, allowMultiple = false) {
  if (useCamera) input.setAttribute('capture', 'environment');
  else input.removeAttribute('capture');
  input.multiple = !useCamera && !!allowMultiple;
  input.value = '';
  input.click();
}

function bindEvents() {
  // 탭
  $$('.view-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ---- 알약 카운터 ----
  $('#pillCameraBtn').addEventListener('click', () => pickFile($('#pillInput'), true));
  $('#pillGalleryBtn').addEventListener('click', () => pickFile($('#pillInput'), false));
  // v2.8.1: 결과 화면 [다시 찍기] — 폰 카메라 바로 열기(capture="environment")
  $('#pillRetakeBtn').addEventListener('click', () => pickFile($('#pillInput'), true));
  $('#pillChangeBtn').addEventListener('click', () => pickFile($('#pillInput'), false));
  $('#pillInput').addEventListener('change', (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (f) handlePillFile(f);
  });
  $('#pillCanvas').addEventListener('click', onPillCanvasClick);
  $('#pillUndoBtn').addEventListener('click', undoPillAction);
  $('#pillResetBtn').addEventListener('click', resetPillDots);
  // v2.9: 정밀 AI ↔ 빠른 기본 전환 (같은 사진을 고른 방식으로 다시 셈)
  $('#pillEngineAiBtn').addEventListener('click', () => onPillEngineClick('ai'));
  $('#pillEngineFastBtn').addEventListener('click', () => onPillEngineClick('canvas'));
  $('#pillOpenedBtn').addEventListener('click', () => setPillOpened(true));
  $('#pillSealedBtn').addEventListener('click', () => setPillOpened(false));
  $('#pillDrugClear').addEventListener('click', () => setPillDrug(null));
  $('#pillSaveBtn').addEventListener('click', savePillRecord);
  attachAutocomplete({
    input: $('#pillDrugSearch'),
    list: $('#pillDrugList'),
    onSelect: (d) => setPillDrug(d),
  });

  // ---- 약장 재고 ----
  $('#shelfCameraBtn').addEventListener('click', () => pickFile($('#shelfInput'), true));
  $('#shelfGalleryBtn').addEventListener('click', () => pickFile($('#shelfInput'), false, true));
  $('#shelfPhotoChangeBtn').addEventListener('click', () => pickFile($('#shelfInput'), false, true));
  $('#shelfPhotoRemoveBtn').addEventListener('click', clearShelfPhoto);
  $('#shelfInput').addEventListener('change', (ev) => {
    const files = ev.target.files;
    if (files && files.length) handleShelfFiles(files);
  });
  $('#shelfAutoBtn').addEventListener('click', runShelfAutoRecognize);
  $('#shelfAreaChips').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.area-chip');
    if (!chip) return;
    $('#shelfArea').value = chip.dataset.area || '';
    $('#shelfArea').focus();
  });
  const staffInput = $('#shelfStaffInput');
  if (staffInput) {
    staffInput.value = getStaff();
    staffInput.addEventListener('input', () => setStaff(staffInput.value));
  }
  attachAutocomplete({
    input: $('#shelfDrugSearch'),
    list: $('#shelfDrugList'),
    onSelect: (d) => addShelfItem(d),
  });
  // v2.6: 약품 바꾸기 바텀시트 — 바깥 배경 · 닫기 · Esc 취소, 즉시 검색(가나다순)
  const replaceSheet = $('#replaceSheet');
  if (replaceSheet) {
    replaceSheet.addEventListener('click', (ev) => {
      if (ev.target === replaceSheet) { closeReplaceSheet(); return; }
      const pick = ev.target.closest('.suggest-item[data-action="replace-pick"]');
      if (!pick) return;
      const d = replaceResults[Number(pick.dataset.idx)];
      if (d) pickReplaceDrug(d);
    });
  }
  $('#replaceSheetClose').addEventListener('click', () => closeReplaceSheet());
  $('#replaceDrugSearch').addEventListener('input', (ev) => renderReplaceResults(ev.target.value));
  $('#replaceDrugSearch').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (replaceResults.length) pickReplaceDrug(replaceResults[0]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeReplaceSheet();
    }
  });
  const voiceSheet = $('#voiceSheet');
  const barcodeSheet = $('#barcodeSheet');
  const editSheet = $('#editSheet');
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (replaceSheet && !replaceSheet.hidden) closeReplaceSheet();
    if (barcodeSheet && !barcodeSheet.hidden) closeBarcodeSheet();
    if (voiceSheet && !voiceSheet.hidden) closeVoiceSheet();
    if (editSheet && !editSheet.hidden) closeEditSheet();
  });
  $('#shelfItems').addEventListener('click', onShelfItemsClick);
  $('#shelfItems').addEventListener('input', onShelfItemsInput);
  $('#shelfItems').addEventListener('change', onShelfItemsChange);
  $('#shelfSaveBtn').addEventListener('click', saveShelfRecords);

  // ---- v2.7 바코드 스캔 · 말로 부르기 ----
  $('#shelfBarcodeBtn').addEventListener('click', openBarcodeSheet);
  $('#shelfVoiceBtn').addEventListener('click', openVoiceSheet);
  if (barcodeSheet) {
    barcodeSheet.addEventListener('click', (ev) => { if (ev.target === barcodeSheet) closeBarcodeSheet(); });
  }
  $('#barcodeSheetClose').addEventListener('click', closeBarcodeSheet);
  // v2.7.1: 비디오 탭 = 수동 재초점 · 줌 버튼 1x/1.5x/2x
  const barcodeVideoEl = $('#barcodeVideo');
  if (barcodeVideoEl) barcodeVideoEl.addEventListener('click', refocusBarcodeCamera);
  const barcodeZoomEl = $('#barcodeZoomGroup');
  if (barcodeZoomEl) {
    barcodeZoomEl.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('.barcode-zoom-chip') : null;
      if (btn) applyBarcodeZoom(Number(btn.dataset.zoom));
    });
  }
  $('#barcodeManualBtn').addEventListener('click', onBarcodeManualSubmit);
  $('#barcodeManualInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); onBarcodeManualSubmit(); }
  });
  // v2.8: 📸 선명한 사진으로 스캔 — Android 카메라 앱(고화질·매크로 자동초점)으로 1장 촬영
  const barcodePhotoBtn = $('#barcodePhotoBtn');
  const barcodePhotoInput = $('#barcodePhotoInput');
  if (barcodePhotoBtn && barcodePhotoInput) {
    barcodePhotoBtn.addEventListener('click', () => {
      if (bState.photoBusy) return;
      barcodePhotoInput.click();
    });
    barcodePhotoInput.addEventListener('change', onBarcodePhotoPicked);
  }
  if (voiceSheet) {
    voiceSheet.addEventListener('click', (ev) => { if (ev.target === voiceSheet) closeVoiceSheet(); });
  }
  $('#voiceSheetClose').addEventListener('click', closeVoiceSheet);
  $('#voiceMicBtn').addEventListener('click', startVoiceListening);
  $('#voiceText').addEventListener('input', onVoiceTextInput);
  $('#voiceAddBtn').addEventListener('click', addVoiceItems);

  // ---- 재고장 기록 ----
  $('#recordViewToggle').addEventListener('click', (ev) => {
    const b = ev.target.closest('.rv-btn');
    if (!b) return;
    state.recordView = b.dataset.recordView === 'detail' ? 'detail' : 'summary';
    renderRecords();
  });
  $('#recordFilters').addEventListener('click', (ev) => {
    const b = ev.target.closest('.filter-chip');
    if (!b) return;
    state.filter = b.dataset.filter;
    renderRecords();
  });
  $('#recordList').addEventListener('click', async (ev) => {
    // v2.8.1: 개별 기록 카드 '수정' → 그 기록 바로 수정
    const editBtn = ev.target.closest('[data-action="rec-edit"]');
    if (editBtn) {
      openEditSheet(editBtn.dataset.id);
      return;
    }
    // v2.8.1: 품목별 합계 카드 '수정' → 원본 1건이면 바로, 2건 이상이면 고르는 목록
    const sumEdit = ev.target.closest('[data-action="summary-edit"]');
    if (sumEdit) {
      const key = sumEdit.dataset.key;
      const g = buildSummaryGroups(state.records).find((x) => x.key === key);
      if (!g) { showToast('기록을 찾지 못했어요.'); return; }
      if (g.records.length === 1) openEditSheet(g.records[0].id);
      else openEditPickSheet(g);
      return;
    }
    const del = ev.target.closest('[data-action="rec-del"]');
    if (!del) return;
    const id = del.dataset.id;
    if (!confirm('이 기록을 지울까요? 되돌릴 수 없어요.')) return;
    await deleteRecord(id);
    await refreshRecords();
    showToast('기록을 지웠어요');
  });
  $('#exportCsvBtn').addEventListener('click', exportCsv);
  $('#exportJsonBtn').addEventListener('click', exportJson);

  // ---- v2.8.1 재고 기록 수정 바텀시트 ----
  if (editSheet) {
    editSheet.addEventListener('click', (ev) => {
      if (ev.target === editSheet) { closeEditSheet(); return; }
      const pick = ev.target.closest('[data-action="edit-pick"]');
      if (pick) { openEditSheet(pick.dataset.id); return; }
      const step = ev.target.closest('[data-action="edit-step"]');
      if (step) { onEditStep(step); return; }
      const drugPick = ev.target.closest('[data-action="edit-drug-pick"]');
      if (drugPick) {
        const d = eState.searchResults[Number(drugPick.dataset.idx)];
        if (d) applyEditDrugPick(d);
      }
    });
  }
  $('#editSheetClose').addEventListener('click', () => closeEditSheet());
  $('#editSaveBtn').addEventListener('click', saveEditSheet);
  $('#editDeleteBtn').addEventListener('click', deleteEditRecord);
  $('#editDrugChangeBtn').addEventListener('click', () => {
    const wrap = $('#editDrugSearchWrap');
    wrap.hidden = !wrap.hidden;
    if (!wrap.hidden) {
      renderEditDrugResults('');
      const search = $('#editDrugSearch');
      try { search.focus({ preventScroll: true }); } catch (_) { search.focus(); }
      if (!isLoadedDrugs()) {
        ensureDrugsLoaded().then(() => { if (!wrap.hidden) renderEditDrugResults(search.value); });
      }
    }
  });
  $('#editDrugSearch').addEventListener('input', (ev) => renderEditDrugResults(ev.target.value));
  $('#editDrugSearch').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (eState.searchResults.length) applyEditDrugPick(eState.searchResults[0]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      $('#editDrugSearchWrap').hidden = true;
    }
  });
  $('#editOpenedBtn').addEventListener('click', () => setEditOpened(true));
  $('#editSealedBtn').addEventListener('click', () => setEditOpened(false));
  $('#editQtyInput').addEventListener('input', (ev) => {
    const digits = String(ev.target.value || '').replace(/[^\d]/g, '').slice(0, 4);
    if (digits !== ev.target.value) ev.target.value = digits;
  });
  $('#editOpenInput').addEventListener('input', (ev) => {
    const digits = String(ev.target.value || '').replace(/[^\d]/g, '').slice(0, 6);
    if (digits !== ev.target.value) ev.target.value = digits;
  });

  // ---- 공용 연결 ----
  $('#syncCodeBtn').addEventListener('click', onConnectClick);
  $('#syncCodeInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); onConnectClick(); }
  });
  $('#syncRefreshBtn').addEventListener('click', async () => {
    const st = await refreshNow();
    showToast(st && st.error ? st.error.message : '공용 재고장과 맞췄어요');
  });
  $('#syncChangeBtn').addEventListener('click', () => {
    const row = $('#syncCodeRow');
    row.hidden = false;
    $('#syncCodeInput').focus();
  });

  // 창 크기 바뀌면 캔버스 다시 그리기
  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (cState.img) renderPillCanvas(); }, 120);
  });

  // 앱 설치 안내
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredPrompt = ev;
    try {
      if (!localStorage.getItem('modoo_inv_install_closed')) $('#installBar').hidden = false;
    } catch (_) { $('#installBar').hidden = false; }
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    try { await deferredPrompt.userChoice; } catch (_) {}
    deferredPrompt = null;
    $('#installBar').hidden = true;
  });
  $('#installClose').addEventListener('click', () => {
    $('#installBar').hidden = true;
    try { localStorage.setItem('modoo_inv_install_closed', '1'); } catch (_) {}
  });
}

// ============================================================
// 시작
// ============================================================
async function init() {
  cState.enginePref = loadEnginePref();
  bindEvents();
  setEngineButtons(cState.enginePref, false);
  renderAreaChips();
  renderShelfItems();
  updateAutoButton();
  await refreshRecords();
  ensureDrugsLoaded();

  // 공용 동기화 시작 (약국 코드가 없으면 로컬 전용으로 안전하게 동작)
  startSync({
    onChange: () => { refreshRecords(); },
    onStatus: (st) => {
      renderSyncCard(st);
      updateAutoButton();
    },
  });

  if ('serviceWorker' in navigator) {
    const registerSW = () => {
      navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW 등록 실패', e));
    };
    if (document.readyState === 'complete') registerSW();
    else window.addEventListener('load', registerSW);
  }

  // 검증용 접근자 (프로토타입 QA)
  window.__modooInv = {
    state,
    counter: cState,
    shelf: sState,
    getDots: () => cState.dots.map((d) => ({ x: d.x, y: d.y, r: d.r, kind: d.kind })),
    analyzePills,
    analyzePillsAI,
    aiCredit: AI_MODEL_CREDIT,
    runPillAnalysis,
    onPillEngineClick,
    matchDrugFromAI,
    matchDrugForVoice,
    findDrugByBarcode,
    barcodeStats,
    parseBarcode,
    parseVoiceText,
    toKoreanAbbrev,
    drugCount,
    stockedCount,
    normSpecKey,
    normalizeSpecInput,
    overlapKeyOf,
    mergedNoteText,
    applyRecognizedItems,
    isConfigured,
    refreshNow,
    getSyncStatus,
    connectWithCode,
    runShelfAutoRecognize,
    makeRecogDataUrl,
    // v2.7
    barcodeState: bState,
    voiceState: vState,
    handleBarcodeValue,
    // v2.7.1 카메라
    refocusBarcodeCamera,
    applyBarcodeZoom,
    updateBarcodeResBadge,
    openBarcodeSheet,
    closeBarcodeSheet,
    openVoiceSheet,
    closeVoiceSheet,
    updateVoicePreview,
    addVoiceItems,
    shortDrugName,
    // v2.8 Gemini 음성 · 선명한 사진 스캔
    geminiVoiceSupported,
    toVoiceItem,
    scanBarcodeFromPhoto,
    onBarcodePhotoPicked,
    cropCenterCanvas,
    // v2.8.1 합산 통합 · 기존 기록 수정
    refreshRecords,
    openEditSheet,
    closeEditSheet,
    summaryKeyOf,
    buildSummaryGroups,
    recordUnitOf,
    editState: eState,
  };
}

init().catch((e) => console.error(e));
