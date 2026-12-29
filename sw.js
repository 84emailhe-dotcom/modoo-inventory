// 모두의 재고장 — 서비스 워커 (앱 껍데기 오프라인 캐시)
// 약품 목록(data/drug_master_light.json · data/pharmacy_drugs.json · data/gtin_map.json)과 설정(js/config.js)은
// 네트워크 우선으로 새로 받고, 실패하면 캐시 사용.
// v2.9: 정밀 AI 자산(assets/ai/ 약 34MB)은 install 프리캐시에서 제외하고,
//       알약 카운터를 처음 실행할 때 js/ai_counter.js 가 캐시 `modoo-inventory-ai-v1` 에 지연 저장합니다.
// v2.9.1: 공용 연결 🟢↔🔴 깜빡임 근본 수정 (PATCH 에서 kind 제외 · 항목별 오류 격리/백오프/코드 재확인) · 캐시 v16
const CACHE = 'modoo-inventory-v16';
const AI_CACHE = 'modoo-inventory-ai-v1';

const PRECACHE = [
  './',
  './index.html',
  './css/styles.css',
  './js/app.js',
  './js/ai_counter.js',
  './js/analyze.js',
  './js/barcode.js',
  './js/config.js',
  './js/counter.js',
  './js/exif.js',
  './js/drugs.js',
  './js/store.js',
  './js/voice_parse.js',
  './manifest.webmanifest',
  './data/pharmacy_drugs.json',
  './data/gtin_map.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
];

const DRUG_DATA = 'data/drug_master_light.json';
const PHARMACY_DATA = 'data/pharmacy_drugs.json';
const GTIN_MAP = 'data/gtin_map.json';
const CONFIG_JS = 'js/config.js';

self.addEventListener('install', (ev) => {
  ev.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys()
      // 이 앱 전용 주소(/modoo-inventory/)의 캐시 중 modoo-inventory-* 접두 캐시만 정리합니다.
      // 다른 앱(모두의 카세트 등)의 캐시는 건드리지 않습니다.
      // v2.9: 정밀 AI 모델 캐시(modoo-inventory-ai-v1)는 앱 캐시 버전이 올라가도 유지합니다.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('modoo-inventory-') && k !== CACHE && k !== AI_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 네트워크 우선(성공하면 캐시 갱신, 실패하면 캐시)
function networkFirst(req) {
  return fetch(req)
    .then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    })
    .catch(() => caches.match(req));
}

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 다른 출처(Supabase REST · Edge Function)는 서비스 워커가 가로채지 않습니다.
  if (url.origin !== self.location.origin) return;
  // v2.9: 정밀 AI 자산(assets/ai/)은 js/ai_counter.js 가 Cache API `modoo-inventory-ai-v1` 로 직접 관리합니다.
  if (url.pathname.includes('/assets/ai/')) return;

  // 약품 목록 · 설정 파일: 네트워크 먼저, 실패하면 캐시
  if (url.pathname.endsWith(DRUG_DATA) || url.pathname.endsWith(PHARMACY_DATA) || url.pathname.endsWith(GTIN_MAP) || url.pathname.endsWith(CONFIG_JS)) {
    ev.respondWith(networkFirst(req));
    return;
  }

  // 나머지: 캐시 먼저, 없으면 네트워크
  ev.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match('./index.html'));
    })
  );
});
