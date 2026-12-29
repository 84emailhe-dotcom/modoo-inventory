// ============================================================
// 모두의 재고장 v2.9 — 정밀 AI 알약 카운터
//   모델: Kaggle YOLO11s FP16 (alexanderyyy/yolo11s-pills-detection-832x832, 19.06MB)
//   추론: 2×2 타일(타일마다 832 letterbox, 총 4회) · th=0.20 · NMS IoU 0.45
//         · 타일 경계 병합(경계 20px 내 걸친 검출끼리 중심 30px 이내 → 점수 높은 것만)
//   런타임: ONNX Runtime Web 1.31.1 WASM 단일 스레드 (서버비 0원 · COOP/COEP 불필요)
//   저장: Cache API `modoo-inventory-ai-v1` 에 지연 다운로드 + 영구 보관(두 번째부터 즉시·오프라인)
//   ※ 모델·WASM 은 sw.js install 프리캐시에 넣지 않습니다(첫 로딩이 멈추지 않게).
// ============================================================

export const AI_CACHE = 'modoo-inventory-ai-v1';
export const AI_MODEL_CREDIT = 'Pill AI: alexanderyyy/yolo11s-pills-detection-832x832 (Kaggle)';

const INPUT_SIZE = 832;
const TH = 0.20;
const IOU = 0.45;
const MAX_DET_PER_TILE = 1000;
const MAX_DET_MERGED = 2000;
const SEAM_BAND = 20;    // 타일 경계에서 20px 안에 걸친 검출
const SEAM_RADIUS = 30;  // 중심 30px 이내 중복
const TILE_NX = 2, TILE_NY = 2;
const N_ANCHORS = 14196; // output0 [1,5,14196]

const FILES = {
  ortJs: { name: 'ort.wasm.min.js', bytes: 53796, type: 'text/javascript' },
  mjs: { name: 'ort-wasm-simd-threaded.mjs', bytes: 24738, type: 'text/javascript' },
  wasm: { name: 'ort-wasm-simd-threaded.wasm', bytes: 14848852, type: 'application/wasm' },
  model: { name: 'yolo11s_pill_kaggle_832_fp16.onnx', bytes: 19060655, type: 'application/octet-stream' },
};
const TOTAL_BYTES = FILES.ortJs.bytes + FILES.mjs.bytes + FILES.wasm.bytes + FILES.model.bytes;

function aiUrl(file) {
  return new URL('../assets/ai/' + file.name, import.meta.url).href;
}

// ---------- Cache API 도우미 (AI 전용 캐시) ----------
async function cacheHit(url) {
  if (typeof caches === 'undefined') return null;
  try {
    const c = await caches.open(AI_CACHE);
    return (await c.match(url)) || null;
  } catch (_) {
    return null;
  }
}

async function cacheStore(url, buf, type) {
  if (typeof caches === 'undefined') return;
  try {
    const c = await caches.open(AI_CACHE);
    await c.put(url, new Response(buf.slice(0), {
      headers: { 'Content-Type': type, 'Content-Length': String(buf.byteLength) },
    }));
  } catch (_) { /* 저장 실패(용량 등)해도 이번 실행은 계속 */ }
}

function readResponseWithProgress(res, onChunk) {
  if (!res.body || !res.body.getReader) {
    return res.arrayBuffer().then((ab) => {
      const u8 = new Uint8Array(ab);
      onChunk && onChunk(u8.byteLength);
      return u8;
    });
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  return (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      onChunk && onChunk(value.length);
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const ch of chunks) { out.set(ch, off); off += ch.length; }
    return out;
  })();
}

/**
 * 파일 하나를 가져옵니다. AI 캐시에 있으면 즉시 반환(오프라인 OK), 없으면 진행률과 함께 받아 저장합니다.
 */
async function loadFile(key, onChunk) {
  const f = FILES[key];
  const url = aiUrl(f);
  const hit = await cacheHit(url);
  if (hit) {
    const buf = new Uint8Array(await hit.arrayBuffer());
    onChunk && onChunk(buf.byteLength);
    return { buf, cached: true, url };
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`AI 파일 ${f.name} HTTP ${res.status}`);
  const buf = await readResponseWithProgress(res, onChunk);
  if (buf.byteLength < 1024) throw new Error(`AI 파일 ${f.name} 비어 있음`);
  await cacheStore(url, buf, f.type);
  return { buf, cached: false, url };
}

