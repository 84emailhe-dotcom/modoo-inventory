// ============================================================
// 모두의 재고장 — 앱 화면/로직 (프로토타입 · 이 기기 저장)
//  탭 1 알약 카운터 · 탭 2 약장 재고 · 탭 3 재고장 기록
// ============================================================
import { analyzePills } from './counter.js';
import { getPhotoTime } from './exif.js';
import { loadDrugs, searchDrugs } from './drugs.js';
import {
  putRecord, getAllRecords, deleteRecord,
  getStaff, setStaff, getRecentAreas, pushRecentArea,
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
};

const cState = {
  img: null, imgUrl: null, origW: 0, origH: 0,
  dots: [], detected: [], actions: [], detectedCount: 0,
  dotRadius: 18,
  takenAt: null, takenSource: 'now',
  drug: null, opened: true, busy: false,
  lastResult: null,
};

const sState = {
  thumb: null, takenAt: null, takenSource: 'now',
  items: [], nextId: 1,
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
      btn.append(el('div', 'suggest-sub', `보험코드 ${d.code} · 규격 ${d.specText || '—'}`));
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

function resetPillFlow() {
  if (cState.imgUrl) { try { URL.revokeObjectURL(cState.imgUrl); } catch (_) {} }
  cState.img = null; cState.imgUrl = null; cState.origW = 0; cState.origH = 0;
  cState.dots = []; cState.detected = []; cState.actions = []; cState.detectedCount = 0;
  cState.takenAt = null; cState.takenSource = 'now';
  cState.drug = null; cState.opened = true; cState.busy = false; cState.lastResult = null;
  $('#pillStageWrap').hidden = true;
  $('#pillCountCard').hidden = true;
  $('#pillSaveCard').hidden = true;
  $('#pillPhotoActions').hidden = false;
  $('#pillDrugChip').hidden = true;
  $('#pillDrugList').hidden = true;
  $('#pillDrugChip').hidden = true;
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
  $('#pillPhotoCaption').textContent =
    `촬영 시각 ${fmtTime(cState.takenAt)} · ${info.source === 'exif' ? '사진 정보(EXIF)' : '지금 시각'}`;
  updatePillCounts();

  // 화면에 "세는 중…"을 먼저 그린 뒤 감지 실행
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  cState.busy = true;
  try {
    const res = analyzePills(cState.img);
    cState.lastResult = res;
    cState.detected = res.dots.map((d) => ({ ...d }));
    cState.dots = res.dots.map((d) => ({ ...d }));
    cState.detectedCount = res.dots.length;
    const radii = res.dots.map((d) => d.r).filter((r) => r > 0).sort((a, b) => a - b);
    cState.dotRadius = radii.length ? radii[Math.floor(radii.length / 2)] : Math.max(12, cState.origW * 0.012);
    cState.actions = [];
  } catch (err) {
    console.error('pill analyze failed', err);
    showToast('알약을 세다가 문제가 생겼어요. 사진을 다시 찍어 주세요.');
  }
  cState.busy = false;
  $('#pillBusy').hidden = true;
  renderPillCanvas();
  updatePillCounts();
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
  $('#pillDrugChipSub').textContent = `보험코드 ${drug.code} · 규격 ${drug.specText || '—'}`;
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
    thumb: null,
  };
  try {
    await putRecord(rec);
  } catch (e) {
    console.error(e);
    showToast('저장에 실패했어요. 다시 시도해 주세요.');
    return;
  }
  await refreshRecords();
  showToast(`재고장에 저장했어요 · ${cState.drug.name} ${qty}정`, 2800);
  resetPillFlow();
}

