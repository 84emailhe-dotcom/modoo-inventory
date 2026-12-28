// 심평원 공개 약품 마스터 경량 사본(data/drug_master_light.json)을 불러와
// 약품명/보험코드 자동완성을 제공합니다.

let drugs = null;
let loadingPromise = null;

function normalize(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '');
}

export function loadDrugs() {
  if (drugs) return Promise.resolve(drugs);
  if (loadingPromise) return loadingPromise;
  loadingPromise = fetch('./data/drug_master_light.json')
    .then((r) => {
      if (!r.ok) throw new Error('약품 목록을 불러오지 못했어요 (' + r.status + ')');
      return r.json();
    })
    .then((j) => {
      drugs = (j.d || []).map((row) => {
        const d = {
          code: row[0], name: row[1], spec: row[2], unit: row[3],
        };
        d.nameNorm = normalize(d.name);
        d.searchText = d.nameNorm + ' ' + d.code;
        d.specText = (d.spec || '') + (d.unit || '');
        return d;
      });
      return drugs;
    })
    .catch((e) => { loadingPromise = null; throw e; });
  return loadingPromise;
}

export function isLoaded() { return !!drugs; }

/**
 * @param {string} query
 * @param {number} limit
 * @returns {Array<{code:string,name:string,spec:string,unit:string,specText:string}>}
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
  scored.sort((a, b) => b.score - a.score || a.d.name.length - b.d.name.length || a.d.name.localeCompare(b.d.name));
  return scored.slice(0, limit).map((x) => x.d);
}
