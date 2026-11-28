import { hostnameOf, isPrivateHost } from './url.js';

export const REFUSALS = Object.freeze({
  youtube: 'YouTube の動画は保存できません',
  drm: '著作権保護（DRM）付きの動画は保存できません',
  live: 'ライブ配信の保存にはまだ対応していません',
  encryption: 'この暗号化方式（SAMPLE-AES）の動画の保存にはまだ対応していません',
});

export class UnreachableTargetError extends Error {
  constructor(message = 'LAN 内のアドレスを指す動画は保存できません') {
    super(message);
    this.name = 'UnreachableTargetError';
  }
}

// プレイリストの中の URL はページ（第三者）が自由に書けるので、拡張の権限と Cookie で取りに行くと、ページ自身からは
// 届かない LAN 内の機器へ要求を送らせられてしまう。LAN 内のページの動画でない限り LAN 内のアドレスには取りに行かない。
export function assertReachable(url, pageUrl) {
  const target = new URL(url);
  if (!/^https?:$/.test(target.protocol)) throw new UnreachableTargetError('http(s) 以外の動画は保存できません');
  if (isPrivateHost(target.hostname) && !isPrivateHost(new URL(pageUrl).hostname)) throw new UnreachableTargetError();
}

const YOUTUBE_DOMAINS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'googlevideo.com'];

export function isYouTubeUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return YOUTUBE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

// 鍵をそのまま配る（KEYFORMAT が identity の）ときだけ DRM ではない。Widevine・FairPlay・PlayReady などの鍵形式は、
// 方式を問わず DRM として断る。
export function isDrmKey({ method, keyFormat }) {
  if (method === 'NONE') return false;
  return keyFormat !== 'identity';
}

// DRM ではないが、Mediabunny が復号できない暗号化（identity の SAMPLE-AES など）。DRM と言って断ると誤りになる。
export function isUnsupportedKey({ method, keyFormat }) {
  return method !== 'NONE' && method !== 'AES-128' && keyFormat === 'identity';
}

const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
const MP4_TYPES = ['video/mp4', 'video/x-m4v'];

// hls.js などは fMP4 のセグメントも .mp4 で取りに行くため、mp4 の直リンクは <video> が読み込んだもの（type: media）に限る。
export function mediaKindOf({ url, type, contentType }) {
  let path;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const ct = contentTypeOf(contentType);
  if (path.endsWith('.m3u8') || path.endsWith('.m3u') || HLS_TYPES.includes(ct)) return 'hls';
  if (type === 'media' && (path.endsWith('.mp4') || path.endsWith('.m4v') || MP4_TYPES.includes(ct))) return 'mp4';
  return null;
}

function contentTypeOf(value) {
  return String(value ?? '').split(';')[0].trim().toLowerCase();
}

const GENERIC_TYPES = ['', 'text/plain', 'application/octet-stream', 'binary/octet-stream'];
const PLAYLIST_WORDS = /m3u|hls|playlist|manifest|master/;
const NOT_PLAYLIST_EXT = /\.(js|mjs|json|html?|css|xml|mpd|ts|m4s|m4a|m4v|mp4|aac|mp3|vtt|webvtt|srt|key|bin|png|jpe?g|gif|webp|svg|woff2?)$/;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

// プレイリストを text/plain などの汎用の型で、.m3u8 の付かない URL から返す配信がある。URL と型だけでは決められないので、
// 中身（#EXTM3U）を確かめる候補にする。どの要求でも中身を取りに行かないよう、プレイリストらしい語を含む URL に限る。
export function mightBePlaylist({ url, type, contentType, bytes = null }) {
  if (type !== 'xmlhttprequest' && type !== 'other') return false;
  if (!GENERIC_TYPES.includes(contentTypeOf(contentType))) return false;
  if (bytes != null && bytes > MAX_PLAYLIST_BYTES) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const path = u.pathname.toLowerCase();
  if (NOT_PLAYLIST_EXT.test(path)) return false;
  return PLAYLIST_WORDS.test(`${path}${u.search.toLowerCase()}`);
}

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'mvex', 'moof', 'traf', 'sinf', 'schi', 'edts']);
const ENCRYPTION_BOXES = new Set(['encv', 'enca', 'pssh', 'tenc']);

