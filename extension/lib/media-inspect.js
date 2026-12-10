import { parsePlaylist, bestVariant, pairs, PlaylistError } from './hls-playlist.js';
import { isDrmKey, isUnsupportedKey, isYouTubeUrl, hasEncryptedTracks } from './media-policy.js';

const hostOf = (url) => new URL(url).hostname;

// 見つけたときと保存を始める前の両方で、断る対象かどうかと、表示する長さ・画質・取得先のホストを調べる。
// 取得先のホストは、Referer を付け足す規則の対象をこの動画の取得だけに絞るのに使う。
export async function inspectMedia({ url, kind }, { fetchText, fetchBytes }) {
  if (isYouTubeUrl(url)) return { ok: false, reason: 'youtube', covers: [] };
  const hosts = new Set([hostOf(url)]);
  if (kind === 'mp4') return { ok: true, hosts: [...hosts], covers: [] };

  // 転送された先のプレイリストの相対 URI は、転送後の URL を基準に解決する。
  const load = async (u) => {
    const res = await fetchText(u);
    return parsePlaylist(res.text, res.url);
  };
  const top = await load(url);
  let variant = null;
  const playlists = [];
  // マスターに載っている画質ごとのプレイリストは、断るときもまとめて 1 本として扱う（別の動画として並べない）。
  const covers = top.type === 'master' ? [...top.variants.map((v) => v.url), ...top.renditions.map((r) => r.url)] : [];
  const refuse = (reason) => ({ ok: false, reason, covers });
  if (top.type === 'master') {
    if (top.sessionKeys.some(isDrmKey)) return refuse('drm');
    if (top.sessionKeys.some(isUnsupportedKey)) return refuse('encryption');
    variant = bestVariant(top.variants);
    if (!variant) throw new PlaylistError('プレイリストに画質の一覧がありません');
    const audio = top.renditions.filter((r) => r.type === 'AUDIO' && pairs(variant.audioGroup, r.groupId));
    for (const p of [variant, ...audio]) {
      hosts.add(hostOf(p.url));
      playlists.push(await load(p.url));
    }
  } else {
    playlists.push(top);
  }

  for (const media of playlists) {
    if (media.type !== 'media') throw new PlaylistError('プレイリストの入れ子が深すぎます');
    if (media.keys.some(isDrmKey)) return refuse('drm');
    if (media.keys.some(isUnsupportedKey)) return refuse('encryption');
    if (media.live) return refuse('live');
    for (const u of [...media.segmentUrls, ...media.mapUrls, ...media.keys.map((k) => k.url).filter(Boolean)]) hosts.add(hostOf(u));
    // AES-128 のときは初期化セグメントも暗号化されていることがあり、そのままでは中を読めない。
    const map = media.maps[0];
    if (map && !media.keys.some((k) => k.method === 'AES-128') && hasEncryptedTracks(await fetchBytes(map.url, map.range))) return refuse('drm');
  }

  const duration = playlists[0].duration;
  const bandwidth = variant?.bandwidth || null;
  return {
    ok: true,
    hosts: [...hosts],
    covers,
    // 保存のときに、ここで確かめた画質と同じトラックを Mediabunny に選ばせる。
    variant: variant ? { width: variant.width, height: variant.height, bandwidth: variant.bandwidth } : null,
    duration,
    width: variant?.width ?? null,
    height: variant?.height ?? null,
    bytes: bandwidth ? Math.round((bandwidth * duration) / 8) : null,
  };
}
