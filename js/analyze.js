// ============================================================
// 모두의 재고장 — 약장 사진 자동 인식 (Supabase Edge Function `hyper-handler` 호출)
//  · 사진(base64 JPEG data URL)을 Edge Function 으로 보내 Gemini Vision 결과를 받아 옵니다.
//  · Gemini API 키는 서버 Secret 에만 있고, 프런트는 약국 코드 헤더만 붙입니다.
// ============================================================
import { INVENTORY_CONFIG } from './config.js';
import { getAccessCode, isConfigured } from './store.js';

const CFG = INVENTORY_CONFIG || {};
const SUPABASE_URL = String(CFG.supabaseUrl || '').trim().replace(/\/+$/, '');
const PUBLISHABLE_KEY = String(CFG.publishableKey || '').trim();
const FN_NAME = String(CFG.analyzeFunction || 'hyper-handler').replace(/[^a-zA-Z0-9_-]/g, '') || 'hyper-handler';

export function analyzeEndpoint() {
  const custom = String(CFG.analyzeUrl || '').trim();
  if (custom) return custom;
  if (!SUPABASE_URL) return '';
  return `${SUPABASE_URL}/functions/v1/${FN_NAME}`;
}

/** 자동 인식이 켜져 있는지 = 공용 설정 완료 + 약국 코드 입력됨 */
export function isAnalyzeReady() {
  return isConfigured() && !!getAccessCode();
}

function makeError(message, code) {
  const e = new Error(message);
  e.code = code || 'error';
  return e;
}

// 자동 인식이 아직 꺼져 있을 때의 안내 문구
//  · 서버 설정은 됐고 약국 코드만 없으면 → 코드를 넣으면 켜진다고 안내
//  · 서버 설정 자체가 비어 있으면 → 기존 문구 유지
function notReadyMessage() {
  return isConfigured()
    ? '재고장 기록 탭에서 약국 코드를 넣으면 켜져요'
    : '설정 후 자동 인식 가능 (지금은 직접 검색 추가)';
}

const STATUS_MESSAGES = {
  400: '사진을 읽지 못했어요. 약장 사진을 다시 찍어 주세요.',
  401: '약국 코드가 맞지 않아요. 기록 탭의 공용 연결에서 코드를 확인해 주세요.',
  403: '약국 코드가 맞지 않아요. 기록 탭의 공용 연결에서 코드를 확인해 주세요.',
  404: '자동 인식 기능이 아직 배포되지 않았어요 (Edge Function hyper-handler).',
  413: '사진이 너무 커요. 약장 사진을 조금 더 작게 보내 주세요.',
  415: '사진(JPEG·PNG)만 보낼 수 있어요.',
  429: '지금은 자동 인식 사용량 한도에 걸렸어요. 잠시 후 다시 시도해 주세요.',
  500: '자동 인식 중 문제가 생겼어요. 잠시 후 다시 시도해 주세요.',
  502: '자동 인식 서버가 잠시 바빠요. 조금 뒤에 다시 시도해 주세요.',
  504: '사진을 읽는 데 시간이 오래 걸려요. 잠시 후 다시 시도해 주세요.',
};

/**
 * 약장 사진 한 장을 자동 인식합니다.
 * @param {{ image: string, area?: string }} opts  image = data:image/jpeg;base64,... 또는 순수 base64
 * @returns {Promise<{ ok: true, model: string, items: Array<object> }>}
 */
export async function analyzeShelfPhoto({ image, area } = {}) {
  if (!isAnalyzeReady()) {
    throw makeError(notReadyMessage(), 'not-ready');
  }
  const endpoint = analyzeEndpoint();
  if (!endpoint) throw makeError(notReadyMessage(), 'not-ready');
  if (!image) throw makeError('사진이 비어 있어요. 약장 사진을 먼저 찍어 주세요.', 'no-image');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: PUBLISHABLE_KEY,
        'x-inventory-code': getAccessCode(),
      },
      body: JSON.stringify({ image, area: area || '' }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      throw makeError('사진을 읽는 데 시간이 오래 걸려요. 잠시 후 다시 시도해 주세요.', 'timeout');
    }
    throw makeError('인터넷 연결을 확인해 주세요. (자동 인식 서버에 닿지 않았어요)', 'offline');
  }
  clearTimeout(timer);

  let data = null;
  try { data = await res.json(); } catch (_) { data = null; }

  if (!res.ok || !data || data.ok === false) {
    const msg = (data && data.message)
      || (res.status === 503 ? notReadyMessage() : STATUS_MESSAGES[res.status])
      || `자동 인식을 하지 못했어요 (${res.status}). 잠시 후 다시 시도해 주세요.`;
    throw makeError(msg, (data && data.error) || `http-${res.status}`);
  }
  const items = Array.isArray(data.items) ? data.items : [];
  return { ok: true, model: data.model || '', items };
}
