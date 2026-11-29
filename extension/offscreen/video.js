import * as mb from '../vendor/mediabunny.js';
import { PagemarkDb } from '../lib/db.js';
import { Mp4EncryptionScanner, assertReachable } from '../lib/media-policy.js';
import { wholePlaylistFetch } from '../lib/hls-playlist.js';

// ダウンロードフォルダへ保存するときは、ここで組み立ててから Service Worker に downloads.download を頼む。
// 組み立てたファイルはディスク上の OPFS に置き、メモリに全体を持たない。
const TEMP_DIR = 'video-tmp';
const PROGRESS_INTERVAL_MS = 500;

class Refused extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

class Canceled extends Error {}

let current = null;
const finished = new Map();

const STALL_MS = 60_000;

class StallError extends Error {
  constructor() {
    super(`配信元からの受信が ${STALL_MS / 1000} 秒止まったので、保存をやめました`);
    this.name = 'StallError';
  }
}

// 配信元が応答を開いたまま送るのをやめると、期限の無い fetch はいつまでも待ち、後ろの保存もすべて止まる。
// 長い動画の取得は妨げないよう、全体の時間ではなく、受信が止まっている時間で打ち切る。
async function fetchWithStallTimeout(input, init = {}) {
  const controller = new AbortController();
  const outer = init.signal;
  if (outer?.aborted) controller.abort(outer.reason);
  outer?.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
  let timer = 0;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new StallError()), STALL_MS);
  };
  arm();
  let res;
  try {
    res = await fetch(input, { ...init, signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
  if (!res.body) {
    clearTimeout(timer);
    return res;
  }
  arm();
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, c) {
        arm();
        c.enqueue(chunk);
      },
      flush() {
        clearTimeout(timer);
      },
    }),
  );
  const wrapped = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  // 転送後の URL は、プレイリストの相対 URI を解決するのに使われる。
  Object.defineProperty(wrapped, 'url', { value: res.url });
  return wrapped;
}

// Service Worker が保存の前に確かめた後でも、プレイリストが差し替わって別の先を指すことがあるので、取りに行くたびに確かめる。
function fetcherFor(job) {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assertReachable(url, job.pageUrl);
    const res = await fetchWithStallTimeout(input, { ...init, credentials: 'include' });
    assertReachable(res.url || url, job.pageUrl);
    return res;
  };
}

async function tempDir() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(TEMP_DIR, { create: true });
}

// 同じ名前のファイルがあれば上書きせず、「名前 (2).mp4」のように別の名前にする。
async function freeName(dir, filename) {
  const dot = filename.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ''];
  for (let n = 1; ; n++) {
    const name = n === 1 ? filename : `${stem} (${n})${ext}`;
    try {
      await dir.getFileHandle(name);
    } catch (e) {
      if (e.name === 'NotFoundError') return name;
      throw e;
    }
  }
}

// 選んだフォルダに直接書く。createWritable は別の一時ファイルに書き、close() で置き換えるので、
// 途中で失敗しても書きかけの中身は見えない。ただし getFileHandle で作った空のファイルは残るので消す。
async function openDestination(job) {
  if (job.toFolder) {
    const db = await PagemarkDb.open();
    let folder;
    try {
      folder = await db.getVideoFolder();
    } finally {
      db.close();
    }
    if (folder) {
      if ((await folder.queryPermission({ mode: 'readwrite' })) !== 'granted') return { needsPermission: true };
      const name = await freeName(folder, job.filename);
      const handle = await folder.getFileHandle(name, { create: true });
      return {
        kind: 'folder',
        name,
        folder: folder.name,
        handle,
        writable: await handle.createWritable(),
        discard: () => folder.removeEntry(name).catch(() => {}),
      };
    }
  }
  const dir = await tempDir();
  const name = `${job.id}.mp4`;
  const handle = await dir.getFileHandle(name, { create: true });
  return {
    kind: 'temp',
    name,
    handle,
    writable: await handle.createWritable(),
    discard: () => dir.removeEntry(name).catch(() => {}),
  };
}

