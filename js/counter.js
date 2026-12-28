// ============================================================
// 모두의 재고장 — 알약 카운터 (100% 브라우저 Canvas, 서버·API 비용 0)
//  · 유색 정제(노란 장방형 등): 색(채도) 분리 + 덩어리 면적/클러스터 분할
//  · 흰 원형 정제: 기울기 방향 원형 허프(Hough) 투표 + 링 검증
// 결과 점(dots)은 원본 사진 픽셀 좌표로 돌려줍니다.
// ============================================================

const MAX_DIM = 1024;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Otsu 임계값 (256 히스토그램) ----------
function otsuThreshold(hist, total) {
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumB = 0, wB = 0, best = -1, bestIdx = 0;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; bestIdx = i; }
  }
  return bestIdx + 0.5;
}

function histogramPercentile(hist, total, p) {
  const target = total * p;
  let cum = 0;
  for (let i = 0; i < 256; i++) {
    cum += hist[i];
    if (cum >= target) return i;
  }
  return 255;
}

// ---------- 이진 형태 연산 ----------
const CROSS3 = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
const DISK5 = (() => {
  const o = [];
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (dx * dx + dy * dy <= 4) o.push([dx, dy]);
  }
  return o;
})();

function morph(mask, w, h, offsets, mode /* 'erode' | 'dilate' */) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hit = mode === 'erode' ? 1 : 0;
      for (let k = 0; k < offsets.length; k++) {
        const nx = x + offsets[k][0], ny = y + offsets[k][1];
        const v = (nx >= 0 && nx < w && ny >= 0 && ny < h) ? mask[ny * w + nx] : 0;
        if (mode === 'dilate') { if (v) { hit = 1; break; } }
        else { if (!v) { hit = 0; break; } }
      }
      out[y * w + x] = hit;
    }
  }
  return out;
}

