// RFC 8216 の属性リスト。値に引用符付きの文字列（カンマを含みうる）と、それ以外の値がある。
export function parseAttributes(text) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const raw = m[2];
    out[m[1]] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
  }
  return out;
}

function keyOf(attrs, baseUrl) {
  return {
    method: attrs.METHOD ?? 'NONE',
    keyFormat: attrs.KEYFORMAT ?? 'identity',
    url: attrs.URI ? new URL(attrs.URI, baseUrl).href : null,
  };
}

function tagValue(line, tag) {
  return line.slice(tag.length + 1);
}

export class PlaylistError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlaylistError';
  }
}

// RFC 8216 の改行は LF か CRLF だが、hls.js などのプレイヤーは CR だけの改行や先頭の BOM も読むので、それに合わせる。
function meaningfulLines(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .map((line, i) => ({ no: i + 1, text: line.trim() }))
    .filter((l) => l.text && !(l.text.startsWith('#') && !l.text.startsWith('#EXT')));
}

const head = (text) => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

// 変数（#EXT-X-DEFINE）を使う URI は、置き換える前に URL として解決すると {$名前} が壊れるので、そのまま渡す。
const absolute = (uri, baseUrl) => (uri.includes('{$') ? uri : new URL(uri, baseUrl).href);

// Mediabunny は #EXT-X-STREAM-INF の次の行をそのまま画質の URI とみなす。hls.js は間のタグやコメントを飛ばして次の URI を使うので、
// その読み方に合わせて URI をタグの直後へ寄せる（間にあったタグは URI の後ろに残す）。
// Mediabunny は相対 URI を URL の規則とは違う独自のつなぎ方で解決し、包み直した応答では転送前の URL を基準にもする。
// プレイリストの中の URI（画質・音声・セグメント・初期化セグメント・鍵）をすべて転送後の URL を基準に絶対 URL にしておけば、
// 保存前の確認と保存とで同じ先を取りに行き、wholePlaylistFetch が覚えた URL と Mediabunny が取りに行く URL も一致する。
export function normalizePlaylist(text, baseUrl) {
  const lines = meaningfulLines(text);
  if (lines[0]?.text !== '#EXTM3U') throw new PlaylistError('HLS のプレイリストではありません');
  const noUri = (line) => new PlaylistError(`プレイリストの ${line.no} 行目「${head(line.text)}」の後に、画質のプレイリストの URL がありません`);
  const out = [];
  let held = null;
  for (const line of lines) {
    if (line.text.startsWith('#EXT-X-STREAM-INF:')) {
      if (held) throw noUri(held.line);
      held = { line, tags: [] };
    } else if (held && line.text.startsWith('#')) {
      held.tags.push(line.text);
    } else if (held) {
      out.push(held.line.text, absolute(line.text, baseUrl), ...held.tags);
      held = null;
    } else if (line.text.startsWith('#')) {
      out.push(line.text.replace(/([:,])URI="([^"]*)"/, (_, sep, uri) => `${sep}URI="${absolute(uri, baseUrl)}"`));
    } else {
      out.push(absolute(line.text, baseUrl));
    }
  }
  if (held) throw noUri(held.line);
  return `${out.join('\n')}\n`;
}

// 音声のグループ名は #EXT-X-DEFINE の変数で書かれることがあり、Mediabunny は置き換えてから画質と音声を組にする。
// 同じ組み方をしないと、保存前の確認と保存とで組になる音声が食い違う。IMPORT・QUERYPARAM の変数はここでは値が分からないので残す。
function substituter(lines) {
  const values = new Map();
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DEFINE:')) continue;
    const attrs = parseAttributes(tagValue(line, '#EXT-X-DEFINE'));
    if (attrs.NAME !== undefined && attrs.VALUE !== undefined) values.set(attrs.NAME, attrs.VALUE);
  }
  return (value) => value?.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (raw, name) => values.get(name) ?? raw) ?? null;
}

