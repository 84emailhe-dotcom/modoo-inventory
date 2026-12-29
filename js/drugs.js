// 우리 약국 사입 약품 목록(data/pharmacy_drugs.json · 2,311품목)과
// 심평원 공개 약품 마스터 경량 사본(data/drug_master_light.json · 21,551품목)을 불러와
// 약품명/보험코드 자동완성과 "사진 자동 인식 결과 → 보험코드 연결"을 제공합니다.
//  v2.4: 사진 자동 인식은 우리 약국이 실제로 사입한 약품(data/pharmacy_drugs.json)을 1순위로 맞추고,
//        없을 때만 전국 공개 마스터로 내려갑니다.

import { toKoreanAbbrev } from './voice_parse.js';

const PHARMACY_URL = './data/pharmacy_drugs.json';
const NATIONWIDE_URL = './data/drug_master_light.json';
// v2.7.1: 표준코드(EAN-13 880…) → { code: 보험코드 9자리, pack: 포장 규격(숫자) } 경량 매핑
const GTIN_MAP_URL = './data/gtin_map.json';

let drugs = null;          // 전체 검색용 (우리 약국 사입 품목이 앞에)
let pharmacyDrugs = null;  // 우리 약국 사입 품목만
let nationwideDrugs = null; // 전국 공개 마스터 중 우리 사입 목록에 없는 품목
let gtinMap = null;        // 880… 표준코드 → 보험코드/포장규격
let loadingPromise = null;

function normalize(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '');
}