// ---------- 8-연결 요소 라벨링 (픽셀 목록 포함) ----------
function connectedComponents(mask, w, h, minArea) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comps = [];
  for (let start = 0; start < n; start++) {
    if (!mask[start] || seen[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    const pix = [];
    let minX = w, maxX = 0, minY = h, maxY = 0, sumX = 0, sumY = 0;
    while (sp > 0) {
      const p = stack[--sp];
      pix.push(p);
      const x = p % w, y = (p / w) | 0;
      sumX += x; sumY += y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const q = ny * w + nx;
          if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
    }
    const area = pix.length;
    if (area >= minArea) {
      comps.push({
        area, pix,
        cx: sumX / area, cy: sumY / area,
        minX, maxX, minY, maxY,
        bw: maxX - minX + 1, bh: maxY - minY + 1,
      });
    }
  }
  return comps;
}

// ---------- k-means 로 붙어 있는 알약 덩어리 나누기 ----------
function kmeansSplit(pix, k, w) {
  const n = pix.length;
  const xs = new Float32Array(n), ys = new Float32Array(n);
  for (let i = 0; i < n; i++) { xs[i] = pix[i] % w; ys[i] = (pix[i] / w) | 0; }
  let bestCenters = null, bestInertia = Infinity;
  const restarts = Math.min(4, Math.max(2, k));
  for (let run = 0; run < restarts; run++) {
    const rnd = mulberry32(1234567 + run * 7919 + k * 131 + n);
    // k-means++ 초기화
    const cx = new Float32Array(k), cy = new Float32Array(k);
    let first = Math.floor(rnd() * n);
    cx[0] = xs[first]; cy[0] = ys[first];
    const d2 = new Float32Array(n).fill(Infinity);
    for (let c = 1; c < k; c++) {
      let total = 0;
      for (let i = 0; i < n; i++) {
        const dx = xs[i] - cx[c - 1], dy = ys[i] - cy[c - 1];
        const d = dx * dx + dy * dy;
        if (d < d2[i]) d2[i] = d;
        total += d2[i];
      }
      let pick = 0;
      if (total > 0) {
        let r = rnd() * total, acc = 0;
        for (let i = 0; i < n; i++) { acc += d2[i]; if (acc >= r) { pick = i; break; } }
      } else {
        pick = Math.floor(rnd() * n);
      }
      cx[c] = xs[pick]; cy[c] = ys[pick];
    }
    // 반복
    const assign = new Int32Array(n);
    for (let iter = 0; iter < 25; iter++) {
      let moved = 0;
      for (let i = 0; i < n; i++) {
        let bi = 0, bd = Infinity;
        for (let c = 0; c < k; c++) {
          const dx = xs[i] - cx[c], dy = ys[i] - cy[c];
          const d = dx * dx + dy * dy;
          if (d < bd) { bd = d; bi = c; }
        }
        if (assign[i] !== bi) { assign[i] = bi; moved++; }
      }
      const sx = new Float64Array(k), sy = new Float64Array(k), cnt = new Int32Array(k);
      for (let i = 0; i < n; i++) { const c = assign[i]; sx[c] += xs[i]; sy[c] += ys[i]; cnt[c]++; }
      let shift = 0;
      for (let c = 0; c < k; c++) {
        if (cnt[c] > 0) {
          const nx = sx[c] / cnt[c], ny = sy[c] / cnt[c];
          shift += Math.abs(nx - cx[c]) + Math.abs(ny - cy[c]);
          cx[c] = nx; cy[c] = ny;
        } else {
          // 빈 클러스터는 가장 먼 점으로 재시작
          let far = 0, fd = -1;
          for (let i = 0; i < n; i++) {
            let mn = Infinity;
            for (let c2 = 0; c2 < k; c2++) {
              const dx = xs[i] - cx[c2], dy = ys[i] - cy[c2];
              const dd = dx * dx + dy * dy;
              if (dd < mn) mn = dd;
            }
            if (mn > fd) { fd = mn; far = i; }
          }
          cx[c] = xs[far]; cy[c] = ys[far];
        }
      }
      if (moved === 0 || shift < 0.5) break;
    }
    let inertia = 0;
    for (let i = 0; i < n; i++) {
      let bd = Infinity;
      for (let c = 0; c < k; c++) {
        const dx = xs[i] - cx[c], dy = ys[i] - cy[c];
        const d = dx * dx + dy * dy;
        if (d < bd) bd = d;
      }
      inertia += bd;
    }
    if (inertia < bestInertia) {
      bestInertia = inertia;
      bestCenters = [];
      for (let c = 0; c < k; c++) bestCenters.push([cx[c], cy[c]]);
    }
  }
  return bestCenters;
}

// ---------- 1) 트레이(흰 종이 깔개) 영역 자동 인식 ----------
function findTrayROI(workCanvas, wW, wH) {
  const smallW = Math.min(256, wW);
  const scale = smallW / wW;
  const sw = Math.max(16, Math.round(wW * scale));
  const sh = Math.max(16, Math.round(wH * scale));
  const sc = makeCanvas(sw, sh);
  const sctx = sc.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(workCanvas, 0, 0, sw, sh);
  const sd = sctx.getImageData(0, 0, sw, sh).data;

  // 밝고 채도 낮은 "종이 깔개" 후보 픽셀
  const mask = new Uint8Array(sw * sh);
  const mx = Math.floor(sw * 0.08), my = Math.floor(sh * 0.08);
  for (let y = my; y < sh - my; y++) {
    for (let x = mx; x < sw - mx; x++) {
      const i = (y * sw + x) * 4;
      const r = sd[i], g = sd[i + 1], b = sd[i + 2];
      const v = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const s = v === 0 ? 0 : (255 * (v - mn)) / v;
      if (v > 105 && s < 110) mask[y * sw + x] = 1;
    }
  }
  // close (팽창 → 침식) 로 알약 틈을 메움
  const kr = Math.max(1, Math.round((12.5 * sw) / 1536));
  const offs = [];
  for (let dy = -kr; dy <= kr; dy++) for (let dx = -kr; dx <= kr; dx++) offs.push([dx, dy]);
  let m = morph(mask, sw, sh, offs, 'dilate');
  m = morph(m, sw, sh, offs, 'erode');

  const n = sw * sh;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  let best = null;
  for (let start = 0; start < n; start++) {
    if (!m[start] || seen[start]) continue;
    let sp = 0; stack[sp++] = start; seen[start] = 1;
    let area = 0, minX = sw, maxX = 0, minY = sh, maxY = 0;
    while (sp > 0) {
      const p = stack[--sp]; area++;
      const x = p % sw, y = (p / sw) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0) { const q = p - 1; if (m[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (x < sw - 1) { const q = p + 1; if (m[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - sw; if (m[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (y < sh - 1) { const q = p + sw; if (m[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
    }
    if (!best || area > best.area) best = { area, minX, maxX, minY, maxY };
  }
  // 가장 큰 영역이 없거나 이상하면 가운데 영역으로 대체
  if (!best || best.area < sw * sh * 0.05) {
    return { x: Math.round(wW * 0.1), y: Math.round(wH * 0.1), w: Math.round(wW * 0.8), h: Math.round(wH * 0.8), found: false };
  }
  const k = wW / sw;
  let x = Math.round(best.minX * k), y = Math.round(best.minY * k);
  let bw = Math.round((best.maxX + 1) * k) - x, bh = Math.round((best.maxY + 1) * k) - y;
  const padX = Math.round(bw * 0.013), padY = Math.round(bh * 0.013);
  x += padX; y += padY; bw -= padX * 2; bh -= padY * 2;
  if (bw < 20 || bh < 20) {
    return { x: Math.round(wW * 0.1), y: Math.round(wH * 0.1), w: Math.round(wW * 0.8), h: Math.round(wH * 0.8), found: false };
  }
  return { x, y, w: bw, h: bh, found: true };
}

// ---------- 2) 유색 알약 감지 (채도 분리 + 면적/클러스터 분할) ----------
function detectColored(chroma, rw, rh) {
  const n = rw * rh;
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) hist[chroma[i]]++;
  const thr = otsuThreshold(hist, n);
  let above = 0;
  for (let i = 0; i < n; i++) if (chroma[i] > thr) above++;
  const frac = above / n;
  if (thr < 28 || frac < 0.003 || frac > 0.45) {
    return { used: false, dots: [], singleArea: 0, thr };
  }
  const t = Math.max(28, Math.round(thr * 0.88));
  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = chroma[i] > t ? 1 : 0;
  // open 3x3 → close 5x5
  mask = morph(mask, rw, rh, CROSS3, 'erode');
  mask = morph(mask, rw, rh, CROSS3, 'dilate');
  mask = morph(mask, rw, rh, DISK5, 'dilate');
  mask = morph(mask, rw, rh, DISK5, 'erode');

  const comps = connectedComponents(mask, rw, rh, 20);
  if (comps.length < 2) return { used: false, dots: [], singleArea: 0, thr };
  const areas = comps.map(c => c.area).sort((a, b) => a - b);
  // 단일 알약 면적 추정: 하위 35% 지점 (대부분 낱개로 떨어진 알약)
  const single = areas[Math.min(areas.length - 1, Math.floor(areas.length * 0.35))];
  if (single < 15) return { used: false, dots: [], singleArea: 0, thr };

  const dots = [];
  for (const c of comps) {
    if (c.area < single * 0.4) continue;
    const est = Math.max(1, Math.round(c.area / single));
    if (est === 1) {
      dots.push({ x: c.cx, y: c.cy, kind: 'color' });
    } else {
      const centers = kmeansSplit(c.pix, est, rw);
      for (const [px, py] of centers) dots.push({ x: px, y: py, kind: 'color' });
    }
  }
  const radius = Math.sqrt(single / Math.PI);
  for (const d of dots) d.r = radius;
  return { used: true, dots, singleArea: single, thr: t, mask };
}

// ---------- 3) 흰 원형 알약 감지 (기울기 방향 원형 허프 투표) ----------
function detectWhite(gray, rw, rh, chroma, colorInfo) {
  const n = rw * rh;
  // 배경 조명(저주파) 추정: 적분 영상 박스 블러
  const integral = new Float64Array((rw + 1) * (rh + 1));
  for (let y = 0; y < rh; y++) {
    let rowSum = 0;
    for (let x = 0; x < rw; x++) {
      rowSum += gray[y * rw + x];
      integral[(y + 1) * (rw + 1) + (x + 1)] = integral[y * (rw + 1) + (x + 1)] + rowSum;
    }
  }
  const R = Math.max(8, Math.round(rw * 0.06));
  const norm = new Float32Array(n);
  for (let y = 0; y < rh; y++) {
    const y0 = Math.max(0, y - R), y1 = Math.min(rh - 1, y + R);
    for (let x = 0; x < rw; x++) {
      const x0 = Math.max(0, x - R), x1 = Math.min(rw - 1, x + R);
      const s = integral[(y1 + 1) * (rw + 1) + (x1 + 1)] - integral[y0 * (rw + 1) + (x1 + 1)]
        - integral[(y1 + 1) * (rw + 1) + x0] + integral[y0 * (rw + 1) + x0];
      const bg = s / ((x1 - x0 + 1) * (y1 - y0 + 1));
      norm[y * rw + x] = clamp(gray[y * rw + x] - bg + 128, 0, 255);
    }
  }
  // 3x3 이항 블러 [1,2,1]/4
  const tmp = new Float32Array(n), bl = new Float32Array(n);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      const l = norm[x > 0 ? i - 1 : i], r = norm[x < rw - 1 ? i + 1 : i];
      tmp[i] = (l + 2 * norm[i] + r) * 0.25;
    }
  }
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      const u = tmp[y > 0 ? i - rw : i], d = tmp[y < rh - 1 ? i + rw : i];
      bl[i] = (u + 2 * tmp[i] + d) * 0.25;
    }
  }
  // Sobel
  const gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n);
  const hist = new Int32Array(256);
  let histTotal = 0;
  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      const i = y * rw + x;
      const tl = bl[i - rw - 1], tc = bl[i - rw], tr = bl[i - rw + 1];
      const ml = bl[i - 1], mr = bl[i + 1];
      const bl_ = bl[i + rw - 1], bc = bl[i + rw], br = bl[i + rw + 1];
      const sx = (tr + 2 * mr + br) - (tl + 2 * ml + bl_);
      const sy = (bl_ + 2 * bc + br) - (tl + 2 * tc + tr);
      gx[i] = sx; gy[i] = sy;
      const m = Math.sqrt(sx * sx + sy * sy);
      mag[i] = m;
      hist[m >= 255 ? 255 : m | 0]++;
      histTotal++;
    }
  }
  const p88 = histogramPercentile(hist, histTotal, 0.88);
  const edgeT = Math.max(p88, 22);

  const rmin = Math.max(4, Math.round(rw * 0.010));
  const rmax = Math.max(rmin + 3, Math.round(rw * 0.0205));

  // 가장자리 픽셀 수집 (ROI 테두리 제외)
  const margin = rmax + 2;
  const ex = [], ey = [], ec = [], es = [];
  for (let y = margin; y < rh - margin; y++) {
    for (let x = margin; x < rw - margin; x++) {
      const i = y * rw + x;
      if (mag[i] > edgeT) {
        ex.push(x); ey.push(y);
        ec.push(gx[i] / mag[i]); es.push(gy[i] / mag[i]);
      }
    }
  }
  const acc = new Float32Array(n);
  const nEdge = ex.length;
  for (let k = 0; k < nEdge; k++) {
    const x = ex[k], y = ey[k], c = ec[k], s = es[k];
    for (let r = rmin; r <= rmax; r++) {
      const ox = r * c, oy = r * s;
      const x1 = Math.round(x - ox), y1 = Math.round(y - oy);
      if (x1 >= 0 && x1 < rw && y1 >= 0 && y1 < rh) acc[y1 * rw + x1] += 1;
      const x2 = Math.round(x + ox), y2 = Math.round(y + oy);
      if (x2 >= 0 && x2 < rw && y2 >= 0 && y2 < rh) acc[y2 * rw + x2] += 1;
    }
  }
  // 누적기 가우시안 스무딩 (sigma 1.4)
  const sig = 1.4, rad = 5;
  const kern = new Float32Array(rad * 2 + 1);
  let ks = 0;
  for (let i = -rad; i <= rad; i++) { kern[i + rad] = Math.exp(-(i * i) / (2 * sig * sig)); ks += kern[i + rad]; }
  for (let i = 0; i < kern.length; i++) kern[i] /= ks;
  const accH = new Float32Array(n);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      let s = 0;
      for (let d = -rad; d <= rad; d++) {
        const xx = clamp(x + d, 0, rw - 1);
        s += acc[y * rw + xx] * kern[d + rad];
      }
      accH[y * rw + x] = s;
    }
  }
  const accB = new Float32Array(n);
  let maxAcc = 0;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      let s = 0;
      for (let d = -rad; d <= rad; d++) {
        const yy = clamp(y + d, 0, rh - 1);
        s += accH[yy * rw + x] * kern[d + rad];
      }
      accB[y * rw + x] = s;
      if (s > maxAcc) maxAcc = s;
    }
  }
  const thr = maxAcc * 0.35;
  const cand = [];
  for (let i = 0; i < n; i++) if (accB[i] > thr) cand.push(i);
  cand.sort((a, b) => accB[b] - accB[a]);

  const minDist = Math.round(rmin * 1.55) + 2;
  const rr = Math.round((rmin + rmax) / 2);
  const dots = [];
  const colorT = colorInfo && colorInfo.used ? colorInfo.thr : 999;
  const cosT = [], sinT = [];
  for (let a = 0; a < 12; a++) { const t = (a * Math.PI * 2) / 12; cosT.push(Math.cos(t)); sinT.push(Math.sin(t)); }

  for (let ci = 0; ci < cand.length; ci++) {
    const idx = cand[ci];
    const v = accB[idx];
    if (v < thr) continue;
    const px = idx % rw, py = (idx / rw) | 0;
    // 주변 억제
    const y0 = Math.max(0, py - minDist), y1 = Math.min(rh - 1, py + minDist);
    const x0 = Math.max(0, px - minDist), x1 = Math.min(rw - 1, px + minDist);
    for (let yy = y0; yy <= y1; yy++) {
      const dy = yy - py;
      const span = Math.floor(Math.sqrt(Math.max(0, minDist * minDist - dy * dy)));
      const xa = Math.max(0, px - span), xb = Math.min(rw - 1, px + span);
      for (let xx = xa; xx <= xb; xx++) accB[yy * rw + xx] = 0;
    }
    // 유색 알약 위/근처는 제외 (중복 방지)
    if (colorInfo && colorInfo.used) {
      if (chroma[idx] > colorT * 0.75) continue;
      let nearColor = false;
      for (const cd of colorInfo.dots) {
        const dx = cd.x - px, dy = cd.y - py;
        if (dx * dx + dy * dy < (rr * 1.5) * (rr * 1.5)) { nearColor = true; break; }
      }
      if (nearColor) continue;
    }
    // 링 검증: 테두리 기울기 + 안쪽 밝기
    let ringSum = 0, innerSum = 0, cnt = 0;
    for (let a = 0; a < 12; a++) {
      const xr = Math.round(px + rr * cosT[a]), yr = Math.round(py + rr * sinT[a]);
      if (xr >= 0 && xr < rw && yr >= 0 && yr < rh) { ringSum += mag[yr * rw + xr]; cnt++; }
      const xi = Math.round(px + 3 * cosT[a]), yi = Math.round(py + 3 * sinT[a]);
      if (xi >= 0 && xi < rw && yi >= 0 && yi < rh) innerSum += norm[yi * rw + xi];
    }
    if (cnt === 0) continue;
    if (ringSum / cnt < 9 || innerSum / 12 < 100) continue;
    // 주변 고리(annulus)에 유색 알약 색이 번지면 흰 알약이 아니라 유색 알약 사이 빈 틈 → 제외
    {
      const ro = Math.round(rr * 1.45), ri = Math.round(rr * 0.7);
      let cSum = 0, cCnt = 0, cHigh = 0;
      const yo0 = Math.max(0, py - ro), yo1 = Math.min(rh - 1, py + ro);
      const xo0 = Math.max(0, px - ro), xo1 = Math.min(rw - 1, px + ro);
      for (let yy = yo0; yy <= yo1; yy++) {
        const dy = yy - py;
        for (let xx = xo0; xx <= xo1; xx++) {
          const dx = xx - px;
          const d2 = dx * dx + dy * dy;
          if (d2 < ri * ri || d2 > ro * ro) continue;
          const cv = chroma[yy * rw + xx];
          cSum += cv; cCnt++;
          if (cv > 35) cHigh++;
        }
      }
      if (cCnt > 0 && (cSum / cCnt > 16 || cHigh / cCnt > 0.02)) continue;
    }
    dots.push({ x: px, y: py, r: rr, kind: 'white' });
  }
  return dots;
}