export function parsePlaylist(text, baseUrl) {
  const lines = normalizePlaylist(text, baseUrl).split('\n').filter(Boolean);
  const resolve = (uri) => new URL(uri, baseUrl).href;
  const substitute = substituter(lines);

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'))) {
    const variants = [];
    const renditions = [];
    const sessionKeys = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseAttributes(tagValue(line, '#EXT-X-STREAM-INF'));
        const uri = lines[i + 1];
        const [width, height] = (attrs.RESOLUTION ?? '').split('x').map(Number);
        variants.push({
          index: variants.length,
          url: resolve(uri),
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          width: width || null,
          height: height || null,
          audioGroup: substitute(attrs.AUDIO),
        });
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttributes(tagValue(line, '#EXT-X-MEDIA'));
        if (attrs.URI) renditions.push({ type: attrs.TYPE, groupId: substitute(attrs['GROUP-ID']), url: resolve(attrs.URI) });
      } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
        sessionKeys.push(keyOf(parseAttributes(tagValue(line, '#EXT-X-SESSION-KEY')), baseUrl));
      }
    }
    return { type: 'master', variants, renditions, sessionKeys };
  }

  const segmentUrls = [];
  const keys = [];
  const mapUrls = [];
  const maps = [];
  let duration = 0;
  let endList = false;
  let playlistType = null;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) duration += Number.parseFloat(tagValue(line, '#EXTINF')) || 0;
    else if (line.startsWith('#EXT-X-KEY:')) keys.push(keyOf(parseAttributes(tagValue(line, '#EXT-X-KEY')), baseUrl));
    else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(tagValue(line, '#EXT-X-MAP'));
      if (attrs.URI) {
        mapUrls.push(resolve(attrs.URI));
        // 初期化部分とメディアを 1 つのファイルに入れた fMP4 では、BYTERANGE（長さ@位置）が初期化部分を指す。
        const [length, offset] = (attrs.BYTERANGE ?? '').split('@').map(Number);
        maps.push({ url: resolve(attrs.URI), range: length > 0 ? { offset: offset || 0, length } : null });
      }
    } else if (line === '#EXT-X-ENDLIST') endList = true;
    else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) playlistType = tagValue(line, '#EXT-X-PLAYLIST-TYPE').trim();
    else if (!line.startsWith('#')) segmentUrls.push(resolve(line));
  }
  return {
    type: 'media',
    // ENDLIST も VOD の指定も無いプレイリストは、後からセグメントが足される（ライブ）。
    live: !endList && playlistType !== 'VOD',
    duration,
    segmentUrls,
    keys,
    mapUrls,
    maps,
  };
}

// 最高画質に固定する。BANDWIDTH が同じなら画素数の多いほうを選ぶ。
export function bestVariant(variants) {
  let best = null;
  for (const v of variants) {
    const area = (v.width ?? 0) * (v.height ?? 0);
    const bestArea = best ? (best.width ?? 0) * (best.height ?? 0) : -1;
    if (!best || v.bandwidth > best.bandwidth || (v.bandwidth === best.bandwidth && area > bestArea)) best = v;
  }
  return best;
}

// 保存前の確認（media-inspect）で確かめた画質。確かめた後にマスターが差し替わって見つからなければ、確認と同じ選び方で選び直す。
function chosenVariant(variants, want) {
  const same = (v) => v.bandwidth === want.bandwidth && v.width === want.width && v.height === want.height;
  return (want && variants.find(same)) ?? bestVariant(variants);
}

// 値の分からない変数が残ったグループ名は、組になるかを決められないので、消さずに残す。
export function pairs(audioGroup, groupId) {
  if (audioGroup === null || groupId === null) return false;
  return audioGroup === groupId || audioGroup.includes('{$') || groupId.includes('{$');
}

// CODECS の無いマスターでは、Mediabunny はコーデックを知るために全部の画質（I フレームだけの画質も）の最初のセグメントを読みに行き、
// 確かめていない画質が動画でないものを返すだけで保存全体が失敗する。確かめた画質と、それと組になる音声だけを残す。
// 映像の別アングル（TYPE=VIDEO）や字幕は、保存前の確認で見ていないので残さない。
function onlyVariant(text, variant) {
  const lines = text.split('\n').filter(Boolean);
  const substitute = substituter(lines);
  const out = [];
  let index = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      index++;
      if (index === variant.index) out.push(line, lines[i + 1]);
      i++;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(tagValue(line, '#EXT-X-MEDIA'));
      if (attrs.TYPE === 'AUDIO' && pairs(variant.audioGroup, substitute(attrs['GROUP-ID']))) out.push(line);
    } else if (!line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      out.push(line);
    }
  }
  return `${out.join('\n')}\n`;
}

// 包み直すと Response の url と redirected が消える。Mediabunny は redirected を見て、転送後の URL を相対 URI の基準にする。
export function withBody(res, body, init = { status: res.status, statusText: res.statusText, headers: res.headers }) {
  const wrapped = new Response(body, init);
  Object.defineProperty(wrapped, 'url', { value: res.url });
  Object.defineProperty(wrapped, 'redirected', { value: res.redirected });
  return wrapped;
}

// Mediabunny はプレイリストも Range（bytes=0-）で取り、206 の Content-Length などから大きさを決めるので、
// Range に一部だけを返す配信ではプレイリストが途中で切れる。プレイリストだけは Range を付けずに全体を取り、整えてから渡す。
// want は保存前に確かめた画質（{ width, height, bandwidth }）。マスターにはその画質と、組になる音声だけを残す。
export function wholePlaylistFetch(fetchFn, masterUrl, want = null) {
  const playlists = new Set([masterUrl]);
  return async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!playlists.has(url)) return fetchFn(input, init);
    const headers = new Headers(init.headers);
    headers.delete('Range');
    const res = await fetchFn(url, { ...init, headers });
    if (!res.ok) return res;
    const base = res.url || url;
    let text = normalizePlaylist(await res.text(), base);
    const parsed = parsePlaylist(text, base);
    if (parsed.type === 'master') {
      const variant = chosenVariant(parsed.variants, want);
      if (variant) {
        text = onlyVariant(text, variant);
        playlists.add(variant.url);
        for (const r of parsed.renditions) if (r.type === 'AUDIO' && pairs(variant.audioGroup, r.groupId)) playlists.add(r.url);
      }
    }
    return withBody(res, text, {
      status: 200,
      headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/vnd.apple.mpegurl' },
    });
  };
}