// 함량 표기 통일: ㎎/밀리그램→mg, ㎍→mcg, ㎖/밀리리터→ml, 그램→g, 공백·괄호·기호 제거
export function normName(s) {
  // v2.8.1: 영문 제형 약어(XR·SR·ODT…) → 한글 표기(엑스알·에스알·오디티…)로 통일
  return toKoreanAbbrev(String(s || '').toLowerCase()
    .replace(/밀리그램|밀리그람/g, 'mg')
    .replace(/마이크로그램|마이크로그람/g, 'mcg')
    .replace(/밀리리터|밀리리트/g, 'ml')
    .replace(/그램|그람/g, 'g')
    .replace(/㎎/g, 'mg')
    .replace(/㎍|µg|μg/gi, 'mcg')
    .replace(/㎖/g, 'ml'))
    .replace(/[\s\u00a0]+/g, '')
    .replace(/[()[\]{}_·・+,:'"~]/g, '')
    .replace(/-+/g, '');
}

function extractStrengths(s) {
  const out = [];
  const re = /(\d+(?:\.\d+)?)(mg|mcg|ml|g|%)/g;
  const text = String(s || '');
  let m;
  while ((m = re.exec(text)) !== null) out.push(`${parseFloat(m[1])}${m[2]}`);
  return out;
}

function prepDrug(d) {
  const name = String(d.name || '');
  const paren = name.indexOf('(');
  // 제품명 부분(괄호 앞)과 전체 이름을 각각 정규화
  d.headNorm = normName(paren > 0 ? name.slice(0, paren) : name);
  d.fullNorm = normName(name);
  d.strengthTokens = extractStrengths(d.headNorm);
  d.nameNorm = normalize(d.name);
  d.searchText = d.nameNorm + ' ' + d.code;
  return d;
}

function prepAll() {
  drugs = [];
  for (const d of pharmacyDrugs) {
    d.nameNorm = normalize(d.name);
    d.searchText = d.nameNorm + ' ' + d.code;
    drugs.push(d);
  }
  for (const d of nationwideDrugs) {
    d.nameNorm = normalize(d.name);
    d.searchText = d.nameNorm + ' ' + d.code;
    drugs.push(d);
  }
}

function fetchJson(url) {
  return fetch(url).then((r) => {
    if (!r.ok) throw new Error('약품 목록을 불러오지 못했어요 (' + r.status + ')');
    return r.json();
  });
}

export function loadDrugs() {
  if (drugs) return Promise.resolve(drugs);
  if (loadingPromise) return loadingPromise;
  loadingPromise = Promise.all([
    // 우리 약국 사입 목록 — 실패해도 전국 마스터만으로 계속 동작
    fetchJson(PHARMACY_URL).catch(() => ({ d: [] })),
    fetchJson(NATIONWIDE_URL),
    // 표준코드 매핑 — 없어도 기존 gtin: 코드로 계속 동작
    fetchJson(GTIN_MAP_URL).catch(() => ({})),
  ]).then(([pj, nj, mj]) => {
    gtinMap = (mj && typeof mj === 'object' && !Array.isArray(mj)) ? mj : {};
    gtinMapCodeSet = null;
    pharmacyDrugs = (pj.d || []).map((row) => prepDrug({
      code: String(row[0] || ''), name: String(row[1] || ''),
      spec: String(row[2] || ''), unit: String(row[3] || ''),
      specText: String(row[2] || ''), stocked: true,
    }));
    const stockedCodes = new Set(pharmacyDrugs.map((d) => d.code).filter(Boolean));
    nationwideDrugs = (nj.d || [])
      .filter((row) => !stockedCodes.has(String(row[0] || '')))
      .map((row) => prepDrug({
        code: String(row[0] || ''), name: String(row[1] || ''),
        spec: String(row[2] || ''), unit: String(row[3] || ''),
        specText: (row[2] || '') + (row[3] || ''), stocked: false,
      }));
    prepAll();
    return drugs;
  }).catch((e) => { loadingPromise = null; throw e; });
  return loadingPromise;
}

/**
 * v2.8: 우리 약국 사입 약품명 후보(중복 제거 · 앞에서 limit 개) — Gemini 음성 인식 drugHints 용
 *  · data/pharmacy_drugs.json 은 보험코드 순이라 앞 300개가 사용 빈도 상위는 아닙니다.
 *  · 서버 상한(MAX_DRUG_HINTS = 300)과 맞춘 값입니다.
 */
export function getPharmacyDrugNames(limit = 300) {
  if (!pharmacyDrugs) return [];
  const seen = new Set();
  const out = [];
  for (const d of pharmacyDrugs) {
    const name = String(d.name || '').trim();
    const key = name.replace(/\s+/g, '').toLowerCase();
    if (name.length < 2 || seen.has(key)) continue;
    seen.add(key);
    out.push(name.slice(0, 80));
    if (out.length >= limit) break;
  }
  return out;
}

export function isLoaded() { return !!drugs; }
export function drugCount() { return drugs ? drugs.length : 0; }
export function stockedCount() { return pharmacyDrugs ? pharmacyDrugs.length : 0; }

/**
 * @param {string} query
 * @param {number} limit
 * @returns {Array<{code:string,name:string,spec:string,unit:string,specText:string,stocked:boolean}>}
 */
export function searchDrugs(query, limit = 12) {
  if (!drugs) return [];
  const q = normalize(query);
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (let i = 0; i < drugs.length; i++) {
    const d = drugs[i];
    const text = d.searchText;
    let ok = true;
    for (let t = 0; t < tokens.length; t++) {
      if (!text.includes(tokens[t])) { ok = false; break; }
    }
    if (!ok) continue;
    let score = 0;
    if (d.nameNorm === q) score = 10;
    else if (d.nameNorm.startsWith(q)) score = 8;
    else if (d.nameNorm.includes(q)) score = 5;
    else if (d.code.startsWith(q)) score = 7;
    else score = 1;
    // 짧고 깔끔한 이름을 살짝 우선
    score -= Math.min(2, d.name.length / 80);
    scored.push({ d, score });
  }
  // 같은 점수면 우리 약국 사입 품목을 먼저
  scored.sort((a, b) => b.score - a.score
    || (b.d.stocked ? 1 : 0) - (a.d.stocked ? 1 : 0)
    || a.d.name.length - b.d.name.length
    || a.d.name.localeCompare(b.d.name));
  return scored.slice(0, limit).map((x) => x.d);
}

/**
 * v2.6: '약품 바꾸기' 바텀시트 검색 — 검색어가 들어간 약품을 약품명 가나다순으로 보여 줍니다.
 * @param {string} query
 * @param {number} limit
 */
export function searchDrugsByName(query, limit = 60) {
  if (!drugs) return [];
  const q = normalize(query);
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < drugs.length; i++) {
    const d = drugs[i];
    let ok = true;
    for (let t = 0; t < tokens.length; t++) {
      if (!d.searchText.includes(tokens[t])) { ok = false; break; }
    }
    if (ok) out.push(d);
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'ko')
    || (b.stocked ? 1 : 0) - (a.stocked ? 1 : 0)
    || String(a.code).localeCompare(String(b.code)));
  return out.slice(0, limit);
}

