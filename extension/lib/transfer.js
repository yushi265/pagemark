import { buildBookmarkRecord, buildLaterRecord, ValidationError } from './db.js';
import { truncateUtf8, MAX_TEXT_BYTES } from './search-index.js';
import { sanitizeSettings } from './settings.js';
import { cleanTagName, uniqueTagNames } from './tags.js';
import { sanitizeFileName } from './media-policy.js';
import { TRANSITIONS, isActive } from './video-status.js';
import { parseDismissed, dismissedEntries } from './dismissed.js';

export const EXPORT_FORMAT = 'pagemark';
export const EXPORT_VERSION = 3;
// 版 1 はタグが、版 2 は動画の記録が無いだけなので、そのまま読める。
// ×の一覧（dismissed）とあとで見る（later）は版を上げずに足した。版を上げると、知らない前の pagemark が新しいファイルを読めなくなる。
const READABLE_VERSIONS = [1, 2, 3];
const VIDEO_KINDS = ['hls', 'mp4'];

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

function base64ToBlob(data, type) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function thumbToJson(thumb, kind) {
  return thumb?.blob ? { kind, type: thumb.blob.type, width: thumb.width, height: thumb.height, data: await blobToBase64(thumb.blob) } : null;
}

// 画像が読めない項目も、画像なしとして残す（項目ごと捨てると、ページの記録まで失う）。
function thumbFromJson(t, kind) {
  if (!kind || typeof t?.data !== 'string') return null;
  try {
    return { blob: base64ToBlob(t.data, str(t.type) || 'image/webp'), kind, width: num(t.width, null), height: num(t.height, null) };
  } catch {
    return null;
  }
}