function progressReporter(id) {
  let last = 0;
  let sentAt = 0;
  return (progress) => {
    const now = Date.now();
    if (progress - last < 0.01 || now - sentAt < PROGRESS_INTERVAL_MS) return;
    last = progress;
    sentAt = now;
    chrome.runtime.sendMessage({ type: 'video:progress', id, progress }).catch(() => {});
  };
}

async function convertHls(job, writable, signal, report) {
  const input = new mb.Input({
    formats: [new mb.HlsInputFormat(), ...mb.ALL_FORMATS],
    source: new mb.UrlSource(job.sourceUrl, {
      fetchFn: wholePlaylistFetch(fetcherFor(job), job.sourceUrl),
      // 中止した後や、取りに行ってはいけない先だったとき、プレイリストが読めない形だったときは取り直さない。
      getRetryDelay: (n, error) =>
        n < 3 && !signal.aborted && !['UnreachableTargetError', 'PlaylistError'].includes(error?.name) ? 2 ** n : null,
    }),
  });
  // 中止は準備（プレイリストやトラックの読み込み）の途中にも届くので、最初から受け取る。
  // cancel() だけでは取得中のセグメントを待つため、取得そのものも打ち切る（Mediabunny では dispose で止める）。
  const stop = () => input.dispose();
  signal.addEventListener('abort', stop);
  try {
    // Mediabunny に任せると、帯域が同じ画質どうしで Service Worker が確かめたのと別の画質を選ぶことがある。
    // 確かめた画質（解像度と帯域）に一番近い映像と、それと組になる音声だけを残す。
    // RESOLUTION の無いプレイリストでは寸法をすぐには返せないので、寸法は非同期で読み、読めなければ帯域だけで比べる。
    const want = job.variant;
    const sameSize = async (t) => {
      if (!want?.width) return false;
      try {
        return (await t.getDisplayWidth()) === want.width && (await t.getDisplayHeight()) === want.height;
      } catch {
        return false;
      }
    };
    const video = await input.getPrimaryVideoTrack({
      sortBy: async (t) => {
        const bitrate = (await t.getBitrate()) ?? 0;
        return [(await sameSize(t)) ? 0 : 1, want && bitrate === want.bandwidth ? 0 : 1, -bitrate];
      },
    });
    const audio = video ? await video.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();
    const keep = (track) => (track === video || track === audio ? {} : { discard: true });
    const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target: new mb.StreamTarget(writable, { chunked: true }) });
    const conversion = await mb.Conversion.init({ input, output, tracks: 'all', video: keep, audio: keep, showWarnings: false });
    if (!conversion.isValid) throw new Error('この動画の形式は mp4 にまとめられません');
    conversion.onProgress = report;
    const onAbort = () => conversion.cancel();
    signal.addEventListener('abort', onAbort);
    try {
      if (signal.aborted) throw new Canceled();
      await conversion.execute();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } catch (e) {
    if (signal.aborted) throw new Canceled();
    throw e;
  } finally {
    signal.removeEventListener('abort', stop);
    input.dispose();
  }
}

async function copyMp4(job, writable, signal, report) {
  const res = await fetcherFor(job)(job.sourceUrl, { signal });
  if (!res.ok) throw new Error(`取得できませんでした（HTTP ${res.status}）`);
  const total = Number(res.headers.get('content-length')) || 0;
  const scanner = new Mp4EncryptionScanner();
  const reader = res.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      // 暗号化された mp4 は、ファイルとしては保存できても再生できない（DRM）ので、気づいた時点で断る。
      if (scanner.push(value) === 'encrypted') throw new Refused('drm');
      await writable.write(value);
      received += value.length;
      if (total > 0) report(received / total);
    }
  } catch (e) {
    if (signal.aborted) throw new Canceled();
    throw e;
  } finally {
    reader.releaseLock();
  }
  await writable.close();
}

