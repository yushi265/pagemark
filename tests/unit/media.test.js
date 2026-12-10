import { describe, it, expect } from 'vitest';
import { parsePlaylist, bestVariant, parseAttributes } from '../../extension/lib/hls-playlist.js';
import {
  assertReachable,
  isYouTubeUrl,
  isDrmKey,
  isUnsupportedKey,
  mediaKindOf,
  mightBePlaylist,
  hasEncryptedTracks,
  Mp4EncryptionScanner,
  videoFileName,
  sanitizeFileName,
  formatDuration,
  formatBytes,
} from '../../extension/lib/media-policy.js';
import { inspectMedia } from '../../extension/lib/media-inspect.js';
import { canTransition } from '../../extension/lib/video-status.js';
import { pickTab } from '../../extension/lib/video-service.js';

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ja",URI="audio/ja.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
mid/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"
https://cdn.example/hi/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,AUDIO="aud"
lo/index.m3u8
`;

const vod = (extra = '') => `#EXTM3U
#EXT-X-TARGETDURATION:4
${extra}
#EXTINF:4.0,
seg1.ts
#EXTINF:3.5,
https://seg.example/seg2.ts
#EXT-X-ENDLIST
`;

function box(type, ...children) {
  const body = children.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(8 + body);
  new DataView(out.buffer).setUint32(0, 8 + body);
  out.set([...type].map((c) => c.charCodeAt(0)), 4);
  let at = 8;
  for (const c of children) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
const raw = (n) => new Uint8Array(n);
const stsd = (entry) => box('stsd', raw(8), entry);
const initSegment = (sampleEntry) => {
  const trak = box('trak', box('mdia', box('minf', box('stbl', stsd(box(sampleEntry, raw(16)))))));
  return new Uint8Array([...box('ftyp', raw(8)), ...box('moov', box('mvhd', raw(20)), trak)]);
};

describe('HLS のプレイリスト', () => {
  it('マスターから画質の一覧と音声の別トラックを読み、最高画質を選ぶ', () => {
    const p = parsePlaylist(MASTER, 'https://site.example/v/master.m3u8');
    expect(p.type).toBe('master');
    expect(p.variants.map((v) => v.url)).toEqual([
      'https://site.example/v/mid/index.m3u8',
      'https://cdn.example/hi/index.m3u8',
      'https://site.example/v/lo/index.m3u8',
    ]);
    expect(p.renditions).toEqual([{ type: 'AUDIO', groupId: 'aud', url: 'https://site.example/v/audio/ja.m3u8' }]);
    expect(bestVariant(p.variants)).toMatchObject({ url: 'https://cdn.example/hi/index.m3u8', width: 1920, height: 1080 });
  });

  it('帯域が同じなら画素数の多い画質を選ぶ', () => {
    const v = bestVariant([
      { url: 'a', bandwidth: 1, width: 320, height: 180 },
      { url: 'b', bandwidth: 1, width: 640, height: 360 },
    ]);
    expect(v.url).toBe('b');
  });

  it('メディアプレイリストの長さとセグメントを読み、ENDLIST が無ければライブとみなす', () => {
    const p = parsePlaylist(vod(), 'https://site.example/v/index.m3u8');
    expect(p).toMatchObject({ type: 'media', live: false, duration: 7.5 });
    expect(p.segmentUrls).toEqual(['https://site.example/v/seg1.ts', 'https://seg.example/seg2.ts']);
    expect(parsePlaylist(vod().replace('#EXT-X-ENDLIST', ''), 'https://x/').live).toBe(true);
    expect(parsePlaylist(vod('#EXT-X-PLAYLIST-TYPE:VOD').replace('#EXT-X-ENDLIST', ''), 'https://x/').live).toBe(false);
  });

  it('初期化セグメントの BYTERANGE を読む', () => {
    const p = parsePlaylist(vod('#EXT-X-MAP:URI="all.mp4",BYTERANGE="720@0"'), 'https://x/v/i.m3u8');
    expect(p.maps).toEqual([{ url: 'https://x/v/all.mp4', range: { offset: 0, length: 720 } }]);
    expect(parsePlaylist(vod('#EXT-X-MAP:URI="init.mp4"'), 'https://x/').maps[0].range).toBe(null);
  });

  it('属性の引用符の中のカンマで区切らない', () => {
    expect(parseAttributes('CODECS="avc1.64001e,mp4a.40.2",BANDWIDTH=10')).toEqual({ CODECS: 'avc1.64001e,mp4a.40.2', BANDWIDTH: '10' });
  });

  it('HLS でないものは解析しない', () => {
    expect(() => parsePlaylist('<html>', 'https://x/')).toThrow(/HLS/);
  });
});

describe('断る対象', () => {
  it('YouTube の各ドメインと埋め込み・動画配信のホストを YouTube とみなす', () => {
    for (const u of [
      'https://www.youtube.com/watch?v=1',
      'https://m.youtube.com/',
      'https://youtu.be/abc',
      'https://www.youtube-nocookie.com/embed/x',
      'https://rr3---sn-abc.googlevideo.com/videoplayback?x',
    ]) {
      expect(isYouTubeUrl(u)).toBe(true);
    }
    for (const u of ['https://notyoutube.com/', 'https://youtube.com.evil.example/', 'not a url']) expect(isYouTubeUrl(u)).toBe(false);
  });

  it('鍵をそのまま配る（identity の）暗号化は DRM とみなさず、そのうち AES-128 以外は未対応の暗号化とみなす', () => {
    expect(isDrmKey({ method: 'NONE', keyFormat: 'identity' })).toBe(false);
    expect(isDrmKey({ method: 'AES-128', keyFormat: 'identity' })).toBe(false);
    expect(isDrmKey({ method: 'AES-128', keyFormat: 'com.apple.streamingkeydelivery' })).toBe(true);
    expect(isDrmKey({ method: 'SAMPLE-AES', keyFormat: 'identity' })).toBe(false);
    expect(isDrmKey({ method: 'SAMPLE-AES-CTR', keyFormat: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' })).toBe(true);
    expect(isUnsupportedKey({ method: 'SAMPLE-AES', keyFormat: 'identity' })).toBe(true);
    expect(isUnsupportedKey({ method: 'AES-128', keyFormat: 'identity' })).toBe(false);
    expect(isUnsupportedKey({ method: 'NONE', keyFormat: 'identity' })).toBe(false);
    expect(isUnsupportedKey({ method: 'SAMPLE-AES', keyFormat: 'com.apple.streamingkeydelivery' })).toBe(false);
  });

  it('暗号化されたトラックや pssh を持つ mp4 を見分ける', () => {
    expect(hasEncryptedTracks(initSegment('avc1'))).toBe(false);
    expect(hasEncryptedTracks(initSegment('encv'))).toBe(true);
    expect(hasEncryptedTracks(initSegment('enca'))).toBe(true);
    expect(hasEncryptedTracks(new Uint8Array([...box('ftyp', raw(8)), ...box('moov', box('pssh', raw(24)))]))).toBe(true);
  });

  it('受け取りながらでも、moov が後ろにある mp4 の暗号化を判定する', () => {
    const file = new Uint8Array([...box('ftyp', raw(8)), ...box('mdat', raw(5000)), ...initSegment('encv').subarray(16)]);
    const scanner = new Mp4EncryptionScanner();
    const verdicts = [];
    for (let at = 0; at < file.length; at += 7) verdicts.push(scanner.push(file.subarray(at, at + 7)));
    expect(verdicts.filter(Boolean)[0]).toBe('encrypted');
    const clear = new Mp4EncryptionScanner();
    let verdict = null;
    const plain = new Uint8Array([...box('ftyp', raw(8)), ...initSegment('avc1').subarray(16), ...box('mdat', raw(100))]);
    for (let at = 0; at < plain.length && !verdict; at += 5) verdict = clear.push(plain.subarray(at, at + 5));
    expect(verdict).toBe('clear');
  });
});

describe('取りに行ってよい先', () => {
  it('公開のページの動画では LAN 内のアドレスと http(s) 以外に取りに行かず、LAN 内のページなら LAN 内も許す', () => {
    expect(() => assertReachable('http://192.168.1.10/seg.ts', 'https://site.example/')).toThrow(/LAN/);
    expect(() => assertReachable('http://localhost:8080/k', 'https://site.example/')).toThrow(/LAN/);
    expect(() => assertReachable('file:///etc/passwd', 'https://site.example/')).toThrow(/http/);
    expect(() => assertReachable('https://cdn.example/seg.ts', 'https://site.example/')).not.toThrow();
    expect(() => assertReachable('http://192.168.1.10/seg.ts', 'http://nas.local/player')).not.toThrow();
  });
});

describe('見つけた要求の種類', () => {
  it('m3u8 は取り方を問わず、mp4 は <video> が読み込んだものだけを動画とみなす', () => {
    expect(mediaKindOf({ url: 'https://x/a/master.m3u8?t=1', type: 'xmlhttprequest' })).toBe('hls');
    expect(mediaKindOf({ url: 'https://x/a/play', type: 'xmlhttprequest', contentType: 'application/vnd.apple.mpegurl; charset=utf-8' })).toBe('hls');
    expect(mediaKindOf({ url: 'https://x/v.mp4', type: 'media' })).toBe('mp4');
    expect(mediaKindOf({ url: 'https://x/stream?id=1', type: 'media', contentType: 'video/mp4' })).toBe('mp4');
    expect(mediaKindOf({ url: 'https://x/seg-1.mp4', type: 'xmlhttprequest' })).toBe(null);
    expect(mediaKindOf({ url: 'https://x/a.webm', type: 'media', contentType: 'video/webm' })).toBe(null);
    expect(mediaKindOf({ url: 'https://x/radio/list.m3u', type: 'xmlhttprequest' })).toBe('hls');
    expect(mediaKindOf({ url: 'https://x/api/stream/42', type: 'xmlhttprequest', contentType: 'Application/X-MpegURL' })).toBe('hls');
  });

  it('汎用の型で返る、プレイリストらしい URL だけを中身を確かめる候補にする', () => {
    expect(mightBePlaylist({ url: 'https://x/api/videos/42/playlist', type: 'xmlhttprequest', contentType: 'text/plain' })).toBe(true);
    expect(mightBePlaylist({ url: 'https://x/v/master?token=1', type: 'other', contentType: 'application/octet-stream' })).toBe(true);
    expect(mightBePlaylist({ url: 'https://x/get?format=hls', type: 'xmlhttprequest' })).toBe(true);
    // 型が分かるもの・プレイリストでない拡張子・大きすぎるもの・<video> 以外の種類は候補にしない。
    expect(mightBePlaylist({ url: 'https://x/api/playlist', type: 'xmlhttprequest', contentType: 'application/json' })).toBe(false);
    expect(mightBePlaylist({ url: 'https://x/hls/seg-1.ts', type: 'xmlhttprequest', contentType: 'application/octet-stream' })).toBe(false);
    expect(mightBePlaylist({ url: 'https://x/manifest.mpd', type: 'xmlhttprequest', contentType: 'text/plain' })).toBe(false);
    expect(mightBePlaylist({ url: 'https://x/playlist', type: 'xmlhttprequest', contentType: 'text/plain', bytes: 10 * 1024 * 1024 })).toBe(false);
    expect(mightBePlaylist({ url: 'https://x/playlist', type: 'script', contentType: 'text/plain' })).toBe(false);
    expect(mightBePlaylist({ url: 'https://x/api/videos/42', type: 'xmlhttprequest', contentType: 'text/plain' })).toBe(false);
  });

  it('タブに属さない（ページの Service Worker の）要求は、同じオリジンのタブのうち見ているもの、次に最後に見たものに結び付ける', () => {
    expect(pickTab([])).toBe(null);
    const a = { id: 1, active: false, lastAccessed: 30 };
    const b = { id: 2, active: true, lastAccessed: 10 };
    const c = { id: 3, active: false, lastAccessed: 50 };
    expect(pickTab([a, b, c]).id).toBe(2);
    expect(pickTab([a, c]).id).toBe(3);
  });
});

describe('保存する前の調べ', () => {
  const server = (files) => ({
    fetchText: async (u) => {
      if (!(u in files)) throw new Error(`404 ${u}`);
      return { text: files[u], url: u };
    },
    fetchBytes: async (u, range) => (range ? files[u].subarray(range.offset, range.offset + range.length) : files[u]),
  });

  it('最高画質の長さ・解像度・見込みの容量と、取得先のホストを返す', async () => {
    const r = await inspectMedia(
      { url: 'https://site.example/v/master.m3u8', kind: 'hls' },
      server({
        'https://site.example/v/master.m3u8': MASTER,
        'https://cdn.example/hi/index.m3u8': vod('#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k"'),
        'https://site.example/v/audio/ja.m3u8': vod(),
      }),
    );
    expect(r).toMatchObject({ ok: true, duration: 7.5, width: 1920, height: 1080, bytes: Math.round((3000000 * 7.5) / 8) });
    expect(r.hosts.sort()).toEqual(['cdn.example', 'keys.example', 'seg.example', 'site.example']);
    expect(r.covers).toContain('https://site.example/v/lo/index.m3u8');
  });

  it('音声のグループ名を #EXT-X-DEFINE の変数で書いたマスターでも、組になる音声まで確かめる', async () => {
    const defined = MASTER.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-DEFINE:NAME="g",VALUE="aud"\n').replace(/AUDIO="aud"/g, 'AUDIO="{$g}"');
    const r = await inspectMedia(
      { url: 'https://site.example/v/master.m3u8', kind: 'hls' },
      server({
        'https://site.example/v/master.m3u8': defined,
        'https://cdn.example/hi/index.m3u8': vod(),
        'https://site.example/v/audio/ja.m3u8': vod('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"'),
      }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'drm' });
  });

  it('転送されたプレイリストの相対 URI は、転送後の URL を基準に解決する', async () => {
    const r = await inspectMedia(
      { url: 'https://site.example/v/index.m3u8', kind: 'hls' },
      {
        fetchText: async (u) => ({ text: vod('#EXT-X-MAP:URI="init.mp4"'), url: u.replace('site.example/v/', 'cdn.example/moved/') }),
        fetchBytes: async (u) => {
          if (u !== 'https://cdn.example/moved/init.mp4') throw new Error(`wrong base: ${u}`);
          return initSegment('avc1');
        },
      },
    );
    expect(r.ok).toBe(true);
    expect(r.hosts).toContain('cdn.example');
  });

  it('DRM の鍵・ライブ・暗号化された初期化セグメント・YouTube を理由つきで断る', async () => {
    const one = (text, extra = {}) => inspectMedia({ url: 'https://x/i.m3u8', kind: 'hls' }, server({ 'https://x/i.m3u8': text, ...extra }));
    expect(await one(vod('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"'))).toMatchObject({ ok: false, reason: 'drm' });
    const session = await one(MASTER.replace('#EXTM3U', '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"'));
    expect(session).toMatchObject({ ok: false, reason: 'drm' });
    // 断ったマスターでも、画質ごとのプレイリストは別の動画として並べないよう、まとめ先として返す。
    expect(session.covers).toContain('https://x/lo/index.m3u8');
    expect(await one(vod().replace('#EXT-X-ENDLIST', ''))).toMatchObject({ ok: false, reason: 'live' });
    expect(await one(vod('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"'))).toMatchObject({ ok: false, reason: 'encryption' });
    expect(await one(vod('#EXT-X-MAP:URI="init.mp4"'), { 'https://x/init.mp4': initSegment('encv') })).toMatchObject({ ok: false, reason: 'drm' });
    expect((await one(vod('#EXT-X-MAP:URI="init.mp4"'), { 'https://x/init.mp4': initSegment('avc1') })).ok).toBe(true);
    // 初期化部分の後ろに暗号化された別の初期化が続いていても、BYTERANGE の範囲だけで判定する。
    const joined = new Uint8Array([...initSegment('avc1'), ...initSegment('encv')]);
    const len = initSegment('avc1').length;
    expect((await one(vod(`#EXT-X-MAP:URI="all.mp4",BYTERANGE="${len}@0"`), { 'https://x/all.mp4': joined })).ok).toBe(true);
    expect(await one(vod(`#EXT-X-MAP:URI="all.mp4",BYTERANGE="${joined.length - len}@${len}"`), { 'https://x/all.mp4': joined })).toMatchObject({ reason: 'drm' });
    expect(await inspectMedia({ url: 'https://r1.googlevideo.com/x.m3u8', kind: 'hls' }, server({}))).toMatchObject({ ok: false, reason: 'youtube' });
  });
});

describe('ファイル名と表示', () => {
  it('ドメイン・タイトル・日時から、Windows でも使える名前を作る', () => {
    const at = new Date(2026, 10, 28, 9, 5, 7).getTime();
    expect(videoFileName({ pageUrl: 'https://www.example.com/a', title: 'a/b:c*d?"e"<f>|g. ', at })).toBe('www.example.com-a b c d e f g-20261128-090507.mp4');
    expect(sanitizeFileName('あ'.repeat(200), 10)).toBe('あ'.repeat(10));
  });

  it('長さと容量を短く出す', () => {
    expect(formatDuration(754)).toBe('12:34');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(0)).toBe('');
    expect(formatBytes(45_300_000)).toBe('45.3 MB');
    expect(formatBytes(1_800_000_000)).toBe('1.8 GB');
  });
});

describe('保存の記録の状態', () => {
  it('完了した記録は、中止にも失敗にも変わらない', () => {
    expect(canTransition('running', 'done')).toBe(true);
    expect(canTransition('done', 'cancelled')).toBe(false);
    expect(canTransition('done', 'failed')).toBe(false);
    expect(canTransition('cancelled', 'done')).toBe(false);
    expect(canTransition('failed', 'queued')).toBe(true);
  });
});
