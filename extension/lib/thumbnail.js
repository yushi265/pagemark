export const THUMB_WIDTH = 480;
const MIN_SOURCE_SIZE = 48;
const FETCH_TIMEOUT_MS = 8000;
const MAX_ASPECT = 2;

async function fetchWithTimeout(url, init = {}, ms = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { credentials: 'omit', ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBlob(url) {
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

export async function encodeThumbnail(source, { crop = null, minSize = MIN_SOURCE_SIZE } = {}) {
  const bitmap = source instanceof Blob ? await createImageBitmap(source) : source;
  try {
    const sx = crop ? Math.max(0, Math.round(crop.x)) : 0;
    const sy = crop ? Math.max(0, Math.round(crop.y)) : 0;
    const sw = Math.min(bitmap.width - sx, crop ? Math.round(crop.width) : bitmap.width);
    let sh = Math.min(bitmap.height - sy, crop ? Math.round(crop.height) : bitmap.height);
    if (sw < minSize || sh < minSize) throw new Error('image too small');
    // 縦に極端に長い画像（全面スクリーンショット風の og:image など）はカードで潰れるので上側だけ使う。
    sh = Math.min(sh, Math.round(sw * MAX_ASPECT));
    const width = Math.min(THUMB_WIDTH, sw);
    const height = Math.max(1, Math.round((sh * width) / sw));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
    return { blob, width, height };
  } finally {
    if (source instanceof Blob) bitmap.close();
  }
}

async function fromImageUrl(url) {
  return encodeThumbnail(await fetchBlob(url));
}

async function runStep(step, ctx) {
  switch (step.type) {
    case 'image':
      return fromImageUrl(step.url);
    case 'oembed': {
      const res = await fetchWithTimeout(step.endpoint);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (typeof data?.thumbnail_url !== 'string') throw new Error('no thumbnail_url');
      return fromImageUrl(new URL(data.thumbnail_url, step.endpoint).href);
    }
    case 'video-frame': {
      if (step.frame.dataUrl) return encodeThumbnail(await fetchBlob(step.frame.dataUrl));
      if (!ctx.screenshot || !step.frame.rect || !ctx.viewport?.width) throw new Error('no screenshot to crop');
      const bitmap = await createImageBitmap(ctx.screenshot);
      try {
        const scale = bitmap.width / ctx.viewport.width;
        const r = step.frame.rect;
        return await encodeThumbnail(bitmap, {
          crop: { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale },
        });
      } finally {
        bitmap.close();
      }
    }
    case 'screenshot':
      if (!ctx.screenshot) throw new Error('no screenshot');
      return encodeThumbnail(ctx.screenshot);
    case 'favicon':
      if (!ctx.faviconUrl) throw new Error('no favicon url');
      return encodeThumbnail(await fetchBlob(ctx.faviconUrl), { minSize: 1 });
    default:
      throw new Error(`unknown step ${step.type}`);
  }
}

export async function acquireThumbnail(plan, ctx) {
  const attempts = [];
  for (const step of plan) {
    try {
      const result = await runStep(step, ctx);
      attempts.push({ source: step.source, ok: true });
      return { ...result, kind: step.source, attempts };
    } catch (e) {
      attempts.push({ source: step.source, ok: false, error: String(e?.message ?? e) });
    }
  }
  return { blob: null, kind: null, attempts };
}

export function faviconUrlFor(pageUrl, size = 64) {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(size));
  return url.href;
}
