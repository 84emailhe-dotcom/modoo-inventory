// ============================================================
// 모두의 재고장 v2.7.1 — 바코드 파싱 도우미 (API 비용 0)
// ------------------------------------------------------------
// 지원 원문 형식
//   · EAN-13 (표준코드 880…)        : "8800500000317"
//   · UPC-A 12자리                  : "880050000031" → 앞 12자리 + 검증숫자 계산
//   · GS1-128 (01)GTIN-14 …         : "(01)08800500000317(17)261231(10)LOT"
//   · 2D(Data Matrix/QR) GS1 원문  : "]C1010880050000031710261231…" / "0108800500000317…"
//   · 보험코드 9자리(수동 입력)      : "640006960"
// v2.7.1: 파싱한 13자리 표준코드(880…)는 js/drugs.js 의 findDrugByBarcode 가
//   data/gtin_map.json(표준코드 → 보험코드·포장규격, 2,355개 EAN)을 1순위로 조회해
//   우리 사입 2,311품목 중 2,305품목(99.7%)을 정확한 품명·규격까지 연결합니다.
//   (기존 'gtin:880…' 571품목 색인은 그대로 유지)
// ============================================================

/** EAN-13 첫 12자리로 13번째 검증숫자 계산 */
export function ean13CheckDigit(first12) {
  const s = String(first12 || '').replace(/\D/g, '');
  if (s.length !== 12) return null;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(s[i]) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

export function isValidEan13(code) {
  const s = String(code || '');
  if (!/^\d{13}$/.test(s)) return false;
  return ean13CheckDigit(s.slice(0, 12)) === s[12];
}

export function isValidGtin14(code) {
  const s = String(code || '');
  if (!/^\d{14}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(s[i]) * (i % 2 === 0 ? 3 : 1);
  return String((10 - (sum % 10)) % 10) === s[13];
}

/** GTIN-14 → EAN-13 (선행 지시숫자가 0일 때만 EAN-13 표준코드) */
export function gtin14ToEan13(g14) {
  const s = String(g14 || '');
  if (!/^\d{14}$/.test(s)) return null;
  if (s[0] === '0') return s.slice(1);
  return null;
}

function finishGtin14(g14, raw) {
  const ean13 = gtin14ToEan13(g14);
  return {
    kind: 'gtin14',
    code: g14,
    gtin14: g14,
    gtin13: ean13,
    digits: g14,
    valid: isValidGtin14(g14),
    raw: String(raw),
  };
}

/**
 * 바코드 원문 → { kind, code, digits, gtin13, gtin14?, valid, raw }
 *   kind: 'gtin14' | 'ean13' | 'ean8' | 'insurance' | 'text'
 * 숫자가 아니거나 알 수 없는 코드면 null 대신 kind:'text' 로 돌려줍니다.
 */
export function parseBarcode(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) return null;

  // 1) GS1 괄호 표기: (01)08800500000317…
  const ai = text.match(/\(01\)\s*(\d{14})/);
  if (ai) return finishGtin14(ai[1], raw);

  // 2) 심볼로지 식별자(]C1 · ]Q3 · ]d2 …) 제거, FNC1/GS·RS 제어문자 제거
  text = text.replace(/^\][A-Za-z]\d/, '');
  const compact = text.replace(/[\u001d\u001e\u001f]/g, '').replace(/\s+/g, '');

  // 3) GS1 원문(괄호 없이 01 + GTIN-14): "0108800500000317…"
  const m01 = compact.match(/^01(\d{14})/);
  if (m01) return finishGtin14(m01[1], raw);

  if (/^\d+$/.test(compact)) {
    if (compact.length === 14) return finishGtin14(compact, raw);
    if (compact.length === 13) {
      return {
        kind: 'ean13', code: compact, gtin13: compact, digits: compact,
        valid: isValidEan13(compact), raw: String(raw),
      };
    }
    if (compact.length === 12) {
      // UPC-A 12자리 → 앞에 0을 붙인 EAN-13 과 같은 코드 (검증숫자는 이미 들어 있음)
      const e13 = '0' + compact;
      return {
        kind: 'ean13', code: e13, gtin13: e13, digits: e13,
        valid: isValidEan13(e13), raw: String(raw), upca: true,
      };
    }
    if (compact.length === 9) {
      return {
        kind: 'insurance', code: compact, gtin13: null, digits: compact,
        valid: true, raw: String(raw),
      };
    }
    if (compact.length === 8) {
      return {
        kind: 'ean8', code: compact, gtin13: null, digits: compact,
        valid: true, raw: String(raw),
      };
    }
  }

  // 4) QR에 들어 있는 글자·URL 등 — 바코드 숫자가 아님
  return {
    kind: 'text', code: compact, gtin13: null, digits: compact,
    valid: false, raw: String(raw),
  };
}