// 数千件・サムネイル込みを 1 つの文字列や文字列の配列で持つとメモリを圧迫するため、件ごとに Blob にして連ねる（大きな Blob はブラウザがディスクへ逃がせる）。
export async function exportData(db, { now = Date.now(), settings = null, dismissed = {} } = {}) {
  const { folders, tags, bookmarks } = await db.snapshotIndex();
  const folderName = (await db.getVideoFolder())?.name ?? (await db.getVideoFolderHint())?.name ?? null;
  // タグの ID は読み込み先で名前から引き直すので、ファイルには名前で書く（手で直しても読める）。
  const tagNames = new Map(tags.map((t) => [t.id, t.name]));
  const parts = [
    `{"format":${JSON.stringify(EXPORT_FORMAT)},"version":${EXPORT_VERSION},"exportedAt":${JSON.stringify(new Date(now).toISOString())},`,
    `"settings":${JSON.stringify(settings ? sanitizeSettings(settings) : null)},`,
    `"videoFolder":${JSON.stringify(folderName ? { name: folderName } : null)},`,
    `"dismissed":${JSON.stringify(dismissedEntries(dismissed))},`,
    `"folders":${JSON.stringify(folders)},`,
    `"tags":${JSON.stringify(tags.map((t) => ({ name: t.name, createdAt: t.createdAt })))},"bookmarks":[`,
  ];
  let count = 0;
  for await (const { record, text, thumb, link, videos } of db.iterateBookmarkEntries(bookmarks)) {
    const { tagIds, ...rest } = record;
    const item = {
      ...rest,
      tags: tagIds.map((id) => tagNames.get(id)).filter(Boolean),
      text,
      thumbnail: await thumbToJson(thumb, thumb?.kind),
      linkCheck: link ? { ...link, id: undefined } : null,
      // 動画のファイルは入れない。ダウンロードの ID はこのブラウザの履歴でしか意味を持たず、
      // ダウンロード先の絶対パスは利用者名などを含むうえ、戻した画面では使わない。
      videos: videos.map(({ bookmarkId, pageKey, downloadId, progress, dest, ...v }) => ({
        ...v,
        dest: dest?.type === 'downloads' ? { type: 'downloads' } : dest,
      })),
    };
    parts.push(new Blob([`${count > 0 ? ',' : ''}${JSON.stringify(item)}`]));
    count += 1;
  }
  parts.push('],"later":[');
  let laterCount = 0;
  for await (const { record, thumb } of db.iterateLaterEntries()) {
    const { id, key, thumbKind, ...rest } = record;
    const item = { id, ...rest, thumbnail: await thumbToJson(thumb, thumbKind) };
    parts.push(new Blob([`${laterCount > 0 ? ',' : ''}${JSON.stringify(item)}`]));
    laterCount += 1;
  }
  parts.push(']}');
  return { blob: new Blob(parts, { type: 'application/json' }), count, laterCount };
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function num(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

const MAX_TIME = 8.64e15;

function time(v, fallback) {
  return Number.isFinite(v) && Math.abs(v) <= MAX_TIME ? v : fallback;
}

// 親をたどって循環するフォルダはルートから見えず、たどる処理も止まらなくなるため、循環を作る親子関係は切る。
function breakCycles(folders) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  for (const f of folders) {
    const seen = new Set([f.id]);
    let cur = f.parentId ? byId.get(f.parentId) : null;
    while (cur) {
      if (cur.id === f.id) {
        f.parentId = null;
        break;
      }
      // 循環の外から循環へぶら下がっているだけのフォルダまで切ると、正しい置き場所を失う。
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
  }
}

function httpUrl(v) {
  try {
    return /^https?:$/.test(new URL(v).protocol) ? v : null;
  } catch {
    return null;
  }
}

function parseDest(d) {
  if (d?.type === 'downloads') return { type: 'downloads' };
  if (d?.type === 'folder' && typeof d.folder === 'string') return { type: 'folder', folder: d.folder };
  return null;
}

// 書き出した時点で保存の途中だった記録は、このブラウザでは続きを取れないので失敗として戻す。
function parseVideo(v) {
  const sourceUrl = httpUrl(v?.sourceUrl);
  const pageUrl = httpUrl(v?.pageUrl);
  // 拡張が付けた保存名はホスト名・タイトル・日時をつなぐので、既定の上限で切ると日時と拡張子を失う。
  const filename = sanitizeFileName(v?.filename, 255);
  if (typeof v?.id !== 'string' || !/^[\w-]{1,64}$/.test(v.id) || !sourceUrl || !pageUrl || !VIDEO_KINDS.includes(v.kind) || !filename) return null;
  if (typeof v.status !== 'string' || !Object.hasOwn(TRANSITIONS, v.status)) return null;
  const interrupted = isActive(v);
  const status = interrupted ? 'failed' : v.status;
  const error = interrupted
    ? { reason: 'restored' }
    : v.error && typeof v.error === 'object'
      ? { reason: typeof v.error.reason === 'string' ? v.error.reason : null, message: typeof v.error.message === 'string' ? v.error.message : null }
      : null;
  const headers = {};
  for (const name of ['referer', 'origin']) {
    const value = v.headers?.[name];
    if (typeof value === 'string' || value === null) headers[name] = value;
  }
  return {
    id: v.id,
    pageUrl,
    sourceUrl,
    kind: v.kind,
    filename,
    headers,
    status,
    progress: status === 'done' ? 1 : 0,
    bytes: num(v.bytes, null),
    duration: num(v.duration, null),
    width: num(v.width, null),
    height: num(v.height, null),
    dest: status === 'done' ? parseDest(v.dest) : null,
    error: status === 'failed' ? error : null,
    downloadId: null,
    restored: true,
    createdAt: time(v.createdAt, Date.now()),
    updatedAt: time(v.updatedAt, Date.now()),
  };
}

export function parseExport(json) {
  let data;
  try {
    data = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    throw new ValidationError('JSON として読めません');
  }
  if (data?.format !== EXPORT_FORMAT) throw new ValidationError('pagemark の書き出しファイルではありません');
  if (!READABLE_VERSIONS.includes(data.version)) throw new ValidationError(`対応していない版です（version ${data.version}）`);
  if (!Array.isArray(data.folders) || !Array.isArray(data.bookmarks)) throw new ValidationError('ファイルの中身が壊れています');
  if (data.tags !== undefined && !Array.isArray(data.tags)) throw new ValidationError('ファイルの中身が壊れています');
  if (data.dismissed !== undefined && !Array.isArray(data.dismissed)) throw new ValidationError('ファイルの中身が壊れています');
  if (data.later !== undefined && !Array.isArray(data.later)) throw new ValidationError('ファイルの中身が壊れています');
  const tags = [];
  for (const t of data.tags ?? []) {
    const name = cleanTagName(typeof t?.name === 'string' ? t.name : '');
    if (name) tags.push({ name, createdAt: time(t.createdAt, Date.now()) });
  }

  const folders = data.folders.map((f) => {
    // 空文字や "__" で始まる ID は一覧の「すべて」「フォルダなし」と区別できず、選んでも中身を出せない。
    if (typeof f?.id !== 'string' || f.id === '' || f.id.startsWith('__') || !str(f.name).trim()) {
      throw new ValidationError('フォルダのデータが壊れています');
    }
    return { id: f.id, name: f.name.trim(), parentId: typeof f.parentId === 'string' && f.parentId !== '' ? f.parentId : null, createdAt: time(f.createdAt, Date.now()) };
  });
  const folderIds = new Set(folders.map((f) => f.id));
  if (folderIds.size !== folders.length) throw new ValidationError('同じ ID のフォルダが複数あります');
  for (const f of folders) if (f.parentId && !folderIds.has(f.parentId)) f.parentId = null;
  breakCycles(folders);
  const bookmarkIds = new Set();

  const entries = [];
  const invalid = [];
  for (const b of data.bookmarks) {
    let record;
    try {
      record = buildBookmarkRecord({
        // 同じ ID が重なると後の項目が前の項目を上書きし、付随データが別ページのものになるため振り直す。
        id: typeof b?.id === 'string' && b.id !== '' && !bookmarkIds.has(b.id) ? b.id : crypto.randomUUID(),
        url: str(b?.url),
        title: str(b?.title),
        siteName: str(b?.siteName),
        folderId: typeof b?.folderId === 'string' && folderIds.has(b.folderId) ? b.folderId : null,
        favorite: b?.favorite === true,
        createdAt: time(b?.createdAt, Date.now()),
        updatedAt: time(b?.updatedAt, Date.now()),
      }, { thumbKind: b?.thumbnail ? str(b.thumbnail.kind) || null : null });
    } catch {
      invalid.push(str(b?.url) || '(URL なし)');
      continue;
    }
    bookmarkIds.add(record.id);
    const thumb = thumbFromJson(b.thumbnail, record.thumbKind);
    if (!thumb) record.thumbKind = null;
    const lc = b.linkCheck;
    const link = lc && typeof lc.state === 'string' && Number.isFinite(lc.checkedAt) && Math.abs(lc.checkedAt) <= MAX_TIME
      ? { state: lc.state, status: num(lc.status, null), location: typeof lc.location === 'string' ? lc.location : null, method: str(lc.method), checkedAt: lc.checkedAt }
      : null;
    const tagNames = Array.isArray(b.tags) ? uniqueTagNames(b.tags.filter((n) => typeof n === 'string')) : [];
    const videos = Array.isArray(b.videos) ? b.videos.map(parseVideo).filter(Boolean) : [];
    entries.push({ record, tags: tagNames, text: truncateUtf8(str(b.text), MAX_TEXT_BYTES), thumb, link, videos });
  }
  const videoFolder = typeof data.videoFolder?.name === 'string' && data.videoFolder.name.trim() ? { name: data.videoFolder.name } : null;
  // ×の一覧を持たない前のファイルは null にして、読み込みで手元の×に触れない（置き換えでも空にしない）。
  const dismissed = data.dismissed ? parseDismissed(data.dismissed) : null;
  // あとで見るを持たない前のファイルも null にして、読み込みで手元のあとで見るに触れない。
  const later = data.later ? parseLater(data.later, invalid) : null;
  return { folders, tags, entries, invalid, settings: data.settings ? sanitizeSettings(data.settings) : null, videoFolder, dismissed, later };
}

function parseLater(items, invalid) {
  const ids = new Set();
  const later = [];
  for (const l of items) {
    let record;
    try {
      record = buildLaterRecord({
        id: typeof l?.id === 'string' && l.id !== '' && !ids.has(l.id) ? l.id : crypto.randomUUID(),
        url: str(l?.url),
        title: str(l?.title),
        siteName: str(l?.siteName),
        needsThumb: l?.needsThumb === true,
        createdAt: time(l?.createdAt, Date.now()),
        updatedAt: time(l?.updatedAt, Date.now()),
      }, { thumbKind: l?.thumbnail ? str(l.thumbnail.kind) || null : null });
    } catch {
      invalid.push(str(l?.url) || '(URL なし)');
      continue;
    }
    ids.add(record.id);
    const thumb = thumbFromJson(l.thumbnail, record.thumbKind);
    // 画像を失った項目は、次にそのページを開いたときに取り直す。
    if (!thumb) Object.assign(record, { thumbKind: null, needsThumb: true });
    later.push({ record, thumb });
  }
  return later;
}

export async function importData(db, parsed, mode) {
  if (mode !== 'add' && mode !== 'replace') throw new ValidationError('読み込み方法が不正です');
  const { folders, tags = [], videoFolder = null } = parsed;
  let { entries, later = null } = parsed;
  if (mode === 'add') {
    // 既存と同じ ID のブックマークを上書きしないよう、追加では新しい ID を振る。
    const reId = (e) => ({ ...e, record: { ...e.record, id: crypto.randomUUID() } });
    entries = entries.map(reId);
    later = later?.map(reId) ?? null;
  }
  const result = await db.importRecords({ folders, tags, entries, videoFolder, later }, mode);
  return { ...result, invalid: parsed.invalid ?? [] };
}