function scoreCandidate(d, qFull, qBase, wantStrength) {
  const head = d.headNorm;
  const full = d.fullNorm;
  const hasStrength = d.strengthTokens.length > 0;
  const sameStrength = wantStrength && d.strengthTokens.indexOf(wantStrength) !== -1;
  const otherStrength = wantStrength && hasStrength && !sameStrength;
  let s = 0;

  if (head === qFull || full === qFull) s = 100;
  else if (wantStrength && head === qBase + wantStrength) s = 100;
  else if (head.startsWith(qBase) && otherStrength) s = 12; // 같은 이름인데 함량이 다름
  else if (head.startsWith(qFull)) s = 84 - Math.min(14, head.length - qFull.length);
  else if (wantStrength && head.startsWith(qBase) && sameStrength) s = 86;
  else if (head === qBase) s = wantStrength ? 55 : 88;
  else if (qFull.length >= 4 && head.includes(qFull)) s = 70;
  else if (head.startsWith(qBase)) s = 48;
  else if (qBase.length >= 3 && full.includes(qBase)) s = 45;
  else if (qFull.length >= 4 && full.includes(qFull)) s = 40;
  return s;
}

function bestIn(list, qFull, qBase, wantStrength) {
  let best = null;
  let bestScore = 0;
  if (!list) return { best, bestScore };
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    const s = scoreCandidate(d, qFull, qBase, wantStrength);
    if (s > bestScore) { bestScore = s; best = d; }
  }
  return { best, bestScore };
}

/**
 * 사진 자동 인식 결과 1건을 약품 목록에 맞춰 보험코드가 있는 약품을 찾습니다.
 *  v2.4: 우리 약국 사입 품목(pharmacy_drugs.json)을 먼저 맞추고, 없으면 전국 공개 마스터로 내려갑니다.
 * @param {{drug_name?:string, strength?:string, pack_size?:string}} item
 * @returns {{code:string,name:string,spec:string,unit:string,specText:string,stocked:boolean}|null}
 */
export function matchDrugFromAI(item) {
  if (!drugs || !item) return null;
  const rawName = String(item.drug_name || '');
  const qFull = normName(rawName);
  if (qFull.length < 2) return null;

  const fromField = extractStrengths(normName(item.strength || ''));
  const fromName = extractStrengths(qFull);
  const wantStrength = fromField[0] || fromName[0] || '';
  const qBase = qFull.replace(/(\d+(?:\.\d+)?)(mg|mcg|ml|g|%)/g, '');
  if (qBase.length < 2) return null;

  // 1순위: 우리 약국 사입 품목
  const first = bestIn(pharmacyDrugs, qFull, qBase, wantStrength);
  if (first.best && first.bestScore >= 50) return first.best;

  // 2순위: 전국 공개 마스터
  const second = bestIn(nationwideDrugs, qFull, qBase, wantStrength);
  if (second.best && second.bestScore >= 50) return second.best;
  return null;
}

// ============================================================
// v2.7 — 바코드(GS1-128 · 2D · EAN-13) · 말로 부르기 매칭
//  · 표준코드(GTIN)는 우리 사입 2,311품목 중 571품목만 'gtin:880…' 으로 보유
//  · 나머지 사입 품목과 전국 마스터 21,551품목은 보험코드(9자리)만 보유
// ============================================================
let gtinIndex = null;
let insuranceIndex = null;
let gtinMapCodeSet = null;
let gtinMapCount = 0;

function buildCodeIndexes() {
  if (gtinIndex) return;
  gtinIndex = new Map();
  insuranceIndex = new Map();
  const addList = (list) => {
    if (!list) return;
    for (const d of list) {
      const c = String(d.code || '').trim();
      if (!c) continue;
      if (c.toLowerCase().startsWith('gtin:')) {
        const g = c.slice(5).replace(/\D/g, '');
        if (g && !gtinIndex.has(g)) gtinIndex.set(g, d);
      } else if (/^\d{9}$/.test(c)) {
        if (!insuranceIndex.has(c)) insuranceIndex.set(c, d);
      }
    }
  };
  addList(pharmacyDrugs);
  addList(nationwideDrugs);
}

function ensureGtinMapIndex() {
  if (gtinMapCodeSet) return;
  gtinMapCodeSet = new Set();
  gtinMapCount = 0;
  const map = gtinMap || {};
  for (const k of Object.keys(map)) {
    gtinMapCount++;
    const c = String((map[k] || {}).code || '');
    if (c) gtinMapCodeSet.add(c);
  }
}

