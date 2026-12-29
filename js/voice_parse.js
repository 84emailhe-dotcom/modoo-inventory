// ============================================================
// 모두의 재고장 v2.7.1 — '말로 부르기' 로컬 한국어 파서 (API 비용 0)
// ------------------------------------------------------------
// 예) "로바젯 십에오 삼십정 육통, 글리아타민정 구십정 사통"
//   → [
//       { name:'로바젯', strength:'10/5', spec:'30정', qty:6, unit:'통' },
//       { name:'글리아타민정', strength:'', spec:'90정', qty:4, unit:'통' }
//     ]
// · 구분자: , · 가운뎃점 · 줄바꿈 · '그리고' · '및', 또는 통/병/개/박스/갑 단위 뒤
// · 한글 수사: 일/하나/한→1, 이/두→2, 삼/세→3, 사/네→4, 오/다섯→5, 육/여섯→6,
//              칠→7, 팔→8, 구→9, 십→10, 백→100, 오백→500 …
// · 강도 표현: 십에오→10/5, 십에십→10/10, 십에이십→10/20, 십에이점오→10/2.5
// · 규격: 삼십정→30정, 구십정→90정, 오백정→500정, 백정→100정, 90캡슐, 90티→90정, 90씨→90캡슐 …
// · 실전 보강(v2.7.1): '10에 5밀리 티'→함량 10/5mg · '0.5밀리'→0.5mg · '밀리'→mg · '마이크로'→mcg
// ============================================================

const SINO_DIGIT = { 영: 0, 공: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 륙: 6, 칠: 7, 팔: 8, 구: 9 };

// ============================================================
// v2.8.1 · 영문 제형 약어 → 한글 표기 자동 변환
//   예) 글루코파지XR서방정 / 글루코파지xr서방정 → 글루코파지엑스알서방정
//   · 우리 약국 사입 약품명은 한글 표기(엑스알·에스알…)가 많아 매칭률을 높입니다
//   · mg / mcg / mL 같은 단위는 건드리지 않습니다
// ============================================================
const MED_ABBREV = [
  ['ODT', '오디티'], ['HCT', '에이치씨티'],
  ['XR', '엑스알'], ['SR', '에스알'], ['ER', '이알'], ['CR', '씨알'],
  ['DR', '디알'], ['MR', '엠알'], ['XL', '엑스엘'], ['LA', '엘에이'],
  ['OD', '오디'], ['IR', '아이알'], ['DS', '디에스'], ['F', '에프'],
];
export function toKoreanAbbrev(text) {
  let s = String(text || '');
  if (!/[a-zA-Z]/.test(s)) return s;
  // 단위(mg · mcg · ug · mL · g)는 건드리지 않도록 잠시 보호
  const units = [];
  s = s.replace(/(mcg|mg|ug|μg|µg|ml|g)(?![a-zA-Z])/gi, (m) => {
    units.push(m);
    return `\u0002${units.length - 1}\u0003`;
  });
  s = s.replace(/(^|[^a-zA-Z])(ODT|HCT|XR|SR|ER|CR|DR|MR|XL|LA|OD|IR|DS|F)(?![a-zA-Z])/gi, (all, pre, m) => {
    const up = m.toUpperCase();
    const hit = MED_ABBREV.find(([k]) => k === up);
    return pre + (hit ? hit[1] : m);
  });
  s = s.replace(/\u0002(\d+)\u0003/g, (_, i) => units[Number(i)]);
  return s;
}

const SINO_UNIT = { 십: 10, 백: 100, 천: 1000, 만: 10000 };
const NATIVE = {
  하나: 1, 한: 1, 둘: 2, 두: 2, 셋: 3, 세: 3, 넷: 4, 네: 4,
  다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10,
  스물: 20, 서른: 30, 마흔: 40, 쉰: 50, 예순: 60, 일흔: 70, 여든: 80, 아흔: 90,
};

const QTY_UNIT_SRC = '(?:박스|통|병|갑|개)';
// v2.7.1: 한국어 발음 단위(티→정, 씨→캡슐, 캡→캡슐) 포함
const SPEC_UNIT_SRC = '(?:캡슐|캅셀|캡|정|포|탭|티|T|t|씨|C|c)';
const STRENGTH_UNIT_SRC = '(?:밀리그램|밀리그람|밀리|마이크로그램|마이크로그람|마이크로|mcg|ug|µg|mg|MG|Mg|mL|ml|%)';
// 단독으로 남은 발음 조각(티·씨·알 등)은 약품명 검색어에서 제거합니다.
const NOISE_TOKENS = new Set([
  '티', '씨', '알', '정', '캡슐', '캅셀', '캡', '포', '탭',
  '밀리', '밀리그램', '밀리그람', '마이크로', '마이크로그램', '마이크로그람',
  'mg', 'MG', 'Mg', 'mcg', 'ug', 'µg', 'T', 't', 'C', 'c',
]);