// ---------- 상태(모듈 캐시): ORT 초기화 · 세션 ----------
let _ortPromise = null;    // { ort, session, modelMs, loadMs, wasmBuf, mjsUrl }
let _mjsUrl = null;

function loadOrtScript(text) {
  // 동적 <script> 로 실행 (전역 `ort` 생성). 이미 있으면 건너뜀.
  if (window.ort) return;
  const s = document.createElement('script');
  s.textContent = text;
  document.head.appendChild(s);
  if (!window.ort) throw new Error('ONNX Runtime 스크립트를 초기화하지 못했어요');
}

async function initOrt(onProgress) {
  const t0 = performance.now();
  let loaded = 0;
  let lastPct = -1;
  const tick = (n) => {
    loaded += n;
    if (!onProgress) return;
    const frac = Math.min(1, loaded / TOTAL_BYTES);
    // 다운로드가 끝난 파일은 percent 에 반영, 0.5% 단위로만 호출
    const step = Math.floor(frac * 200);
    if (step !== lastPct) {
      lastPct = step;
      onProgress({ phase: 'loading', percent: Math.floor(frac * 100), loaded, total: TOTAL_BYTES });
    }
  };

  const ortJs = await loadFile('ortJs', tick);
  const mjs = await loadFile('mjs', tick);
  loadOrtScript(new TextDecoder('utf-8').decode(ortJs.buf));
  const ort = window.ort;
  if (!ort || !ort.env || !ort.env.wasm) throw new Error('ONNX Runtime WASM 모듈이 없어요');

  ort.env.logLevel = 'error';
  ort.env.wasm.numThreads = 1;   // GitHub Pages(COOP/COEP 없음) 안전: 단일 스레드
  ort.env.wasm.proxy = false;

  const model = await loadFile('model', tick);
  const wasm = await loadFile('wasm', tick);

  if (!_mjsUrl) {
    _mjsUrl = URL.createObjectURL(new Blob([mjs.buf], { type: 'text/javascript' }));
  }
  // mjs 글루(Blob URL) + wasm 바이트를 직접 전달 → 추가 네트워크 요청 없음(오프라인 OK)
  ort.env.wasm.wasmPaths = { mjs: _mjsUrl };
  ort.env.wasm.wasmBinary = wasm.buf.buffer.slice(wasm.buf.byteOffset, wasm.buf.byteOffset + wasm.buf.byteLength);

  const tModel = performance.now();
  const session = await ort.InferenceSession.create(model.buf.buffer.slice(
    model.buf.byteOffset, model.buf.byteOffset + model.buf.byteLength), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  const loadMs = Math.round(performance.now() - t0);
  const modelMs = Math.round(performance.now() - tModel);
  if (onProgress) onProgress({ phase: 'loading', percent: 100, loaded: TOTAL_BYTES, total: TOTAL_BYTES });
  return { ort, session, loadMs, modelMs, wasmBytes: wasm.buf.byteLength, modelBytes: model.buf.byteLength,
           cachedAll: ortJs.cached && mjs.cached && model.cached && wasm.cached };
}

function ensureReady(onProgress) {
  if (!_ortPromise) {
    _ortPromise = initOrt(onProgress).catch((e) => { _ortPromise = null; throw e; });
  }
  return _ortPromise;
}

/** AI 캐시에 모든 파일이 준비돼 있는지(오프라인 실행 가능 여부) */
export async function getAiCacheStatus() {
  const out = {};
  let total = 0;
  for (const key of Object.keys(FILES)) {
    const hit = await cacheHit(aiUrl(FILES[key]));
    const n = hit ? (Number(hit.headers.get('content-length')) || FILES[key].bytes) : 0;
    out[key] = !!hit;
    total += n;
  }
  return { ready: Object.values(out).every(Boolean), files: out, bytes: total, totalBytes: TOTAL_BYTES };
}

// ---------- 이미지 전처리 · 후처리 ----------
export function isAiSupported() {
  return typeof WebAssembly !== 'undefined' && typeof fetch === 'function'
    && typeof Blob !== 'undefined' && typeof document !== 'undefined';
}

function tileBoxes(w, h) {
  const out = [];
  for (let ty = 0; ty < TILE_NY; ty++) {
    for (let tx = 0; tx < TILE_NX; tx++) {
      out.push([
        Math.round((tx * w) / TILE_NX), Math.round((ty * h) / TILE_NY),
        Math.round(((tx + 1) * w) / TILE_NX), Math.round(((ty + 1) * h) / TILE_NY),
      ]);
    }
  }
  return out;
}

function letterboxParams(w, h, size = INPUT_SIZE) {
  const r = Math.min(size / w, size / h);
  const nw = Math.round(w * r), nh = Math.round(h * r);
  const dw = (size - nw) / 2, dh = (size - nh) / 2;
  return { r, nw, nh, left: Math.round(dw - 0.1), top: Math.round(dh - 0.1) };
}

// 타일을 832 letterbox 캔버스에 그려 RGB /255 → NCHW Float32Array 로 채웁니다.
function fillTensorFromTile(ctx, img, x0, y0, tw, th, tensor) {
  const { r, nw, nh, left, top } = letterboxParams(tw, th, INPUT_SIZE);
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, x0, y0, tw, th, left, top, nw, nh);
  const data = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
  const plane = INPUT_SIZE * INPUT_SIZE;
  const inv = 1 / 255;
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    tensor[i] = data[p] * inv;
    tensor[plane + i] = data[p + 1] * inv;
    tensor[2 * plane + i] = data[p + 2] * inv;
  }
  return { r, left, top };
}

