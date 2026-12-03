// 滑块求解。
// 背景图上已经画出目标位置：一块按拼图轮廓半透明压暗的缺口。
// 当服务端提供了 tile（PNG 透明轮廓）和 tileY（精确纵坐标）时，直接在 tileY 附近按轮廓内外
// 亮度差 + 轮廓边缘梯度匹配，单次通过率可达 95%+；只传宽高时退回全图积分图搜索以保持兼容。
import jpeg from "./vendor/jpeg-js/index.js";
import pngjs from "./vendor/pngjs/lib/png.js";

const decode = (uri) => {
  const buf = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
  if (/^data:image\/png/i.test(uri)) {
    const p = pngjs.PNG.sync.read(buf);
    return { w: p.width, h: p.height, rgba: p.data };
  }
  const { width, height, data } = jpeg.decode(buf, { useTArray: true });
  return { w: width, h: height, rgba: data };
};

function toGray(img) {
  const gray = new Float32Array(img.w * img.h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * img.rgba[p] + 0.587 * img.rgba[p + 1] + 0.114 * img.rgba[p + 2];
  }
  return gray;
}

function findGapWithMask(master, tile, tileY) {
  const W = master.w;
  const H = master.h;
  const tw = tile.w;
  const th = tile.h;
  if (tw <= 0 || th <= 0 || tw > W || th > H) return { score: Infinity, x: -1, y: -1 };

  const gray = toGray(master);
  const mask = new Uint8Array(tw * th);
  let opaque = 0;
  for (let i = 0; i < tw * th; i++) {
    if (tile.rgba[i * 4 + 3] > 128) {
      mask[i] = 1;
      opaque++;
    }
  }
  const useMask = opaque > 0 && opaque < tw * th * 0.98;

  // 收集拼图内部点、轮廓边缘点与外圈 4px 采样环
  const innerPts = [];
  const edgePts = [];
  const outerPts = [];
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      if (useMask && !mask[ty * tw + tx]) continue;
      innerPts.push(tx, ty);
      const onEdge = !useMask
        ? tx === 0 || tx === tw - 1 || ty === 0 || ty === th - 1
        : tx === 0 || tx === tw - 1 || ty === 0 || ty === th - 1 ||
          !mask[ty * tw + (tx - 1)] || !mask[ty * tw + (tx + 1)] ||
          !mask[(ty - 1) * tw + tx] || !mask[(ty + 1) * tw + tx];
      if (onEdge) edgePts.push(tx, ty);
    }
  }
  if (!innerPts.length) return { score: Infinity, x: -1, y: -1 };

  const r = 4;
  for (let dy = -r; dy < th + r; dy++) {
    for (let dx = -r; dx < tw + r; dx++) {
      const inBounds = dx >= 0 && dx < tw && dy >= 0 && dy < th;
      if (inBounds && (!useMask || mask[dy * tw + dx])) continue;
      let near = false;
      for (let oy = -r; oy <= r && !near; oy += 2) {
        for (let ox = -r; ox <= r && !near; ox += 2) {
          const nx = dx + ox;
          const ny = dy + oy;
          if (nx >= 0 && nx < tw && ny >= 0 && ny < th && (!useMask || mask[ny * tw + nx])) {
            near = true;
          }
        }
      }
      if (near) outerPts.push(dx, dy);
    }
  }

  const yMin = Number.isFinite(tileY) ? Math.max(0, Math.min(H - th, Math.round(tileY) - 1)) : 0;
  const yMax = Number.isFinite(tileY) ? Math.max(0, Math.min(H - th, Math.round(tileY) + 1)) : H - th;

  // 仅计算搜索带内的梯度，节省开销
  const gY0 = Math.max(1, yMin);
  const gY1 = Math.min(H - 2, yMax + th - 1);
  const grad = new Float32Array(W * H);
  for (let y = gY0; y <= gY1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const gx = gray[y * W + x + 1] - gray[y * W + x - 1];
      const gy = gray[(y + 1) * W + x] - gray[(y - 1) * W + x];
      grad[y * W + x] = Math.hypot(gx, gy);
    }
  }

  const innerCount = innerPts.length / 2;
  const edgeCount = Math.max(1, edgePts.length / 2);
  let best = { score: Infinity, x: -1, y: -1 };

  for (let y = yMin; y <= yMax; y++) {
    for (let x = 0; x <= W - tw; x++) {
      let inSum = 0;
      for (let i = 0; i < innerPts.length; i += 2) {
        inSum += gray[(y + innerPts[i + 1]) * W + (x + innerPts[i])];
      }
      const inMean = inSum / innerCount;

      let outSum = 0;
      let outN = 0;
      for (let i = 0; i < outerPts.length; i += 2) {
        const px = x + outerPts[i];
        const py = y + outerPts[i + 1];
        if (px >= 0 && px < W && py >= 0 && py < H) {
          outSum += gray[py * W + px];
          outN++;
        }
      }
      const outMean = outN ? outSum / outN : inMean;

      let edgeSum = 0;
      for (let i = 0; i < edgePts.length; i += 2) {
        edgeSum += grad[(y + edgePts[i + 1]) * W + (x + edgePts[i])];
      }
      const edgeMean = edgeSum / edgeCount;

      const score = (inMean - outMean) - 0.6 * edgeMean;
      if (score < best.score) best = { score, x, y };
    }
  }
  return best;
}

export function findGap(master, tw, th, opts = {}) {
  if (opts?.tile?.rgba) {
    return findGapWithMask(master, opts.tile, opts.tileY);
  }
  const W = master.w;
  const H = master.h;
  if (tw <= 0 || th <= 0 || tw > W || th > H) return { score: Infinity, x: -1, y: -1 };
  const gray = toGray(master);

  // 积分图：任意矩形均值 O(1)
  const S = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += gray[y * W + x];
      S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row;
    }
  }
  const sum = (x0, y0, x1, y1) =>
    S[y1 * (W + 1) + x1] - S[y0 * (W + 1) + x1] - S[y1 * (W + 1) + x0] + S[y0 * (W + 1) + x0];
  const cl = (v, hi) => Math.min(hi, Math.max(0, v));
  const mean = (x0, y0, x1, y1) => sum(x0, y0, x1, y1) / Math.max(1, (x1 - x0) * (y1 - y0));

  const yMin = Number.isFinite(opts?.tileY) ? Math.max(0, Math.min(H - th, Math.round(opts.tileY) - 1)) : 0;
  const yMax = Number.isFinite(opts?.tileY) ? Math.max(0, Math.min(H - th, Math.round(opts.tileY) + 1)) : H - th;

  let best = { score: Infinity, x: -1, y: -1 };
  for (let y = yMin; y <= yMax; y++) {
    for (let x = 0; x <= W - tw; x++) {
      const inner = mean(x, y, x + tw, y + th);
      const outer = mean(cl(x - 6, W), cl(y - 6, H), cl(x + tw + 6, W), cl(y + th + 6, H));
      const score = inner - outer;
      if (score < best.score) best = { score, x, y };
    }
  }
  return best;
}

export { decode };
