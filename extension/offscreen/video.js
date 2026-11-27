import * as mb from '../vendor/mediabunny.js';
import { PagemarkDb } from '../lib/db.js';
import { Mp4EncryptionScanner } from '../lib/media-policy.js';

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

const fetchWithCookies = (url, init) => fetch(url, { ...init, credentials: 'include' });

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
    source: new mb.UrlSource(job.sourceUrl, { fetchFn: fetchWithCookies, getRetryDelay: (n) => (n < 3 ? 2 ** n : null) }),
  });
  try {
    const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target: new mb.StreamTarget(writable, { chunked: true }) });
    const conversion = await mb.Conversion.init({ input, output, showWarnings: false });
    if (!conversion.isValid) throw new Error('この動画の形式は mp4 にまとめられません');
    conversion.onProgress = report;
    const onAbort = () => conversion.cancel();
    signal.addEventListener('abort', onAbort);
    try {
      await conversion.execute();
    } catch (e) {
      if (signal.aborted || e instanceof mb.ConversionCanceledError) throw new Canceled();
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } finally {
    input.dispose();
  }
}

async function copyMp4(job, writable, signal, report) {
  const res = await fetchWithCookies(job.sourceUrl, { signal });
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
    return { duration: await input.computeDuration(), width: video?.displayWidth ?? null, height: video?.displayHeight ?? null };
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
    const file = await dest.handle.getFile();
    const facts = { ok: true, bytes: file.size, ...(await describe(file)) };
    if (dest.kind === 'folder') return { ...facts, folder: dest.folder, filename: dest.name };
    const blobUrl = URL.createObjectURL(file);
    finished.set(job.id, blobUrl);
    return { ...facts, blobUrl };
  } catch (e) {
    if (dest?.writable) await dest.writable.abort().catch(() => {});
    if (dest?.discard) await dest.discard();
    if (e instanceof Canceled) return { cancelled: true };
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    return { ok: false, error: String(e?.message ?? e) };
  }
}

async function startJob(job) {
  const controller = new AbortController();
  current = { id: job.id, controller };
  const result = await run(job, controller.signal);
  // 結果を Service Worker が受け取るまでは、この仕事を実行中として答える（受け取る前に「止まった」と判定されないように）。
  await chrome.runtime.sendMessage({ type: 'video:finished', id: job.id, ...result }).catch(() => {});
  if (current?.id === job.id) current = null;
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
        if (current) throw new Error('別の動画を保存しています');
        startJob(message.job);
        return { accepted: true };
      case 'video:cancel':
        if (current?.id === message.id) current.controller.abort();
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