function nmsIndices(boxes, scores, iouThr, maxDet) {
  const n = scores.length;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => scores[b] - scores[a]);
  const keep = [];
  const sup = new Uint8Array(n);
  for (let oi = 0; oi < n && keep.length < maxDet; oi++) {
    const i = order[oi];
    if (sup[i]) continue;
    keep.push(i);
    const ax1 = boxes[i][0], ay1 = boxes[i][1], ax2 = boxes[i][2], ay2 = boxes[i][3];
    const areaI = Math.max(0, ax2 - ax1) * Math.max(0, ay2 - ay1);
    for (let oj = oi + 1; oj < n; oj++) {
      const j = order[oj];
      if (sup[j]) continue;
      const bx1 = boxes[j][0], by1 = boxes[j][1], bx2 = boxes[j][2], by2 = boxes[j][3];
      const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
      const iy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
      const inter = ix * iy;
      const areaJ = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1);
      const iou = inter / Math.max(areaI + areaJ - inter, 1e-9);
      if (iou > iouThr) sup[j] = 1;
    }
  }
  return keep;
}

/** raw [5×14196] (cx,cy,w,h,score in 832-letterbox px) → 타일 원본 좌표 검출 목록 */
function postprocessTile(raw, r, left, top, tileW, tileH, th = TH, iouThr = IOU) {
  const N = N_ANCHORS;
  const boxes = [], scores = [];
  for (let j = 0; j < N; j++) {
    const sc = raw[4 * N + j];
    if (sc < th) continue;
    const cx = raw[j], cy = raw[N + j], bw = raw[2 * N + j], bh = raw[3 * N + j];
    boxes.push([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2]);
    scores.push(sc);
  }
  if (!scores.length) return [];
  const keep = nmsIndices(boxes, scores, iouThr, MAX_DET_PER_TILE);
  const dets = [];
  for (const k of keep) {
    const b = boxes[k];
    const x1 = Math.min(Math.max((b[0] - left) / r, 0), tileW);
    const x2 = Math.min(Math.max((b[2] - left) / r, 0), tileW);
    const y1 = Math.min(Math.max((b[1] - top) / r, 0), tileH);
    const y2 = Math.min(Math.max((b[3] - top) / r, 0), tileH);
    dets.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, x1, y1, x2, y2, score: scores[k] });
  }
  return dets;
}

/** 타일 4개 검출 병합 → 전체 NMS IoU 0.45 → 타일 경계(±20px) 중복(중심 30px) 제거 */
export function mergeTileDets(allDets, w, h) {
  let dets = allDets.slice();
  if (dets.length) {
    const boxes = dets.map((d) => [d.x1, d.y1, d.x2, d.y2]);
    const scores = dets.map((d) => d.score);
    const keep = nmsIndices(boxes, scores, IOU, MAX_DET_MERGED);
    const set = new Set(keep);
    dets = dets.filter((_, i) => set.has(i));
  }
  // 점수 높은 순으로 훑으며 경계에 걸친 중복 제거
  dets.sort((a, b) => b.score - a.score);
  const sx = w / TILE_NX, sy = h / TILE_NY;
  const nearSeam = (d) => (d.x1 < sx + SEAM_BAND && d.x2 > sx - SEAM_BAND)
    || (d.y1 < sy + SEAM_BAND && d.y2 > sy - SEAM_BAND);
  const kept = [];
  let removed = 0;
  for (const d of dets) {
    let dup = false;
    if (nearSeam(d)) {
      for (const k of kept) {
        if (!nearSeam(k)) continue;
        const dx = d.x - k.x, dy = d.y - k.y;
        if (Math.hypot(dx, dy) <= SEAM_RADIUS) { dup = true; break; }
      }
    }
    if (dup) { removed++; continue; }
    kept.push(d);
  }
  return { dets: kept, seamRemoved: removed };
}