function fourcc(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function readBoxHeader(bytes, at, end) {
  if (at + 8 > end) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = view.getUint32(at);
  const type = fourcc(bytes, at + 4);
  let header = 8;
  const toEnd = size === 0;
  if (size === 1) {
    if (at + 16 > end) return null;
    size = Number(view.getBigUint64(at + 8));
    header = 16;
  } else if (size === 0) {
    size = end - at;
  }
  if (size < header) return null;
  return { type, size, header, toEnd };
}

// 初期化セグメントや moov の中に、暗号化されたサンプルの記述（encv・enca）や DRM の鍵情報（pssh・tenc）があるか。
export function hasEncryptedTracks(bytes, start = 0, end = bytes.length) {
  for (let at = start; at < end; ) {
    const box = readBoxHeader(bytes, at, end);
    if (!box) return false;
    const boxEnd = Math.min(at + box.size, end);
    if (ENCRYPTION_BOXES.has(box.type)) return true;
    if (CONTAINER_BOXES.has(box.type) && hasEncryptedTracks(bytes, at + box.header, boxEnd)) return true;
    // stsd は版・フラグ・項目数の 8 バイトの後に、サンプル記述（avc1・encv など）が並ぶ。
    if (box.type === 'stsd' && hasEncryptedTracks(bytes, at + box.header + 8, boxEnd)) return true;
    at += box.size;
  }
  return false;
}

// 受け取りながら保存する mp4 の、最初の moov（断片化 mp4 なら最初の moof まで）を見て、暗号化されているかを決める。
// moov がファイルの最後にあるものも、その位置まで読んだ時点で判定できる。
export class Mp4EncryptionScanner {
  constructor({ maxBoxBytes = 64 * 1024 * 1024 } = {}) {
    this.maxBoxBytes = maxBoxBytes;
    this.verdict = null;
    this.offset = 0;
    this.pending = new Uint8Array(0);
    this.skip = 0;
  }

  // 'encrypted' か 'clear' が決まったらそれを、まだなら null を返す。
  push(chunk) {
    if (this.verdict) return this.verdict;
    let data = chunk;
    while (data.length > 0 && !this.verdict) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, data.length);
        this.skip -= n;
        data = data.subarray(n);
        continue;
      }
      const joined = new Uint8Array(this.pending.length + data.length);
      joined.set(this.pending);
      joined.set(data, this.pending.length);
      this.pending = joined;
      data = new Uint8Array(0);
      const box = readBoxHeader(this.pending, 0, this.pending.length);
      if (!box) {
        if (this.pending.length >= 16) this.verdict = 'clear';
        break;
      }
      if (box.type === 'moov' || box.type === 'moof') {
        if (box.size > this.maxBoxBytes) {
          this.verdict = 'clear';
          break;
        }
        if (this.pending.length < box.size) break;
        this.verdict = hasEncryptedTracks(this.pending, 0, box.size) ? 'encrypted' : 'clear';
        break;
      }
      // 最後まで続く箱（サイズ 0）の後ろに moov は来ない。
      if (box.toEnd) {
        this.verdict = 'clear';
        break;
      }
      const rest = this.pending.subarray(Math.min(box.size, this.pending.length));
      this.skip = Math.max(0, box.size - this.pending.length);
      this.pending = new Uint8Array(0);
      data = rest;
    }
    return this.verdict;
  }
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

// Windows でも使える名前にする（予約文字・制御文字・末尾のピリオドや空白を除き、長すぎる名前を切る）。
export function sanitizeFileName(name, maxLength = 120) {
  const cleaned = String(name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...cleaned].slice(0, maxLength).join('').replace(/[. ]+$/, '');
}

export function videoFileName({ pageUrl, title, at = Date.now() }) {
  const d = new Date(at);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const parts = [sanitizeFileName(hostnameOf(pageUrl), 60), sanitizeFileName(title, 80), stamp].filter(Boolean);
  return `${parts.join('-')}.mp4`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
