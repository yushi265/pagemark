import { withBody } from './hls-playlist.js';

// 0x47 の位置を探すには、画像に見せかけたヘッダーの後ろに 2 つの TS パケット（188 バイトずつ）が入る長さが要る。
const HEAD_BYTES = 2048;
const RECENT = 20;
const TS_PACKET = 188;
// Mediabunny が MPEG-TS と認めるには、先頭の 0x47 から 188 + 17 バイト要る。
const TS_MIN = TS_PACKET + 17;
const MP4_BOXES = new Set(['ftyp', 'styp', 'moof', 'moov', 'sidx', 'free', 'mdat', 'emsg', 'prft']);

const text = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));
const startsWith = (bytes, signature) => signature.every((b, i) => bytes[i] === b);

function tsSyncAt(bytes) {
  for (let i = 1; i + TS_PACKET < bytes.length; i++) if (bytes[i] === 0x47 && bytes[i + TS_PACKET] === 0x47) return i;
  return -1;
}

function textKind(bytes) {
  const s = text(bytes, 0, 64).replace(/^\xEF\xBB\xBF/, '').trimStart();
  if (s.startsWith('#EXTM3U')) return 'プレイリスト';
  if (/^<\?xml/i.test(s)) return 'XML';
  if (s.startsWith('<')) return 'HTML';
  if (s.startsWith('{') || s.startsWith('[')) return 'JSON';
  return null;
}

function imageKind(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'PNG のヘッダー';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'JPEG のヘッダー';
  if (text(bytes, 0, 4) === 'GIF8') return 'GIF のヘッダー';
  return null;
}

// complete（最後まで受け取ったか）が無いと、受け取っている途中の短い先頭を、途中で切れた TS と取り違える。
export function sniff(bytes, { complete }) {
  if (bytes.length === 0) return { label: complete ? '空' : '受け取る前', media: false };
  const kind = textKind(bytes) ?? imageKind(bytes);
  if (!kind && bytes[0] === 0x47 && (bytes.length <= TS_PACKET || bytes[TS_PACKET] === 0x47)) {
    if (complete && bytes.length < TS_MIN) return { label: '途中で切れた MPEG-TS', media: false };
    return { label: 'MPEG-TS', media: true };
  }
  if (!kind && MP4_BOXES.has(text(bytes, 4, 8))) return { label: 'MP4', media: true };
  if (!kind && text(bytes, 0, 3) === 'ID3') return { label: 'ID3（音声）', media: true };
  const sync = tsSyncAt(bytes);
  const label = kind ?? `不明（${[...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}）`;
  return { label: sync > 0 ? `${label}、0x47 が ${sync + 1} バイト目から` : label, media: false };
}

// 配信元の URL には、ホスト名やトークンなど、人に見せられないものが入る。見せるのはパスの最後のファイル名だけにする。
export function fileNameOf(url) {
  try {
    return new URL(url).pathname.split('/').pop() || '（URL）';
  } catch {
    return '（URL）';
  }
}

export function redactUrls(message) {
  return String(message).replace(/https?:\/\/[^\s"'<>]+/g, (match) => {
    const [, url, tail] = /^(.*?)([:,.)]*)$/.exec(match);
    return fileNameOf(url) + tail;
  });
}

function sizeOf(bytes) {
  if (bytes < 1024) return `${bytes} バイト`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const roleOf = (url) => (fileNameOf(url).endsWith('.m3u8') ? 'プレイリスト' : '動画の切れ端');

function describe(record) {
  const length = record.headers.get('Content-Length');
  const size = length !== null ? Number(length) : record.complete ? record.received : null;
  return [
    `HTTP ${record.status}`,
    record.headers.get('Content-Type')?.split(';')[0].trim(),
    size !== null && Number.isFinite(size) ? sizeOf(size) : null,
    record.redirected ? '転送あり' : null,
    `先頭が ${record.sniffed().label}`,
  ]
    .filter(Boolean)
    .join('、');
}

// Mediabunny のエラーは「形式が分からない」か、URL を丸ごと含む「Error fetching <URL>」しか言わないので、そのままでは原因も分からず、URL も漏れる。
export function traceFetch(fetchFn) {
  const records = [];
  const traced = async (input, init) => {
    const res = await fetchFn(input, init);
    const record = {
      url: res.url || (input instanceof Request ? input.url : String(input)),
      status: res.status,
      headers: res.headers,
      redirected: res.redirected,
      head: new Uint8Array(0),
      received: 0,
      complete: false,
      // Content-Length が 0 なら、Mediabunny は中身を読みに来ないことがある。
      sniffed: () => sniff(record.head, { complete: record.complete || res.headers.get('Content-Length') === '0' }),
    };
    records.push(record);
    if (records.length > RECENT) records.shift();
    if (!res.body) {
      record.complete = true;
      return res;
    }
    const body = res.body.pipeThrough(
      new TransformStream({
        transform(chunk, c) {
          if (record.head.length < HEAD_BYTES) {
            const head = new Uint8Array(Math.min(HEAD_BYTES, record.head.length + chunk.length));
            head.set(record.head);
            head.set(chunk.subarray(0, head.length - record.head.length), record.head.length);
            record.head = head;
          }
          record.received += chunk.length;
          c.enqueue(chunk);
        },
        flush() {
          record.complete = true;
        },
      }),
    );
    return withBody(res, body);
  };

  const explain = (error) => {
    const message = String(error?.message ?? error);
    const fetched = /^Error fetching (\S+): (\d{3})/.exec(message);
    if (fetched) {
      return `${roleOf(fetched[1])}（${fileNameOf(fetched[1])}）を取得できませんでした（HTTP ${fetched[2]}）`;
    }
    if (error?.name === 'UnsupportedInputFormatError') {
      const candidates = records.filter((r) => r.status >= 200 && r.status < 300 && r.sniffed().label !== 'プレイリスト');
      const record = candidates.findLast((r) => !r.sniffed().media) ?? candidates.at(-1);
      if (record) return `${roleOf(record.url)}（${fileNameOf(record.url)}）の中身が動画ではありませんでした（${describe(record)}）`;
    }
    return redactUrls(message);
  };

  const recent = () => records.map((r) => `${fileNameOf(r.url)}: ${describe(r)}`);

  return { fetchFn: traced, explain, recent };
}
