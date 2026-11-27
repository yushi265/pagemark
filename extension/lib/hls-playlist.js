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

export function parsePlaylist(text, baseUrl) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0]?.replace(/^﻿/, '') !== '#EXTM3U') throw new PlaylistError('HLS のプレイリストではありません');
  const resolve = (uri) => new URL(uri, baseUrl).href;

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'))) {
    const variants = [];
    const renditions = [];
    const sessionKeys = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseAttributes(tagValue(line, '#EXT-X-STREAM-INF'));
        const uri = lines.slice(i + 1).find((l) => !l.startsWith('#'));
        if (!uri) continue;
        const [width, height] = (attrs.RESOLUTION ?? '').split('x').map(Number);
        variants.push({
          url: resolve(uri),
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          width: width || null,
          height: height || null,
          audioGroup: attrs.AUDIO ?? null,
        });
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttributes(tagValue(line, '#EXT-X-MEDIA'));
        if (attrs.URI) renditions.push({ type: attrs.TYPE, groupId: attrs['GROUP-ID'] ?? null, url: resolve(attrs.URI) });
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