/** 표준코드(GTIN) 보유 수 · 보험코드 보유 수 (매칭 범위 보고용) */
export function barcodeStats() {
  if (!drugs) {
    return {
      gtin: 0, insurance: 0, pharmacyTotal: 0, pharmacyGtin: 0,
      gtinMap: 0, gtinMapCodes: 0, pharmacyMapped: 0, pharmacyMappedPct: 0,
    };
  }
  buildCodeIndexes();
  ensureGtinMapIndex();
  let pharmacyGtin = 0;
  let pharmacyMapped = 0;
  for (const d of pharmacyDrugs) {
    const c = String(d.code || '');
    if (c.toLowerCase().startsWith('gtin:')) {
      pharmacyGtin++;
      const g = c.slice(5).replace(/\D/g, '');
      if (g && gtinIndex.has(g)) pharmacyMapped++; // 자체 gtin: 코드로 잡히는 사입 품목
    } else if (/^\d{9}$/.test(c) && gtinMapCodeSet.has(c)) {
      pharmacyMapped++; // v2.7.1 표준코드 매핑으로 잡히는 사입 품목
    }
  }
  const pharmacyTotal = pharmacyDrugs ? pharmacyDrugs.length : 0;
  return {
    gtin: gtinIndex.size,
    insurance: insuranceIndex.size,
    pharmacyTotal,
    pharmacyGtin,
    gtinMap: gtinMapCount,
    gtinMapCodes: gtinMapCodeSet.size,
    pharmacyMapped,
    pharmacyMappedPct: pharmacyTotal ? Math.round((pharmacyMapped / pharmacyTotal) * 1000) / 10 : 0,
  };
}