/** 한글 수사(십·백·천·만 + 한 글자 숫자, 또는 하나·둘·…·열) → 숫자 */
export function sinoToNumber(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (NATIVE[s] !== undefined) return NATIVE[s];
  // 소수: '이점오' → 2.5
  if (s.includes('점')) {
    const [a, b] = s.split('점');
    const left = sinoToNumber(a === '' ? '영' : a);
    const rightDigits = Array.from(b).map((ch) => SINO_DIGIT[ch]).filter((v) => v !== undefined).join('');
    if (left === null || typeof left !== 'number' || !rightDigits) return null;
    return parseFloat(`${left}.${rightDigits}`);
  }
  let total = 0;
  let num = 0;
  let used = false;
  for (const ch of s) {
    if (SINO_DIGIT[ch] !== undefined) { num = SINO_DIGIT[ch]; used = true; }
    else if (SINO_UNIT[ch] !== undefined) { total += (num || 1) * SINO_UNIT[ch]; num = 0; used = true; }
    else return null;
  }
  return used ? total + num : null;
}

/**
 * 수사/수량 표현 → 숫자(예: 30) 또는 '10/5' 같은 강도 문자열
 *   · '십에오' → '10/5'  · '십에이십' → '10/20'  · '삼십' → 30  · '육' → 6  · '30' → 30
 */
export function parseNumberExpr(input) {
  const t = String(input || '').trim();
  if (!t) return null;
  // 아라비아 숫자: 10/5, 2.5, 30 …
  if (/^\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)+$/.test(t)) return t;
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  // '에'로 이은 강도 표현 (십에오, 십에십, 십에이십, 십에이점오 …)
  if (t.includes('에')) {
    const parts = t.split('에').filter(Boolean);
    if (parts.length >= 2) {
      const vals = parts.map((p) => sinoToNumber(p));
      if (vals.every((v) => typeof v === 'number' && Number.isFinite(v))) return vals.join('/');
    }
  }
  const n = sinoToNumber(t);
  return n === null ? null : n;
}

function isIntegerNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === v;
}

/** 항목 경계로 자르기 — 구분자(, · 줄바꿈 · 그리고 · 및)와 통/병/개/박스/갑 단위 뒤 */
export function splitVoiceSegments(text) {
  let s = String(text || '').replace(/\r/g, '\n');
  s = s.replace(/[,，、·ㆍ;；]/g, '\n').replace(/\s*(?:그리고|및)\s*/g, '\n');
  // "완통"은 수량 단위(통)가 아니라 수량을 이끄는 말이므로 잠시 보호
  s = s.replace(/완통/g, '\u0001');
  // "육통 글리아…" / "육통글리아…" → 육통 뒤에서 자름
  const afterUnit = new RegExp(`((?:[0-9]+|[가-힣]+)\\s?${QTY_UNIT_SRC})(?=\\s|[가-힣])`, 'g');
  s = s.replace(afterUnit, '$1\n');
  s = s.replace(/\u0001/g, '완통');
  return s.split('\n').map((x) => x.trim()).filter(Boolean);
}

/**
 * v2.7.1: 받아쓰기 원문 정규화
 *  · 숫자+에+숫자(공백 허용) → 한 토큰으로: "10에 5" · "10 에 5" · "십에 오" · "2.5에 850" → "10에5" · "십에오" · "2.5에850"
 *    (뒤에서 parseNumberExpr 가 "10/5" · "2.5/850" 로 바꿉니다)
 */
function normalizeVoiceText(text) {
  const NC = '0-9영공일이삼사오육륙칠팔구십백천만점';
  const re = new RegExp(`([${NC}]+)\\s*에\\s*([${NC}]+)`, 'g');
  return String(text || '').replace(re, '$1에$2');
}

/** "삼십 정" · "0.5 밀리" · "90 씨"처럼 띄어 쓴 숫자(수사) + 단위를 붙여 줌 ("삼십정" · "0.5밀리" · "90씨") */
function joinSpacedUnits(seg) {
  const parts = String(seg || '').trim().split(/\s+/).filter(Boolean);
  const unitRe = new RegExp(`^(?:${SPEC_UNIT_SRC}|${QTY_UNIT_SRC}|${STRENGTH_UNIT_SRC})$`);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let cur = parts[i];
    // 앞 토큰이 온전한 숫자식(30 · 0.5 · 10/5 · 십에오 · 10에5)일 때만 뒤 단위와 붙입니다.
    // ('십에오밀리'처럼 이미 단위가 붙은 토큰에 '티'가 또 붙지 않게)
    while (i + 1 < parts.length && parseNumberExpr(cur) !== null && unitRe.test(parts[i + 1])) {
      cur += parts[i + 1];
      i++;
    }
    out.push(cur);
  }
  return out.join(' ');
}

