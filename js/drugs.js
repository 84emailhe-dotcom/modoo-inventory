// 우리 약국 사입 약품 목록(data/pharmacy_drugs.json · 2,311품목)과
// 심평원 공개 약품 마스터 경량 사본(data/drug_master_light.json · 21,551품목)을 불러와
// 약품명/보험코드 자동완성과 "사진 자동 인식 결과 → 보험코드 연결"을 제공합니다.
//  v2.4: 사진 자동 인식은 우리 약국이 실제로 사입한 약품(data/pharmacy_drugs.json)을 1순위로 맞추고,
//        없을 때만 전국 공개 마스터로 내려갑니다.

const PHARMACY_URL = './data/pharmacy_drugs.json';
const NATIONWIDE_URL = './data/drug_master_light.json';

let drugs = null;          // 전체 검색용 (우리 약국 사입 품목이 앞에)
let pharmacyDrugs = null;  // 우리 약국 사입 품목만
let nationwideDrugs = null; // 전국 공개 마스터 중 우리 사입 목록에 없는 품목
let loadingPromise = null;

function normalize(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '');
}

// 함량 표기 통일: ㎎/밀리그램→mg, ㎍→mcg, ㎖/밀리리터→ml, 그램→g, 공백·괄호·기호 제거
export function normName(s) {
  return String(s || '').toLowerCase()
    .replace(/밀리그램|밀리그람/g, 'mg')
    .replace(/마이크로그램|마이크로그람/g, 'mcg')
    .replace(/밀리리터|밀리리트/g, 'ml')
    .replace(/그램|그람/g, 'g')
    .replace(/㎎/g, 'mg')
    .replace(/㎍|µg|μg/gi, 'mcg')
    .replace(/㎖/g, 'ml')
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
  ]).then(([pj, nj]) => {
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