// ============================================================
// 탭 2 · 약장 재고
// ============================================================
function parsePack(specText) {
  if (!specText) return null;
  const m = /(\d[\d,]*)/.exec(specText);
  if (!m) return null;
  const n = parseInt(m[1].replace(/,/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function addShelfItem(drug) {
  const id = sState.nextId++;
  sState.items.push({
    id,
    drug,
    specText: drug.specText || '',
    w: 1, d: 1, h: 1,
    empty: 0,
    openQty: 0,
    zeroState: null,
  });
  renderShelfItems();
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

function updateItemComputed(id) {
  const it = getItem(id);
  const card = $(`.item-card[data-id="${id}"]`);
  if (!it || !card) return;
  const c = itemComputed(it);
  it.empty = c.empty;
  card.querySelector('[data-dim-val="w"]').textContent = String(it.w);
  card.querySelector('[data-dim-val="d"]').textContent = String(it.d);
  card.querySelector('[data-dim-val="h"]').textContent = String(it.h);
  card.querySelector('[data-dim-btn="w"][data-action="dim-minus"]').disabled = it.w <= 1;
  card.querySelector('[data-dim-btn="d"][data-action="dim-minus"]').disabled = it.d <= 1;
  card.querySelector('[data-dim-btn="h"][data-action="dim-minus"]').disabled = it.h <= 1;
  card.querySelector('[data-role="bottles"]').textContent = String(c.bottles);

  const formula = card.querySelector('[data-role="formula"]');
  formula.textContent = '';
  const parts = el('div', '', `${it.w} × ${it.d} × ${it.h} = ${c.total}통`);
  formula.append(parts);
  if (c.empty > 0) formula.append(el('span', 'formula-empty', ` − 빈자리 ${c.empty}`));
  if (c.pack && c.pack > 1) {
    const pv = el('div', 'formula-pack', `1통 ${c.pack}${c.unit} 기준 → 총수량 ${(c.totalQty || 0).toLocaleString('ko-KR')}${c.unit} (개봉 ${it.openQty || 0} 포함)`);
    formula.append(pv);
  } else if (c.pack) {
    formula.append(el('div', 'formula-pack', `총수량 ${(c.totalQty || 0).toLocaleString('ko-KR')}${c.unit} (완통 ${c.bottles} + 개봉 ${it.openQty || 0})`));
  } else {
    formula.append(el('div', 'formula-pack', `규격을 '100정/병'처럼 적으면 총수량이 자동 계산돼요`));
  }

  card.querySelector('[data-action="empty-add"]').disabled = c.bottles <= 0;
  card.querySelector('[data-action="empty-sub"]').disabled = c.empty <= 0;
  card.querySelector('[data-role="empty-info"]').textContent = `빈자리 ${c.empty}`;

  const openInput = card.querySelector('.open-input');
  if (document.activeElement !== openInput) openInput.value = String(it.openQty || 0);

  card.querySelector('[data-action="zero-ok"]').classList.toggle('is-ok', it.zeroState === 'ok');
  card.querySelector('[data-action="zero-hold"]').classList.toggle('is-hold', it.zeroState === 'hold');
  card.querySelector('.open-unit').textContent = c.unit;
}

function renderShelfItems() {
  const box = $('#shelfItems');
  box.textContent = '';
  for (const it of sState.items) {
    const card = el('div', 'item-card');
    card.dataset.id = String(it.id);
    const c = itemComputed(it);

    // 머리글
    const head = el('div', 'item-head');
    const title = el('div', 'item-title');
    title.append(el('div', 'item-name', it.drug.name));
    title.append(el('div', 'item-sub', `보험코드 ${it.drug.code}`));
    head.append(title);
    const del = el('button', 'item-del', '✕');
    del.type = 'button';
    del.dataset.action = 'item-del';
    del.dataset.id = String(it.id);
    del.setAttribute('aria-label', `${it.drug.name} 품목 빼기`);
    head.append(del);
    card.append(head);

    // 규격
    const specRow = el('div', 'item-spec-row');
    const specLabel = el('label', '', '규격');
    const specId = `spec_${it.id}`;
    specLabel.htmlFor = specId;
    const specInput = el('input', 'spec-input');
    specInput.type = 'text';
    specInput.id = specId;
    specInput.value = it.specText;
    specInput.placeholder = '예: 100정/병';
    specInput.autocomplete = 'off';
    specRow.append(specLabel, specInput);
    card.append(specRow);

    // 가로 × 세로 × 높이
    const dims = el('div', 'dims-grid');
    const dimDefs = [['w', '가로'], ['d', '세로'], ['h', '높이']];
    for (const [key, label] of dimDefs) {
      const dim = el('div', 'dim');
      dim.append(el('div', 'dim-label', label));
      const stepper = el('div', 'stepper');
      const minus = el('button', 'step-btn', '−');
      minus.type = 'button';
      minus.dataset.action = 'dim-minus';
      minus.dataset.dim = key;
      minus.dataset.id = String(it.id);
      minus.dataset.dimBtn = key;
      minus.setAttribute('aria-label', `${label} 줄이기`);
      minus.disabled = it[key] <= 1;
      const val = el('div', 'step-val', String(it[key]));
      val.dataset.dimVal = key;
      const plus = el('button', 'step-btn', '+');
      plus.type = 'button';
      plus.dataset.action = 'dim-plus';
      plus.dataset.dim = key;
      plus.dataset.id = String(it.id);
      plus.dataset.dimBtn = key;
      plus.setAttribute('aria-label', `${label} 늘리기`);
      stepper.append(minus, val, plus);
      dim.append(stepper);
      dims.append(dim);
    }
    card.append(dims);

    // 완통 계산
    const result = el('div', 'bottle-result');
    const formula = el('div', 'bottle-formula');
    formula.dataset.role = 'formula';
    const totalBox = el('div', 'bottle-total');
    totalBox.append(el('span', '', '완통'));
    const bottlesB = el('b', '', String(c.bottles));
    bottlesB.dataset.role = 'bottles';
    totalBox.append(bottlesB, el('small', '', '통'));
    result.append(formula, totalBox);
    card.append(result);

    // 빈자리 보정
    const actions = el('div', 'bottle-actions');
    const emptyAdd = el('button', 'empty-btn', '빈자리 −1');
    emptyAdd.type = 'button';
    emptyAdd.dataset.action = 'empty-add';
    emptyAdd.dataset.id = String(it.id);
    const emptySub = el('button', 'empty-reset', '빈자리 되돌리기');
    emptySub.type = 'button';
    emptySub.dataset.action = 'empty-sub';
    emptySub.dataset.id = String(it.id);
    const emptyInfo = el('span', 'empty-count');
    emptyInfo.dataset.role = 'empty-info';
    actions.append(emptyAdd, emptySub, emptyInfo);
    card.append(actions);

    // 개봉(낱알/PTP 잔여)
    const openRow = el('div', 'open-row');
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
    openWrap.append(openInput, el('span', 'open-unit', it.drug.unit || '정'));
    openRow.append(openLabel, openWrap);
    card.append(openRow);

    // ATC 카세트 리필 메모
    const zeroRow = el('div', 'zero-row');
    zeroRow.append(el('div', 'zero-label', 'ATC 카세트 리필 메모'));
    const zeroBtns = el('div', 'zero-btns');
    const okBtn = el('button', 'zero-btn', '비어서 리필 · 영점 OK');
    okBtn.type = 'button';
    okBtn.dataset.action = 'zero-ok';
    okBtn.dataset.id = String(it.id);
    okBtn.setAttribute('aria-pressed', 'false');
    const holdBtn = el('button', 'zero-btn', '조제 중 리필 · 영점 보류');
    holdBtn.type = 'button';
    holdBtn.dataset.action = 'zero-hold';
    holdBtn.dataset.id = String(it.id);
    holdBtn.setAttribute('aria-pressed', 'false');
    zeroBtns.append(okBtn, holdBtn);
    zeroRow.append(zeroBtns);
    card.append(zeroRow);

    box.append(card);
    updateItemComputed(it.id);
  }
  const empty = sState.items.length === 0;
  $('#shelfItemsEmpty').hidden = !empty;
  const saveBtn = $('#shelfSaveBtn');
  saveBtn.disabled = empty;
  saveBtn.textContent = empty ? '약장 재고장에 저장' : `약장 재고장에 저장 (${sState.items.length}품목)`;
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
    renderShelfItems();
    return;
  }
  if (action === 'dim-minus' || action === 'dim-plus') {
    const dim = btn.dataset.dim;
    const delta = action === 'dim-plus' ? 1 : -1;
    it[dim] = Math.min(20, Math.max(1, it[dim] + delta));
    updateItemComputed(id);
    return;
  }
  if (action === 'empty-add') {
    const c = itemComputed(it);
    it.empty = Math.min(c.total, c.empty + 1);
    updateItemComputed(id);
    return;
  }
  if (action === 'empty-sub') {
    it.empty = Math.max(0, it.empty - 1);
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
  } else if (t.classList.contains('open-input')) {
    const digits = t.value.replace(/[^\d]/g, '').slice(0, 6);
    const n = digits ? parseInt(digits, 10) : 0;
    it.openQty = Number.isFinite(n) ? n : 0;
    if (digits !== t.value) t.value = digits;
    updateItemComputed(it.id);
  }
}

async function handleShelfFile(file) {
  if (!file) return;
  let loaded;
  try {
    loaded = await loadImageFromFile(file);
  } catch (_) {
    showToast('사진을 열지 못했어요. 다른 사진으로 다시 해 주세요.');
    return;
  }
  const info = await getPhotoTime(file);
  try {
    sState.thumb = makeThumb(loaded.img);
  } catch (_) {
    sState.thumb = null;
  }
  URL.revokeObjectURL(loaded.url);
  sState.takenAt = info.takenAt;
  sState.takenSource = info.source;
  $('#shelfPhotoImg').src = sState.thumb || '';
  $('#shelfPhotoTime').textContent =
    `촬영 시각 ${fmtTime(sState.takenAt)} · ${info.source === 'exif' ? '사진 정보(EXIF)' : '지금 시각'}`;
  $('#shelfPhotoBox').hidden = false;
  $('#shelfPhotoActions').hidden = true;
}

function clearShelfPhoto() {
  sState.thumb = null;
  sState.takenAt = null;
  sState.takenSource = 'now';
  $('#shelfPhotoImg').removeAttribute('src');
  $('#shelfPhotoBox').hidden = true;
  $('#shelfPhotoActions').hidden = false;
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
  clearShelfPhoto();
  $('#shelfArea').value = '';
  $('#shelfDrugSearch').value = '';
  $('#shelfDrugList').hidden = true;
  renderShelfItems();
}

async function saveShelfRecords() {
  if (sState.items.length === 0) { showToast('품목을 먼저 추가해 주세요.'); return; }
  const now = new Date();
  const savedAt = now.toISOString();
  const takenAt = sState.takenAt ? toDate(sState.takenAt).toISOString() : savedAt;
  const area = ($('#shelfArea').value || '').trim();
  const staff = getStaff();
  const groupId = `g_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
  let saved = 0;
  for (let i = 0; i < sState.items.length; i++) {
    const it = sState.items[i];
    const c = itemComputed(it);
    const rec = {
      id: `r_${now.getTime() + i}_${Math.random().toString(36).slice(2, 7)}`,
      kind: 'shelf',
      groupId,
      drugCode: it.drug.code,
      drugName: it.drug.name,
      spec: it.specText || '',
      width: it.w, depth: it.d, height: it.h,
      empty: c.empty,
      fullBottles: c.bottles,
      openQty: it.openQty || 0,
      unit: c.unit,
      packSize: c.pack,
      totalQty: c.totalQty,
      zeroState: it.zeroState,
      staff,
      takenAt, takenSource: sState.takenSource,
      savedAt,
      area,
      thumb: i === 0 ? (sState.thumb || null) : null,
    };
    try {
      await putRecord(rec);
      saved++;
    } catch (e) {
      console.error(e);
    }
  }
  if (saved === 0) { showToast('저장에 실패했어요. 다시 시도해 주세요.'); return; }
  pushRecentArea(area);
  renderAreaChips();
  await refreshRecords();
  showToast(`약장 재고 ${saved}품목을 저장했어요`, 2800);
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
  const nHold = all.filter((r) => r.zeroState === 'hold').length;
  $('#recordCountBadge').textContent = String(nAll);
  $('#filterCountAll').textContent = String(nAll);
  $('#filterCountPill').textContent = String(nPill);
  $('#filterCountShelf').textContent = String(nShelf);
  $('#filterCountHold').textContent = String(nHold);
  renderRecords();
}

function filteredRecords() {
  const f = state.filter;
  if (f === 'pill') return state.records.filter((r) => r.kind === 'pill');
  if (f === 'shelf') return state.records.filter((r) => r.kind === 'shelf');
  if (f === 'hold') return state.records.filter((r) => r.zeroState === 'hold');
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
    stats.append(statBox('총', r.qty, '정', true));
    stats.append(statBox('자동 감지', r.detectedQty, '정', false));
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
    if (r.zeroState === 'ok') stats.append(el('span', 'rec-badge ok', '비어서 리필 · 영점 OK'));
    else if (r.zeroState === 'hold') stats.append(el('span', 'rec-badge hold', '조제 중 리필 · 영점 보류'));
  }
  card.append(stats);

  const meta = el('div', 'rec-meta');
  const staffM = el('span');
  staffM.append(document.createTextNode('담당자 '));
  staffM.append(el('b', '', r.staff || '미입력'));
  meta.append(staffM);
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

function renderRecords() {
  const list = $('#recordList');
  list.textContent = '';
  const recs = filteredRecords();
  for (const r of recs) list.append(buildRecordCard(r));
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
    const row = isPill
      ? [
        '알약 카운터', fmtDateTimeLocal(r.savedAt), fmtDateTimeLocal(r.takenAt),
        r.drugName, r.drugCode, r.spec, '', '', r.qty,
        '', '', '', '', '', r.staff || '', r.area || '',
        r.qty, r.detectedQty,
        r.opened ? '개봉(낱알)' : '미개봉(통째)',
        `손보정 ${adj > 0 ? '+' + adj : adj}`,
      ]
      : [
        '약장 재고', fmtDateTimeLocal(r.savedAt), fmtDateTimeLocal(r.takenAt),
        r.drugName, r.drugCode, r.spec, r.fullBottles, r.openQty || 0,
        r.totalQty === null || r.totalQty === undefined ? '' : r.totalQty,
        r.width, r.depth, r.height, r.empty || 0, zero, r.staff || '', r.area || '',
        '', '', '', r.packSize ? `1통 ${r.packSize}${r.unit || ''}` : '',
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
    version: 1,
    exportedAt: new Date().toISOString(),
    count: records.length,
    records,
  };
  downloadBlob(`모두의_재고장_기록_${fmtStampFile()}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  showToast(`${records.length}건을 JSON으로 내보냈어요`);
}

function renderStaffLines() {
  const name = getStaff();
  for (const id of ['pillStaffLine', 'shelfStaffLine']) {
    const box = $('#' + id);
    if (!box) continue;
    box.textContent = '';
    if (name) {
      box.append(document.createTextNode('담당자 '));
      box.append(el('b', '', name));
      box.append(document.createTextNode(' '));
      const btn = el('button', 'link-btn', '바꾸기');
      btn.type = 'button';
      btn.dataset.gotoStaff = '1';
      box.append(btn);
    } else {
      box.append(document.createTextNode('담당자 미입력 · '));
      const btn = el('button', 'link-btn', '이름 넣기');
      btn.type = 'button';
      btn.dataset.gotoStaff = '1';
      box.append(btn);
    }
  }
}

// ============================================================
// 이벤트 연결
// ============================================================
function pickFile(input, useCamera) {
  if (useCamera) input.setAttribute('capture', 'environment');
  else input.removeAttribute('capture');
  input.value = '';
  input.click();
}

function bindEvents() {
  // 탭
  $$('.view-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.addEventListener('click', (ev) => {
    const g = ev.target.closest('[data-goto-staff]');
    if (g) {
      switchTab('records');
      const si = $('#staffInput');
      si.focus();
      si.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });

  // ---- 알약 카운터 ----
  $('#pillCameraBtn').addEventListener('click', () => pickFile($('#pillInput'), true));
  $('#pillGalleryBtn').addEventListener('click', () => pickFile($('#pillInput'), false));
  $('#pillChangeBtn').addEventListener('click', () => pickFile($('#pillInput'), false));
  $('#pillInput').addEventListener('change', (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (f) handlePillFile(f);
  });
  $('#pillCanvas').addEventListener('click', onPillCanvasClick);
  $('#pillUndoBtn').addEventListener('click', undoPillAction);
  $('#pillResetBtn').addEventListener('click', resetPillDots);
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
  $('#shelfGalleryBtn').addEventListener('click', () => pickFile($('#shelfInput'), false));
  $('#shelfPhotoChangeBtn').addEventListener('click', () => pickFile($('#shelfInput'), false));
  $('#shelfPhotoRemoveBtn').addEventListener('click', clearShelfPhoto);
  $('#shelfInput').addEventListener('change', (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (f) handleShelfFile(f);
  });
  $('#shelfAreaChips').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.area-chip');
    if (!chip) return;
    $('#shelfArea').value = chip.dataset.area || '';
    $('#shelfArea').focus();
  });
  attachAutocomplete({
    input: $('#shelfDrugSearch'),
    list: $('#shelfDrugList'),
    onSelect: (d) => addShelfItem(d),
  });
  $('#shelfItems').addEventListener('click', onShelfItemsClick);
  $('#shelfItems').addEventListener('input', onShelfItemsInput);
  $('#shelfSaveBtn').addEventListener('click', saveShelfRecords);

  // ---- 재고장 기록 ----
  const staffInput = $('#staffInput');
  staffInput.value = getStaff();
  staffInput.addEventListener('input', () => {
    setStaff(staffInput.value);
    renderStaffLines();
    const hint = $('#staffSavedHint');
    hint.hidden = false;
    clearTimeout(staffInput._t);
    staffInput._t = setTimeout(() => { hint.hidden = true; }, 1400);
  });
  $('#recordFilters').addEventListener('click', (ev) => {
    const b = ev.target.closest('.filter-chip');
    if (!b) return;
    state.filter = b.dataset.filter;
    renderRecords();
  });
  $('#recordList').addEventListener('click', async (ev) => {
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
  bindEvents();
  renderStaffLines();
  renderAreaChips();
  renderShelfItems();
  await refreshRecords();
  // 약품 목록은 첫 검색 때 불러오지만, 미리 받아 두면 자동완성이 빨라집니다
  ensureDrugsLoaded();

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
  };
}

init().catch((e) => console.error(e));