async function describe(file) {
  const input = new mb.Input({ formats: mb.ALL_FORMATS, source: new mb.BlobSource(file) });
  try {
    const video = await input.getPrimaryVideoTrack();
    return {
      mp4: (await input.getFormat()) instanceof mb.IsobmffInputFormat,
      duration: await input.computeDuration(),
      width: video ? await video.getDisplayWidth() : null,
      height: video ? await video.getDisplayHeight() : null,
    };
  } catch {
    return {};
  } finally {
    input.dispose();
  }
}

async function run(job, signal) {
  let dest = null;
  try {
    dest = await openDestination(job);
    if (dest.needsPermission) return { needsPermission: true };
    const report = progressReporter(job.id);
    if (job.kind === 'hls') await convertHls(job, dest.writable, signal, report);
    else await copyMp4(job, dest.writable, signal, report);
    // 中止が仕上げの直前に届いたときも、中止として扱う（記録は中止なので、ファイルを残さない）。
    if (signal.aborted) throw new Canceled();
    const file = await dest.handle.getFile();
    const { mp4, ...facts } = await describe(file);
    // ログインし直しを求める HTML や、拡張子だけ .mp4 の別形式（WebM など）を、mp4 として保存したことにしない。
    if (job.kind === 'mp4' && !(mp4 && facts.width)) throw new Error('取得した中身が動画（mp4）ではありませんでした');
    const result = { ok: true, bytes: file.size, ...facts };
    if (dest.kind === 'folder') return { ...result, folder: dest.folder, filename: dest.name };
    const blobUrl = URL.createObjectURL(file);
    finished.set(job.id, blobUrl);
    return { ...result, blobUrl };
  } catch (e) {
    if (dest?.writable) await dest.writable.abort().catch(() => {});
    if (dest?.discard) await dest.discard();
    if (e instanceof Canceled) return { cancelled: true };
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    return { ok: false, error: String(e?.message ?? e) };
  }
}

// 結果を Service Worker が受け取るまでは video:current にこの仕事を答える（受け取る前に「止まった」と判定されないように）。
// 一方で、結果を受け取った Service Worker は応答する前に次の仕事を頼んでくるので、終わった仕事は次を妨げない。
async function startJob(job) {
  const controller = new AbortController();
  const job$ = { id: job.id, controller, finished: false, done: null };
  current = job$;
  job$.done = run(job, controller.signal).finally(() => {
    job$.finished = true;
  });
  const result = await job$.done;
  await chrome.runtime.sendMessage({ type: 'video:finished', id: job.id, ...result }).catch(() => {});
  if (current === job$) current = null;
}

async function release(id) {
  const url = finished.get(id);
  if (url) URL.revokeObjectURL(url);
  finished.delete(id);
  const dir = await tempDir();
  await dir.removeEntry(`${id}.mp4`).catch(() => {});
}

// 前に開いていた document が途中で閉じられると、組み立て途中や保存待ちのファイルが残る。開いた時点では誰も使っていない。
async function cleanTemp() {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(TEMP_DIR, { recursive: true }).catch(() => {});
}

const ready = cleanTemp();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return undefined;
  const reply = (async () => {
    await ready;
    switch (message.type) {
      case 'video:start':
        if (current && !current.finished) throw new Error('別の動画を保存しています');
        startJob(message.job);
        return { accepted: true };
      case 'video:cancel':
        // 書きかけのファイルを消し終えるまで答えない（答えた直後に document が閉じられると、片付けが途中で止まる）。
        if (current?.id === message.id) {
          current.controller.abort();
          await current.done;
        }
        return { ok: true };
      case 'video:current':
        return current?.id ?? null;
      case 'video:release':
        await release(message.id);
        return { ok: true };
      default:
        throw new Error(`unknown message: ${message.type}`);
    }
  })();
  reply.then(sendResponse, (e) => sendResponse({ error: String(e?.message ?? e) }));
  return true;
});
