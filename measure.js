/*
 * measure.js — Habitat/Footprint reference-card detection + snow contrast enhancement.
 * Plain ES2019, no dependencies, works as a classic <script> (exposes window.HFMeasure)
 * or as a CommonJS module.
 *
 * Reference card: 5 x 5 cm black square marker, 7 x 7 cells (cell = 5/7 cm), outer ring of
 * cells black, inner 5 x 5 data bits (PATTERN, 1 = black), white quiet zone >= 1 cell.
 *
 * Conventions
 *  - Homographies are flat row-major arrays of 9 numbers [h0..h8], normalised so h8 = 1.
 *  - Card plane coordinates are in cm: marker TL = (0,0), TR = (5,0), BR = (5,5), BL = (0,5).
 *  - detectCard().H maps plane cm -> ORIGINAL source image pixels.
 */
(function (root) {
'use strict';

// 5x5 data bits, row-major, marker upright (as printed). 1 = black.
// Hamming distance to its own 90/180/270 rotations = 16 / 16 / 16.
var PATTERN = [0, 1, 0, 1, 0,  1, 1, 0, 0, 0,  1, 1, 0, 1, 0,  1, 0, 0, 1, 0,  1, 0, 1, 0, 1];
var MARKER_CM = 5;

// ==== homography utilities

/** Solve A x = b (n x n, A as array of rows) by Gaussian elimination with partial pivoting. */
function solve(A, b) {
  var n = b.length, i, j, k;
  for (i = 0; i < n; i++) {
    var p = i;
    for (j = i + 1; j < n; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j;
    if (Math.abs(A[p][i]) < 1e-12) return null;
    var t = A[i]; A[i] = A[p]; A[p] = t; t = b[i]; b[i] = b[p]; b[p] = t;
    for (j = i + 1; j < n; j++) {
      var f = A[j][i] / A[i][i];
      if (f === 0) continue;
      for (k = i; k < n; k++) A[j][k] -= f * A[i][k];
      b[j] -= f * b[i];
    }
  }
  var x = new Array(n);
  for (i = n - 1; i >= 0; i--) {
    var s = b[i];
    for (k = i + 1; k < n; k++) s -= A[i][k] * x[k];
    x[i] = s / A[i][i];
  }
  return x;
}

/** Homography (DLT, exactly 4 point pairs) mapping src[i] -> dst[i]. Returns flat H or null. */
function homography(src, dst) {
  var A = [], b = [];
  for (var i = 0; i < 4; i++) {
    var x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  var h = solve(A, b);
  if (!h) return null;
  h.push(1);
  return h;
}

function applyH(H, x, y) {
  var w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

function invertH(H) {
  var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7], i = H[8];
  var A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  var det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-18) return null;
  var r = [A, -(b * i - c * h), b * f - c * e,
           B, a * i - c * g, -(a * f - c * d),
           C, -(a * h - b * g), a * e - b * d];
  var s = r[8] !== 0 ? r[8] : det;
  for (var k = 0; k < 9; k++) r[k] /= s;
  return r;
}

/** H for an image resized by (sx, sy): H' = diag(sx, sy, 1) * H. */
function scaleH(H, sx, sy) {
  return [H[0] * sx, H[1] * sx, H[2] * sx, H[3] * sy, H[4] * sy, H[5] * sy, H[6], H[7], H[8]];
}

/** Local scale (px per plane unit, geometric mean) of plane->image H at plane point (X, Y). */
function localScale(H, X, Y) {
  var w = H[6] * X + H[7] * Y + H[8];
  var p = applyH(H, X, Y);
  var ux = (H[0] - p[0] * H[6]) / w, uy = (H[1] - p[0] * H[7]) / w;
  var vx = (H[3] - p[1] * H[6]) / w, vy = (H[4] - p[1] * H[7]) / w;
  return Math.sqrt(Math.abs(ux * vy - uy * vx));
}

/** Distance in cm (on the card plane) between two image points, given plane->image H. */
function distanceCm(H, p1, p2) {
  var Hi = invertH(H);
  var a = applyH(Hi, p1[0], p1[1]), b = applyH(Hi, p2[0], p2[1]);
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

// ==== image access

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  var c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}

function sourceSize(src) {
  if (src.naturalWidth) return [src.naturalWidth, src.naturalHeight]; // HTMLImageElement
  return [src.width, src.height];
}

/** Gray (luma) Uint8Array of region (sx, sy, sw, sh) of src rendered at size (w, h). */
function grayFrom(src, sx, sy, sw, sh, w, h) {
  var rgba;
  if (typeof ImageData !== 'undefined' && src instanceof ImageData || (src.data && !src.getContext)) {
    rgba = resampleRGBA(src, sx, sy, sw, sh, w, h);
  } else {
    var c = makeCanvas(w, h), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
    rgba = ctx.getImageData(0, 0, w, h).data;
  }
  var n = w * h, g = new Uint8Array(n);
  for (var i = 0, j = 0; i < n; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return g;
}

/** Box-average resampling of an ImageData region (used when the source is ImageData). */
function resampleRGBA(img, sx, sy, sw, sh, w, h) {
  var out = new Uint8ClampedArray(w * h * 4), d = img.data, W = img.width;
  var fx = sw / w, fy = sh / h, kx = Math.max(1, Math.round(fx)), ky = Math.max(1, Math.round(fy));
  for (var y = 0; y < h; y++) {
    var y0 = Math.min(img.height - ky, Math.floor(sy + y * fy));
    for (var x = 0; x < w; x++) {
      var x0 = Math.min(W - kx, Math.floor(sx + x * fx)), r = 0, g = 0, b = 0;
      for (var yy = 0; yy < ky; yy++) {
        var p = ((y0 + yy) * W + x0) * 4;
        for (var xx = 0; xx < kx; xx++, p += 4) { r += d[p]; g += d[p + 1]; b += d[p + 2]; }
      }
      var k = kx * ky, o = (y * w + x) * 4;
      out[o] = r / k; out[o + 1] = g / k; out[o + 2] = b / k; out[o + 3] = 255;
    }
  }
  return out;
}

/** Bilinear sample of gray image (w x h) at (x, y) with pixel centres at integer coords. */
function bilinear(g, w, h, x, y) {
  if (x < 0) x = 0; if (y < 0) y = 0;
  if (x > w - 1.001) x = w - 1.001; if (y > h - 1.001) y = h - 1.001;
  var x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
}

// ==== segmentation

/** Adaptive mean threshold via integral image. Returns Uint8Array, 1 = dark. */
function adaptiveThreshold(g, w, h, win, C) {
  var W1 = w + 1, S = new Uint32Array(W1 * (h + 1)), x, y;
  for (y = 0; y < h; y++) {
    var row = 0, o = (y + 1) * W1, p = y * W1;
    for (x = 0; x < w; x++) { row += g[y * w + x]; S[o + x + 1] = S[p + x + 1] + row; }
  }
  var r = win >> 1, bin = new Uint8Array(w * h);
  for (y = 0; y < h; y++) {
    var y0 = y - r < 0 ? 0 : y - r, y1 = y + r + 1 > h ? h : y + r + 1;
    for (x = 0; x < w; x++) {
      var x0 = x - r < 0 ? 0 : x - r, x1 = x + r + 1 > w ? w : x + r + 1;
      var area = (x1 - x0) * (y1 - y0);
      var sum = S[y1 * W1 + x1] - S[y0 * W1 + x1] - S[y1 * W1 + x0] + S[y0 * W1 + x0];
      if (g[y * w + x] * area < sum - C * area) bin[y * w + x] = 1;
    }
  }
  return bin;
}

/** 4-connected components of dark pixels; returns label image + per-component stats. */
function components(bin, w, h) {
  var lab = new Int32Array(w * h), stack = new Int32Array(w * h), comps = [], n = w * h;
  for (var s = 0; s < n; s++) {
    if (!bin[s] || lab[s]) continue;
    var id = comps.length + 1, sp = 0, cnt = 0;
    var minx = w, maxx = 0, miny = h, maxy = 0;
    stack[sp++] = s; lab[s] = id;
    while (sp) {
      var p = stack[--sp], y = (p / w) | 0, x = p - y * w;
      cnt++;
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
      if (x > 0 && bin[p - 1] && !lab[p - 1]) { lab[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && bin[p + 1] && !lab[p + 1]) { lab[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && bin[p - w] && !lab[p - w]) { lab[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && bin[p + w] && !lab[p + w]) { lab[p + w] = id; stack[sp++] = p + w; }
    }
    comps.push({ id: id, n: cnt, minx: minx, maxx: maxx, miny: miny, maxy: maxy });
  }
  return { lab: lab, comps: comps };
}

/** Convex hull (monotone chain) of a component, from its per-row leftmost/rightmost pixels. */
function componentHull(lab, w, c) {
  var pts = [];
  for (var y = c.miny; y <= c.maxy; y++) {
    var o = y * w, l = -1, r = -1;
    for (var x = c.minx; x <= c.maxx; x++) if (lab[o + x] === c.id) { if (l < 0) l = x; r = x; }
    if (l >= 0) { pts.push([l, y]); if (r !== l) pts.push([r, y]); }
  }
  pts.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
  function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
  var lo = [], up = [], i;
  for (i = 0; i < pts.length; i++) {
    while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], pts[i]) <= 0) lo.pop();
    lo.push(pts[i]);
  }
  for (i = pts.length - 1; i >= 0; i--) {
    while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], pts[i]) <= 0) up.pop();
    up.push(pts[i]);
  }
  lo.pop(); up.pop();
  return lo.concat(up);
}

function polyArea(P) {
  var a = 0;
  for (var i = 0; i < P.length; i++) { var p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a / 2; // > 0 = clockwise on screen (y down)
}

/**
 * Quadrilateral fit to a convex hull: farthest-point initialisation, then coordinate ascent
 * towards the maximum-area inscribed quad (fixes trapezoids whose longest chord is a side).
 * Returns 4 points, screen-clockwise.
 */
function fitQuad(hull) {
  var n = hull.length, i, it, k;
  if (n < 4) return null;
  function d2(a, b) { var x = a[0] - b[0], y = a[1] - b[1]; return x * x + y * y; }
  function far(from) { var best = 0, bi = 0; for (var i = 0; i < n; i++) { var d = d2(hull[i], from); if (d > best) { best = d; bi = i; } } return bi; }
  function tri(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
  var a = far(hull[0]), b = far(hull[a]), cMax = 0, cMin = 0, ci = -1, di = -1;
  for (i = 0; i < n; i++) {
    var s = tri(hull[a], hull[b], hull[i]);
    if (s > cMax) { cMax = s; ci = i; }
    if (s < cMin) { cMin = s; di = i; }
  }
  var idx;
  if (ci >= 0 && di >= 0) idx = [a, ci, b, di];
  else { // degenerate: use extremes along the diagonals
    idx = [0, 0, 0, 0]; var e = [1e9, -1e9, -1e9, 1e9];
    for (i = 0; i < n; i++) {
      var sp = hull[i][0] + hull[i][1], sm = hull[i][0] - hull[i][1];
      if (sp < e[0]) { e[0] = sp; idx[0] = i; } if (sm > e[1]) { e[1] = sm; idx[1] = i; }
      if (sp > e[2]) { e[2] = sp; idx[2] = i; } if (sm < e[3]) { e[3] = sm; idx[3] = i; }
    }
  }
  var q = idx.map(function (j) { return hull[j]; });
  if (polyArea(q) < 0) q = [q[0], q[3], q[2], q[1]];
  for (it = 0; it < 4; it++) {
    var moved = false;
    for (k = 0; k < 4; k++) {
      var pr = q[(k + 3) % 4], nx = q[(k + 1) % 4], best = tri(pr, q[k], nx), bp = q[k];
      for (i = 0; i < n; i++) { var t = tri(pr, hull[i], nx); if (t > best + 1e-9) { best = t; bp = hull[i]; } }
      if (bp !== q[k]) { q[k] = bp; moved = true; }
    }
    if (!moved) break;
  }
  return q.map(function (p) { return [p[0], p[1]]; });
}

/** Geometric sanity checks for a candidate quad (convex, plausible perspective). */
function quadOk(q, minSide) {
  var L = [], i;
  for (i = 0; i < 4; i++) {
    var p = q[i], n = q[(i + 1) % 4], m = q[(i + 3) % 4];
    L.push(Math.hypot(n[0] - p[0], n[1] - p[1]));
    var cr = (n[0] - p[0]) * (m[1] - p[1]) - (n[1] - p[1]) * (m[0] - p[0]);
    var cos = ((n[0] - p[0]) * (m[0] - p[0]) + (n[1] - p[1]) * (m[1] - p[1])) /
      (Math.hypot(n[0] - p[0], n[1] - p[1]) * Math.hypot(m[0] - p[0], m[1] - p[1]) + 1e-9);
    if (cr <= 0 || Math.abs(cos) > 0.9) return false; // non-convex or angle outside ~26..154 deg
  }
  var mn = Math.min.apply(null, L), mx = Math.max.apply(null, L);
  return mn >= minSide && mn / mx > 0.3;
}

// ==== sub-pixel edge refinement

/**
 * Refine quad corners: sample the dark->white step across each edge, fit lines (with one
 * outlier-rejection pass), intersect neighbours. `samp(x,y)` returns gray at (x,y).
 */
function refineQuad(q, samp, range) {
  var lines = [], cx = 0, cy = 0, i, k;
  for (i = 0; i < 4; i++) { cx += q[i][0] / 4; cy += q[i][1] / 4; }
  for (i = 0; i < 4; i++) {
    var A = q[i], B = q[(i + 1) % 4], dx = B[0] - A[0], dy = B[1] - A[1], len = Math.hypot(dx, dy);
    dx /= len; dy /= len;
    var nx = dy, ny = -dx; // outward normal
    if (nx * (cx - (A[0] + B[0]) / 2) + ny * (cy - (A[1] + B[1]) / 2) > 0) { nx = -nx; ny = -ny; }
    var N = Math.max(8, Math.min(40, Math.round(len / 3))), pts = [], st = 0.5, steps = Math.ceil(range / st);
    for (k = 0; k < N; k++) {
      var t = 0.12 + 0.76 * (k + 0.5) / N, px = A[0] + (B[0] - A[0]) * t, py = A[1] + (B[1] - A[1]) * t;
      var prev = samp(px - nx * (range + st), py - ny * (range + st)), best = -1, bj = 0, gr = [];
      for (var j = -steps; j <= steps; j++) {
        var v = samp(px + nx * j * st, py + ny * j * st);
        gr.push(v - prev); prev = v;
      }
      for (j = 0; j < gr.length; j++) if (gr[j] > best) { best = gr[j]; bj = j; }
      if (best < 8) continue; // no clear dark->white step
      var off = 0;
      if (bj > 0 && bj < gr.length - 1) {
        var den = gr[bj - 1] - 2 * gr[bj] + gr[bj + 1];
        if (den < 0) off = 0.5 * (gr[bj - 1] - gr[bj + 1]) / den;
      }
      var s = (bj - steps + off - 0.5) * st; // gradient sits between samples
      pts.push([px + nx * s, py + ny * s]);
    }
    if (pts.length < 5) return null;
    var ln = fitLine(pts);
    var res = pts.map(function (p) { return Math.abs((p[0] - ln[0]) * ln[3] - (p[1] - ln[1]) * ln[2]); });
    var med = res.slice().sort(function (a, b) { return a - b; })[res.length >> 1];
    var keep = pts.filter(function (p, idx) { return res[idx] <= Math.max(0.5, 2.5 * med); });
    if (keep.length >= 5) ln = fitLine(keep);
    lines.push(ln);
  }
  var out = [];
  for (i = 0; i < 4; i++) {
    var l1 = lines[(i + 3) % 4], l2 = lines[i]; // corner i = end of edge i-1, start of edge i
    var det = l1[2] * l2[3] - l1[3] * l2[2];
    if (Math.abs(det) < 1e-6) return null;
    var tt = ((l2[0] - l1[0]) * l2[3] - (l2[1] - l1[1]) * l2[2]) / det;
    out.push([l1[0] + l1[2] * tt, l1[1] + l1[3] * tt]);
  }
  return out;
}

/** Total-least-squares line: [x0, y0, dx, dy]. */
function fitLine(P) {
  var n = P.length, mx = 0, my = 0, sxx = 0, syy = 0, sxy = 0, i;
  for (i = 0; i < n; i++) { mx += P[i][0]; my += P[i][1]; }
  mx /= n; my /= n;
  for (i = 0; i < n; i++) { var a = P[i][0] - mx, b = P[i][1] - my; sxx += a * a; syy += b * b; sxy += a * b; }
  var th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return [mx, my, Math.cos(th), Math.sin(th)];
}

// ==== decoding

/**
 * Sample the 9x9 cell grid (7x7 marker + 1-cell quiet ring) through the quad homography,
 * check black border / white quiet zone, decode 5x5 bits under 4 rotations.
 */
function decode(q, samp, maxErr) {
  var Hc = homography([[0, 0], [7, 0], [7, 7], [0, 7]], q);
  if (!Hc) return null;
  var v = new Float32Array(81), r, c, k;
  var offs = [-0.22, 0, 0.22];
  for (r = -1; r <= 7; r++) for (c = -1; c <= 7; c++) {
    var s = 0;
    for (var a = 0; a < 3; a++) for (var b = 0; b < 3; b++) {
      var p = applyH(Hc, c + 0.5 + offs[b], r + 0.5 + offs[a]); s += samp(p[0], p[1]);
    }
    v[(r + 1) * 9 + c + 1] = s / 9;
  }
  var dark = 0, nd = 0, white = 0, nw = 0;
  for (r = 0; r < 9; r++) for (c = 0; c < 9; c++) {
    var ring = Math.max(Math.abs(r - 4), Math.abs(c - 4));
    if (ring === 4) { white += v[r * 9 + c]; nw++; } else if (ring === 3) { dark += v[r * 9 + c]; nd++; }
  }
  dark /= nd; white /= nw;
  if (white - dark < 20) return null;
  var thr = (dark + white) / 2, badB = 0, badQ = 0;
  for (r = 0; r < 9; r++) for (c = 0; c < 9; c++) {
    var rg = Math.max(Math.abs(r - 4), Math.abs(c - 4)), val = v[r * 9 + c];
    if (rg === 4 && val < thr) badQ++;
    if (rg === 3 && val > thr) badB++;
  }
  if (badB > 1 || badQ > 3) return null;
  var g = [];
  for (r = 0; r < 5; r++) for (c = 0; c < 5; c++) g.push(v[(r + 2) * 9 + c + 2] < thr ? 1 : 0);
  var best = 99, bestK = 0;
  for (k = 0; k < 4; k++) {
    var e = 0;
    for (var i = 0; i < 25; i++) e += g[i] !== PATTERN[i] ? 1 : 0;
    if (e < best) { best = e; bestK = k; }
    var g2 = new Array(25); // grid as seen when quad starts one corner later
    for (r = 0; r < 5; r++) for (c = 0; c < 5; c++) g2[r * 5 + c] = g[c * 5 + 4 - r];
    g = g2;
  }
  if (best > maxErr) return null;
  return { k: bestK, err: best, contrast: white - dark };
}

// ==== main detector

/**
 * detectCard(source, opts) -> null | { corners, H, pxPerCm, rotationDeg, errorBits, ... }
 * opts: maxSide (1280), minMarkerPx (14, in the downscaled image), threshC (7),
 *   maxErrorBits (2), windows ([12, 40]: threshold window = minDim / k, tried in order),
 *   refine (true: final sub-pixel edge refinement on a full-resolution ROI).
 */
function detectCard(source, opts) {
  opts = opts || {};
  var t0 = Date.now();
  var maxSide = opts.maxSide || 1280, maxErr = opts.maxErrorBits == null ? 2 : opts.maxErrorBits;
  var sz = sourceSize(source), W = sz[0], Hh = sz[1];
  var sc = Math.min(1, maxSide / Math.max(W, Hh)), w = Math.round(W * sc), h = Math.round(Hh * sc);
  var fx = W / w, fy = Hh / h;
  var g = grayFrom(source, 0, 0, W, Hh, w, h);
  var samp = function (x, y) { return bilinear(g, w, h, x, y); };
  // Pass 1: large window (robust for big markers). Pass 2 (only if nothing found): small
  // window, which handles a card that is darker than the surrounding snow (shade).
  var wins = opts.windows || [12, 40], minSide = opts.minMarkerPx || 14, found = [];
  for (var wi = 0; wi < wins.length && !found.length; wi++) {
    var win = Math.max(9, Math.round(Math.min(w, h) / wins[wi])) | 1;
    scanComponents(adaptiveThreshold(g, w, h, win, opts.threshC == null ? 7 : opts.threshC));
  }
  function scanComponents(bin) {
    var cc = components(bin, w, h);
    for (var ci = 0; ci < cc.comps.length; ci++) {
      var c = cc.comps[ci], bw = c.maxx - c.minx + 1, bh = c.maxy - c.miny + 1;
      if (c.n < 60 || Math.max(bw, bh) < minSide || bw > 0.95 * w || bh > 0.95 * h) continue;
      if (c.n < 0.12 * bw * bh) continue;
      var hull = componentHull(cc.lab, w, c), q = fitQuad(hull);
      if (!q || !quadOk(q, minSide * 0.6)) continue;
      var qa = polyArea(q), ha = polyArea(hull);
      if (qa < 0.85 * ha || c.n < 0.2 * qa) continue;
      // Hull is built from pixel centres; push corners out by ~0.5 px before refinement.
      q = expand(q, 0.7);
      var cell = Math.sqrt(qa) / 7, r = refineAndDecode(q, samp, cell, maxErr), full = null;
      // Small markers (< ~7 px per cell in the work image): retry on a full-resolution ROI.
      if (!r && sc < 1 && cell < 7) full = fullResROI(source, toFull(q, fx, fy), W, Hh, 4e6);
      if (full) {
        r = refineAndDecode(full.q, full.samp, cell * fx, maxErr);
        if (r) r.q = r.q.map(function (p) { return [p[0] + full.x0, p[1] + full.y0]; });
      } else if (r) r.q = toFull(r.q, fx, fy);
      if (r) found.push({ q: r.q, dec: r.dec, area: qa, full: !!full });
    }
  }
  if (!found.length) return null;
  found.sort(function (a, b) { return a.dec.err - b.dec.err || b.area - a.area; });
  var f = found[0], k = f.dec.k;
  var corners = [f.q[k % 4], f.q[(k + 1) % 4], f.q[(k + 2) % 4], f.q[(k + 3) % 4]];
  var refinedFull = f.full || sc === 1;
  if (!refinedFull && opts.refine !== false) {
    var roi = fullResROI(source, corners, W, Hh, 4e6);
    if (roi) {
      var cl = Math.sqrt(Math.abs(polyArea(corners))) / 7;
      var rq = refineQuad(roi.q, roi.samp, Math.max(2, Math.min(0.3 * cl, 8)));
      if (rq && rq.every(function (p, i) { return Math.hypot(p[0] - roi.q[i][0], p[1] - roi.q[i][1]) < Math.max(2, 0.2 * cl); })) {
        corners = rq.map(function (p) { return [p[0] + roi.x0, p[1] + roi.y0]; });
        refinedFull = true;
      }
    }
  }
  var Hm = homography([[0, 0], [MARKER_CM, 0], [MARKER_CM, MARKER_CM], [0, MARKER_CM]], corners);
  if (!Hm) return null;
  var ang = Math.atan2(corners[1][1] - corners[0][1], corners[1][0] - corners[0][0]) * 180 / Math.PI;
  return {
    corners: corners, H: Hm,
    pxPerCm: localScale(Hm, MARKER_CM / 2, MARKER_CM / 2),
    rotationDeg: (ang + 360) % 360,
    errorBits: f.dec.err, contrast: f.dec.contrast,
    refinedFullRes: refinedFull, workScale: sc, ms: Date.now() - t0
  };
}

function expand(q, d) {
  var cx = 0, cy = 0;
  q.forEach(function (p) { cx += p[0] / 4; cy += p[1] / 4; });
  return q.map(function (p) { var dx = p[0] - cx, dy = p[1] - cy, l = Math.hypot(dx, dy) || 1; return [p[0] + d * dx / l, p[1] + d * dy / l]; });
}

/** Work-image pixel coords -> original source pixel coords (pixel-centre convention). */
function toFull(q, fx, fy) {
  return q.map(function (p) { return [(p[0] + 0.5) * fx - 0.5, (p[1] + 0.5) * fy - 0.5]; });
}

/** Two-pass edge refinement (coarse then fine search range) followed by decoding. */
function refineAndDecode(q, samp, cell, maxErr) {
  var r1 = refineQuad(q, samp, Math.max(2, Math.min(0.4 * cell, 8)));
  if (r1 && quadOk(r1, 4)) {
    q = r1; r1 = refineQuad(q, samp, Math.max(1.5, Math.min(0.25 * cell, 4)));
    if (r1 && quadOk(r1, 4)) q = r1;
  }
  var dec = decode(q, samp, maxErr);
  return dec ? { q: q, dec: dec } : null;
}

/** Full-resolution gray ROI around a quad (null if the ROI would exceed maxPx). */
function fullResROI(source, corners, W, H, maxPx) {
  var xs = corners.map(function (p) { return p[0]; }), ys = corners.map(function (p) { return p[1]; });
  var side = Math.sqrt(Math.abs(polyArea(corners))), m = Math.ceil(side / 5) + 4;
  var x0 = Math.max(0, Math.floor(Math.min.apply(null, xs) - m)), y0 = Math.max(0, Math.floor(Math.min.apply(null, ys) - m));
  var x1 = Math.min(W, Math.ceil(Math.max.apply(null, xs) + m)), y1 = Math.min(H, Math.ceil(Math.max.apply(null, ys) + m));
  var rw = x1 - x0, rh = y1 - y0;
  if (rw < 8 || rh < 8 || rw * rh > maxPx) return null;
  var g = grayFrom(source, x0, y0, rw, rh, rw, rh);
  return {
    x0: x0, y0: y0, samp: function (x, y) { return bilinear(g, rw, rh, x, y); },
    q: corners.map(function (p) { return [p[0] - x0, p[1] - y0]; })
  };
}

// ==== CLAHE contrast enhancement

/**
 * enhanceContrast(imageData, opts): CLAHE on luma, applied to RGB by scaling channels with
 * L_new / L_old (hue preserved, clamped). Modifies imageData in place and returns it.
 * opts: tiles (8, tiles along the long side; short side proportional), clipLimit (2.5),
 *       strength (1, 0..1 blend with the original luma).
 */
function enhanceContrast(img, opts) {
  opts = opts || {};
  var w = img.width, h = img.height, d = img.data, n = w * h;
  var clip = opts.clipLimit || 2.5, strength = opts.strength == null ? 1 : Math.max(0, Math.min(1, opts.strength));
  var tl = opts.tiles || 8;
  var tx = w >= h ? tl : Math.max(2, Math.round(tl * w / h)), ty = h > w ? tl : Math.max(2, Math.round(tl * h / w));
  var tw = Math.ceil(w / tx), th = Math.ceil(h / ty), i, x, y, t;
  var L = new Uint8Array(n);
  for (i = 0, t = 0; i < n; i++, t += 4) L[i] = (d[t] * 77 + d[t + 1] * 150 + d[t + 2] * 29) >> 8;
  var hist = new Uint32Array(tx * ty * 256);
  for (y = 0; y < h; y++) {
    var rowBase = ((y / th) | 0) * tx, o = y * w;
    for (x = 0; x < w; x++) hist[(rowBase + ((x / tw) | 0)) * 256 + L[o + x]]++;
  }
  // Per-tile histograms -> clip + redistribute -> CDF LUTs; then bilinear blend of 4 LUTs.
  var lut = new Uint8Array(tx * ty * 256);
  for (var tI = 0; tI < tx * ty; tI++) {
    var b = tI * 256, tot = 0, k;
    for (k = 0; k < 256; k++) tot += hist[b + k];
    if (!tot) { for (k = 0; k < 256; k++) lut[b + k] = k; continue; }
    var lim = Math.max(1, clip * tot / 256), excess = 0;
    for (k = 0; k < 256; k++) if (hist[b + k] > lim) { excess += hist[b + k] - lim; hist[b + k] = lim; }
    var add = excess / 256, cum = 0;
    for (k = 0; k < 256; k++) {
      cum += hist[b + k] + add;
      var v = 255 * cum / tot;
      lut[b + k] = Math.round(k + strength * (v - k));
    }
  }
  var xi = new Int32Array(w), xw = new Float32Array(w);
  for (x = 0; x < w; x++) {
    var gx = (x + 0.5) / tw - 0.5, x0 = Math.floor(gx);
    xw[x] = x0 < 0 ? 0 : x0 >= tx - 1 ? 1 : gx - x0;
    xi[x] = x0 < 0 ? 0 : x0 >= tx - 1 ? tx - 2 : x0;
    if (tx === 1) { xi[x] = 0; xw[x] = 0; }
  }
  for (y = 0; y < h; y++) {
    var gy = (y + 0.5) / th - 0.5, y0 = Math.floor(gy), wy;
    if (y0 < 0) { y0 = 0; wy = 0; } else if (y0 >= ty - 1) { y0 = Math.max(0, ty - 2); wy = ty === 1 ? 0 : 1; } else wy = gy - y0;
    var r0 = y0 * tx, r1 = Math.min(ty - 1, y0 + 1) * tx, oo = y * w;
    for (x = 0; x < w; x++) {
      var p = oo + x, l = L[p], c0 = xi[x], c1 = Math.min(tx - 1, c0 + 1), wx = xw[x];
      var top = lut[(r0 + c0) * 256 + l] * (1 - wx) + lut[(r0 + c1) * 256 + l] * wx;
      var bot = lut[(r1 + c0) * 256 + l] * (1 - wx) + lut[(r1 + c1) * 256 + l] * wx;
      var ln = top + (bot - top) * wy, q = p * 4;
      if (l === 0) { d[q] = d[q + 1] = d[q + 2] = ln; continue; }
      var f = ln / l;
      d[q] = d[q] * f; d[q + 1] = d[q + 1] * f; d[q + 2] = d[q + 2] * f; // Uint8ClampedArray clamps
    }
  }
  return img;
}

var api = {
  version: '1.0.0',
  PATTERN: PATTERN, MARKER_CM: MARKER_CM,
  detectCard: detectCard,
  homography: homography, applyH: applyH, invertH: invertH, scaleH: scaleH,
  localScale: localScale, distanceCm: distanceCm,
  enhanceContrast: enhanceContrast
};
root.HFMeasure = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
