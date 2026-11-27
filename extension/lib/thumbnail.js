import { isPrivateHost, hostnameOf } from './url.js';

export const THUMB_WIDTH = 480;
const MIN_SOURCE_SIZE = 48;
const FETCH_TIMEOUT_MS = 8000;
const MAX_ASPECT = 2;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const PLAN_DEADLINE_MS = 15_000;
const MAX_NETWORK_STEPS = 6;

// 応答ヘッダだけ返して本文を止めるサーバーで固まらないよう、本文の読み取りまでを同じタイマーで打ち切る。
// Content-Length は省略や圧縮で当てにならないため、読みながら数えて上限で止める。
async function fetchBytes(url, ms, { followRedirects = true } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, ms));
  try {
    const res = await fetch(url, {
      credentials: 'omit',
      signal: controller.signal,
      redirect: followRedirects ? 'follow' : 'manual',
    });
    if (res.type === 'opaqueredirect') throw new Error('redirect refused');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) return new Blob([], { type: res.headers.get('content-type') ?? '' });
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        controller.abort();
        throw new Error('response too large');
      }
      chunks.push(value);
    }
    return new Blob(chunks, { type: res.headers.get('content-type') ?? '' });
  } finally {
    clearTimeout(timer);
    // 失敗で本文を読まずに戻ったときも、送られ続ける本文の受信を止める（読み終えた後の abort は何もしない）。
    controller.abort();
  }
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

// ページが指定した URL を拡張の権限で取りに行くと、ページ自身からは届かない LAN 内の機器へ要求を送らせられてしまう。
// 社内サイトなどページ自体がプライベートな場所にあるときだけ、同じくプライベートな画像を許す。
// 拡張の fetch ではリダイレクト先（Location）を送信前に検査できないため、公開ページの指定した URL は転送を追わない。
export function assertFetchable(url, pageUrl) {
  const target = new URL(url);
  if (target.protocol === 'data:') return { followRedirects: true };
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('unsupported scheme');
  const pagePrivate = isPrivateHost(hostnameOf(pageUrl));
  if (isPrivateHost(target.hostname) && !pagePrivate) throw new Error('private address');
  return { followRedirects: pagePrivate };
}

async function fetchFromPage(url, ctx) {
  return fetchBytes(url, ctx.remaining(), assertFetchable(url, ctx.pageUrl));
}

async function fromImageUrl(url, ctx) {
  return encodeThumbnail(await fetchFromPage(url, ctx));
}

async function runStep(step, ctx) {
  switch (step.type) {
    case 'image':
      return fromImageUrl(step.url, ctx);
    case 'oembed': {
      let data;
      try {
        data = JSON.parse(await (await fetchFromPage(step.endpoint, ctx)).text());
      } catch (e) {
        throw new Error(`oEmbed: ${e.message}`);
      }
      // WordPress などは記事ごとに oEmbed を出しており、動画でないページの画像まで動画扱いで優先してしまうため video 型だけ使う。
      if (data?.type !== 'video') throw new Error(`oEmbed type ${data?.type}`);
      if (typeof data.thumbnail_url !== 'string') throw new Error('no thumbnail_url');
      return fromImageUrl(new URL(data.thumbnail_url, step.endpoint).href, ctx);
    }
    case 'video-frame': {
      if (step.frame.dataUrl) return encodeThumbnail(await fetchBytes(step.frame.dataUrl, ctx.remaining()));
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
      return encodeThumbnail(await fetchBytes(ctx.faviconUrl, FETCH_TIMEOUT_MS), { minSize: 1 });
    default:
      throw new Error(`unknown step ${step.type}`);
  }
}

const NETWORK_STEPS = new Set(['image', 'oembed']);

export async function acquireThumbnail(plan, baseCtx, { deadlineMs = PLAN_DEADLINE_MS } = {}) {
  const deadline = Date.now() + deadlineMs;
  const ctx = { ...baseCtx, remaining: () => Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()) };
  const attempts = [];
  let networkSteps = 0;
  for (const step of plan) {
    const isNetwork = NETWORK_STEPS.has(step.type);
    // 時間切れや候補の出しすぎで登録が終わらないことを避け、手元にある画面とアイコンへは必ず落とせるようにする。
    if (isNetwork && (ctx.remaining() <= 0 || networkSteps >= MAX_NETWORK_STEPS)) {
      attempts.push({ source: step.source, ok: false, error: 'skipped' });
      continue;
    }
    if (isNetwork) networkSteps += 1;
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