/**
 * 정밀 AI 로 알약을 셉니다.
 * @param {HTMLImageElement|HTMLCanvasElement|ImageBitmap} image
 * @param {{onProgress?:(p:object)=>void, onTile?:(i:number,total:number)=>void}} opts
 * @returns {Promise<{dots:Array<{x:number,y:number,r:number,kind:string}>, width:number, height:number,
 *   mode:string, engine:string, ms:number, totalMs:number, loadMs:number, debug:object}>}
 */
export async function analyzePillsAI(image, opts = {}) {
  if (!isAiSupported()) throw new Error('이 브라우저에서는 정밀 AI를 쓸 수 없어요');
  const tAll = performance.now();
  const onProgress = opts.onProgress || null;
  const ready = await ensureReady(onProgress);
  const { ort, session, loadMs } = ready;

  const origW = image.naturalWidth || image.videoWidth || image.width;
  const origH = image.naturalHeight || image.videoHeight || image.height;
  if (!origW || !origH) throw new Error('사진 크기를 읽지 못했어요');

  const t0 = performance.now();
  const canvas = document.createElement('canvas');
  canvas.width = INPUT_SIZE; canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const tensor = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
  const tiles = tileBoxes(origW, origH);
  const allDets = [];
  const perTile = [];

  for (let ti = 0; ti < tiles.length; ti++) {
    if (opts.onTile) opts.onTile(ti + 1, tiles.length);
    // 화면에 진행 단계를 그릴 틈을 줍니다
    await new Promise((res) => setTimeout(res, 0));
    const [x0, y0, x1, y1] = tiles[ti];
    const tw = x1 - x0, th = y1 - y0;
    const { r, left, top } = fillTensorFromTile(ctx, image, x0, y0, tw, th, tensor);
    const input = new ort.Tensor('float32', tensor, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const out = await session.run({ images: input });
    const first = out.output0 || out[session.outputNames[0]] || Object.values(out)[0];
    const raw = first.data;
    const dets = postprocessTile(raw, r, left, top, tw, th, TH, IOU);
    for (const d of dets) { d.x += x0; d.y += y0; d.x1 += x0; d.x2 += x0; d.y1 += y0; d.y2 += y0; }
    perTile.push(dets.length);
    for (const d of dets) allDets.push(d);
  }

  const { dets, seamRemoved } = mergeTileDets(allDets, origW, origH);
  // 점(dot) 만들기 — 알약 상자 크기에서 반지름 추정
  const dots = dets.map((d) => {
    const bw = Math.max(1, d.x2 - d.x1), bh = Math.max(1, d.y2 - d.y1);
    return { x: d.x, y: d.y, r: Math.max(8, Math.min(40, Math.min(bw, bh) / 2)), kind: 'ai' };
  });
  const ms = Math.round(performance.now() - t0);
  return {
    dots, width: origW, height: origH,
    workW: origW, workH: origH,
    mode: 'ai', engine: 'ai',
    roi: { x: 0, y: 0, w: origW, h: origH, found: true },
    ms, loadMs, totalMs: Math.round(performance.now() - tAll),
    debug: {
      threshold: TH, iou: IOU, tiling: '2x2', tiles: tiles.length,
      perTile, rawDets: allDets.length, seamRemoved,
      modelReady: { cachedAll: ready.cachedAll, modelBytes: ready.modelBytes, wasmBytes: ready.wasmBytes, modelMs: ready.modelMs },
    },
  };
}

/** 테스트·진단용: 모델 세션을 미리 준비(진행률 콜백) */
export async function preloadAi(onProgress) {
  const r = await ensureReady(onProgress);
  return { loadMs: r.loadMs, cachedAll: r.cachedAll, modelBytes: r.modelBytes, wasmBytes: r.wasmBytes };
}