// ---------- 공개 API ----------
/**
 * @param {HTMLImageElement|HTMLCanvasElement|ImageBitmap} image
 * @param {{maxDim?: number}} opts
 * @returns {{dots: Array<{x:number,y:number,r:number,kind:string}>, width:number, height:number, mode:string, roi:object, ms:number}}
 */
export function analyzePills(image, opts = {}) {
  const t0 = performance.now();
  const origW = image.naturalWidth || image.videoWidth || image.width;
  const origH = image.naturalHeight || image.videoHeight || image.height;
  const scale = Math.min(1, (opts.maxDim || MAX_DIM) / Math.max(origW, origH));
  const wW = Math.max(32, Math.round(origW * scale));
  const wH = Math.max(32, Math.round(origH * scale));
  const work = makeCanvas(wW, wH);
  const wctx = work.getContext('2d', { willReadFrequently: true });
  wctx.drawImage(image, 0, 0, wW, wH);

  const roiW = findTrayROI(work, wW, wH);
  const rx = clamp(roiW.x, 0, wW - 16), ry = clamp(roiW.y, 0, wH - 16);
  const rw = clamp(roiW.w, 16, wW - rx), rh = clamp(roiW.h, 16, wH - ry);
  const roiData = wctx.getImageData(rx, ry, rw, rh).data;
  const n = rw * rh;
  const gray = new Float32Array(n);
  const chroma = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = roiData[p], g = roiData[p + 1], b = roiData[p + 2];
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    chroma[i] = mx - mn;
  }

  const colorInfo = detectColored(chroma, rw, rh);
  const whiteDots = detectWhite(gray, rw, rh, chroma, colorInfo);

  const inv = origW / wW;
  const toOrig = (d) => ({ x: (rx + d.x) * inv, y: (ry + d.y) * inv, r: d.r * inv, kind: d.kind });
  const dots = [...colorInfo.dots.map(toOrig), ...whiteDots.map(toOrig)];
  const ms = Math.round(performance.now() - t0);
  return {
    dots,
    width: origW,
    height: origH,
    workW: wW,
    workH: wH,
    mode: colorInfo.used ? (whiteDots.length ? 'mixed' : 'color') : 'white',
    roi: { x: rx * inv, y: ry * inv, w: rw * inv, h: rh * inv, found: roiW.found },
    ms,
  };
}