// 포장 규격(포장내총수량) 숫자만 — 0/빈 값은 '모름'으로 보고 규격을 덮어쓰지 않습니다.
function packNumber(pack) {
  const s = String(pack == null ? '' : pack).replace(/[^\d]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? s : null;
}

// 정·캡슐·포처럼 개수로 세는 규격만 바코드의 포장수로 정확히 바꿔 줍니다.
// (예: 아보다트연질캡슐 90캡슐 품목의 30캡슐 바코드 → 30캡슐 · 엘칸정 60정/90정)
// 크림(g/개)·점안액(mL/병)처럼 중량·용량 규격은 건드리지 않습니다.
const COUNT_SPEC_UNITS = { '정': 1, '캡슐': 1, '포': 1 };
function refineDrugByPack(drug, pack, ean) {
  if (!drug) return null;
  const pk = packNumber(pack);
  if (!pk) return drug;
  const unit = String(drug.unit || '').trim();
  if (!COUNT_SPEC_UNITS[unit]) return drug;
  const spec = String(drug.spec || '').trim();
  const m = spec.match(/^(\d[\d,]*)\s*(정|캡슐|포|T|t|C|c)?$/);
  if (!m) return drug;
  if (m[1].replace(/,/g, '') === pk) return drug;
  const newSpec = `${pk}${unit}`;
  return {
    ...drug,
    spec: newSpec,
    specText: newSpec,
    barcodePack: pk,
    baseSpec: drug.specText || spec,
    barcodeEan: ean,
  };
}

/**
 * 바코드 파싱 결과(또는 숫자 문자열)를 약품 목록에서 정확 매칭
 *  · EAN-13 표준코드(880…) ↔ 'gtin:880…'
 *  · GS1-128 / 2D 의 (01)GTIN-14 → 선행 0을 떼어 EAN-13 으로
 *  · 12자리 UPC-A → 앞에 0을 붙인 EAN-13
 *  · 9자리 숫자는 보험코드로도 조회 (수동 입력)
 * @param {{digits?:string, code?:string, gtin13?:string|null}|string|number} input
 */
export function findDrugByBarcode(input) {
  if (!drugs || input == null) return null;
  buildCodeIndexes();
  const parsed = (typeof input === 'object') ? input : { digits: String(input) };
  const raw = String(parsed.digits || parsed.code || '').replace(/\s+/g, '');
  if (!raw && !parsed.gtin13) return null;

  const candidates = [];
  if (parsed.gtin13) candidates.push(String(parsed.gtin13));
  if (/^\d{14}$/.test(raw)) {
    if (raw.startsWith('0')) candidates.push(raw.slice(1));
    candidates.push(raw);
  } else if (/^\d{13}$/.test(raw)) {
    candidates.push(raw);
  } else if (/^\d{12}$/.test(raw)) {
    candidates.push('0' + raw);
  }
  const map = gtinMap || {};
  for (const k of candidates) {
    // 1순위(v2.7.1): 880… 표준코드 → 보험코드 매핑으로 사입 약품/전국 마스터 조회 + 포장 규격 보정
    const mapped = Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
    if (mapped) {
      const gtinHit = gtinIndex.get(k);
      const insHit = insuranceIndex.get(String(mapped.code || ''));
      let hit = null;
      if (gtinHit && gtinHit.stocked) hit = gtinHit;       // 우리 약국 사입(gtin: 형식)
      else if (insHit && insHit.stocked) hit = insHit;      // 우리 약국 사입(9자리 보험코드)
      else if (gtinHit) hit = gtinHit;
      else if (insHit) hit = insHit;
      if (hit) {
        const refined = refineDrugByPack(hit, mapped.pack, k);
        return { ...refined, barcode: k, barcodeCode: String(mapped.code || '') };
      }
    }
    // 2순위: 기존 gtin:880… 색인 (비급여 등 보험코드 없는 사입 품목)
    const hit = gtinIndex.get(k);
    if (hit) return hit;
  }
  if (/^\d{9}$/.test(raw)) {
    const hit = insuranceIndex.get(raw);
    if (hit) return hit;
  }
  return null;
}

// 규격 비교 키: 30정 ↔ 30T ↔ 30t → 30t, 90캡슐 ↔ 90C → 90c
function voiceSpecKey(spec, unit) {
  let t = String(spec || '').toLowerCase().replace(/\s+/g, '');
  if (!t) return '';
  if (/^\d[\d,]*$/.test(t)) t = t.replace(/,/g, '') + String(unit || '정').toLowerCase();
  t = t.replace(/(\d[\d,]*)(캡슐|캡|c)(?=$|[\/·(]|병|ptp)/g, '$1c');
  t = t.replace(/(\d[\d,]*)(정|t)(?=$|[\/·(]|병|ptp)/g, '$1t');
  return t.replace(/,/g, '');
}

function scoreVoiceCandidate(d, qName, qStrength, qSpec) {
  const head = d.headNorm || '';
  if (!head) return 0;
  let score = 0;
  if (head === qName) score = 70;
  else if (head.startsWith(qName)) score = 58;
  else if (d.fullNorm && d.fullNorm.includes(qName)) score = 46;
  else if (qName.length >= 3 && head.includes(qName)) score = 40;
  else return 0;

  if (qStrength) {
    const st = qStrength.toLowerCase().replace(/밀리그램|밀리그람/g, 'mg').replace(/\s+/g, '');
    if (head.includes(st)) score += 30;
    else if (d.strengthTokens && d.strengthTokens.length) return 0; // 다른 함량 제품은 제외
  }
  if (qSpec) {
    const cs = voiceSpecKey(d.spec, d.unit);
    if (cs && cs === qSpec) score += 25;
    else if (cs) score -= 8;
  }
  if (d.stocked) score += 5;
  return score;
}

/**
 * 말로 부르기 파싱 결과 → 약품 매칭 (우리 약국 사입 1순위 · 전국 마스터 2순위)
 * @param {{name:string, strength?:string, spec?:string}} item
 */
export function matchDrugForVoice(item) {
  if (!drugs || !item) return null;
  const qName = normName(item.name || '');
  if (qName.length < 2) return null;
  const qStrength = String(item.strength || '').trim();
  const qSpec = voiceSpecKey(item.spec || '', '');
  const pick = (list) => {
    let best = null;
    let bestScore = 0;
    if (!list) return { best, bestScore };
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      const s = scoreVoiceCandidate(d, qName, qStrength, qSpec);
      if (s > bestScore || (s === bestScore && s > 0 && best
        && (d.headNorm || '').length < (best.headNorm || '').length)) {
        best = d;
        bestScore = s;
      }
    }
    return { best, bestScore };
  };
  const first = pick(pharmacyDrugs);
  if (first.best && first.bestScore >= 60) return first.best;
  const second = pick(nationwideDrugs);
  if (second.best && second.bestScore >= 60) return second.best;
  if (first.best && first.bestScore >= 45) return first.best;
  if (second.best && second.bestScore >= 45) return second.best;
  return null;
}