function cleanToken(tok) {
  return String(tok || '').replace(/^[.\-~"'()[\]{}]+|[.\-~"'()[\]{}?!]+$/g, '').trim();
}

function normalizeSpecUnit(unit) {
  if (unit === '캡슐' || unit === '캅셀' || unit === '캡' || unit === '씨' || unit === 'C' || unit === 'c') return '캡슐';
  if (unit === '포') return '포';
  return '정'; // 정 · T · t · 탭 · 티
}

function normalizeStrengthUnit(unit) {
  const u = String(unit || '').toLowerCase();
  if (u === '밀리그램' || u === '밀리그람' || u === '밀리' || u === 'mg') return 'mg';
  if (u === '마이크로그램' || u === '마이크로그람' || u === '마이크로' || u === 'mcg' || u === 'ug' || u === 'µg') return 'mcg';
  if (u === 'ml') return 'ml';
  return u; // g, %
}

/** 한 절(한 품목) 파싱 → { raw, name, strength, spec, qty, unit } | null */
export function parseVoiceSegment(segment) {
  const raw = String(segment || '').trim();
  if (!raw) return null;
  const text = joinSpacedUnits(normalizeVoiceText(raw));
  const tokens = text.split(/\s+/).map(cleanToken).filter(Boolean);
  if (!tokens.length) return null;

  let qty = null;
  let qtyUnit = '';
  let spec = '';
  let strength = '';
  const bareInts = [];
  const nameTokens = [];
  let wantQty = false;

  const qtyRe = new RegExp(`^(.+?)(${QTY_UNIT_SRC})$`);
  const specRe = new RegExp(`^(.+?)(${SPEC_UNIT_SRC})$`);
  const strengthRe = new RegExp(`^(.+?)(${STRENGTH_UNIT_SRC})$`);

  for (const tok of tokens) {
    if (tok === '완통' || tok === '완통수') { wantQty = true; continue; }

    if (wantQty) {
      const v = parseNumberExpr(tok);
      if (isIntegerNumber(v)) { qty = v; qtyUnit = '통'; wantQty = false; continue; }
      wantQty = false;
    }

    // 단독 발음 조각(티 · 씨 · 알 · 밀리 …)은 이름에 남기지 않습니다.
    if (NOISE_TOKENS.has(tok)) continue;

    // 1) 수량 토큰: 육통 · 6통 · 두병 · 한박스 · 세개 …
    const qm = tok.match(qtyRe);
    if (qm) {
      const v = parseNumberExpr(qm[1]);
      if (isIntegerNumber(v)) {
        qty = v;
        qtyUnit = qm[2];
        continue;
      }
    }

    // 2) 규격 토큰: 삼십정 · 구십정 · 오백정 · 90캡슐 · 30T …
    const sm = tok.match(specRe);
    if (sm) {
      const v = parseNumberExpr(sm[1]);
      if (isIntegerNumber(v)) {
        spec = `${v}${normalizeSpecUnit(sm[2])}`;
        continue;
      }
    }

    // 3) 함량 단위가 붙은 강도: 10/5밀리그램 · 10밀리그램 · 5mg · 0.4g …
    const stm = tok.match(strengthRe);
    if (stm) {
      const v = parseNumberExpr(stm[1]);
      if (typeof v === 'number' || (typeof v === 'string' && v.includes('/'))) {
        strength = `${v}${normalizeStrengthUnit(stm[2])}`;
        continue;
      }
    }

    // 4) 단위 없는 수사/숫자: 십에오(→10/5) · 10/5 · 30(→나중에 수량/강도로)
    const nv = parseNumberExpr(tok);
    if (typeof nv === 'string' && nv.includes('/')) { strength = nv; continue; }
    if (isIntegerNumber(nv)) { bareInts.push(nv); continue; }

    nameTokens.push(tok);
  }

  // 단위 없이 말한 숫자: 마지막 숫자는 완통 수, 앞의 숫자는 함량으로
  if (qty === null) {
    if (bareInts.length) {
      qty = bareInts.pop();
      if (!strength && bareInts.length) strength = String(bareInts[bareInts.length - 1]);
    } else {
      qty = 1;
    }
  } else if (bareInts.length && !strength) {
    strength = String(bareInts[bareInts.length - 1]);
  }

  const name = toKoreanAbbrev(nameTokens.join(' ').trim());
  if (!name) return null;
  return {
    raw,
    name,
    strength: String(strength || '').trim().toLowerCase(),
    spec,
    qty: Math.max(0, Math.min(999, qty)),
    unit: qtyUnit || '통',
  };
}

/**
 * 전체 받아쓰기 텍스트 → { items:[…], ignored:[…] }
 */
export function parseVoiceText(text) {
  const segments = splitVoiceSegments(text);
  const items = [];
  const ignored = [];
  for (const seg of segments) {
    const it = parseVoiceSegment(seg);
    if (it) items.push(it);
    else ignored.push(seg);
  }
  return { items, ignored };
}
