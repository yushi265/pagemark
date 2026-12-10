import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as mb from 'mediabunny';
import { parsePlaylist, wholePlaylistFetch, PlaylistError } from '../../extension/lib/hls-playlist.js';

const BASE = 'https://site.example/v/master.m3u8';

const master = (between = '') => `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
${between}low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
${between}mid/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
${between}high/index.m3u8
`;

const VARIANTS = [
  { url: 'https://site.example/v/low/index.m3u8', bandwidth: 800000, width: 640, height: 360 },
  { url: 'https://site.example/v/mid/index.m3u8', bandwidth: 2000000, width: 1280, height: 720 },
  { url: 'https://site.example/v/high/index.m3u8', bandwidth: 5000000, width: 1920, height: 1080 },
];

const MEDIA = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
seg1.ts
#EXTINF:3.5,
seg2.ts
#EXT-X-ENDLIST
`;

const MESSY = {
  '空行': (t) => t.replace(/\n/g, '\n\n'),
  'CRLF の改行': (t) => t.replace(/\n/g, '\r\n'),
  'CR だけの改行': (t) => t.replace(/\n/g, '\r'),
  '先頭の BOM': (t) => `﻿${t}`,
  '行の前後の空白': (t) => t.replace(/^(.+)$/gm, '  $1\t'),
};

describe('HLS のプレイリストを実際のプレイヤーと同じ範囲で寛容に読む', () => {
  for (const [what, mess] of Object.entries(MESSY)) {
    it(`${what}があっても、マスターの画質とメディアのセグメントを読める`, () => {
      expect(parsePlaylist(mess(master()), BASE).variants).toMatchObject(VARIANTS);
      expect(parsePlaylist(mess(MEDIA), 'https://site.example/v/low/index.m3u8')).toMatchObject({
        segmentUrls: ['https://site.example/v/low/seg1.ts', 'https://site.example/v/low/seg2.ts'],
        duration: 7.5,
        live: false,
      });
    });
  }

  it('#EXT-X-STREAM-INF と URI の間にコメントやほかのタグがあっても、その後の URI を画質のプレイリストとして読む', () => {
    expect(parsePlaylist(master('# 画質の説明\n'), BASE).variants).toMatchObject(VARIANTS);
    expect(parsePlaylist(master('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n'), BASE).variants).toMatchObject(VARIANTS);
  });

  it('#EXT-X-STREAM-INF の後に URI が来ないプレイリストは、どの行かを示して断る', () => {
    const dangling = `${master()}#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160\n# 終わり\n`;
    expect(() => parsePlaylist(dangling, BASE)).toThrow(PlaylistError);
    expect(() => parsePlaylist(dangling, BASE)).toThrow('プレイリストの 9 行目「#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESO…」の後に、画質のプレイリストの URL がありません');

    const twice = master().replace('low/index.m3u8\n', '');
    expect(() => parsePlaylist(twice, BASE)).toThrow('プレイリストの 3 行目');
  });
});

// 保存では Mediabunny がプレイリストを読む。拡張が確かめたのと同じ読み方で読めることを、本物の Mediabunny で確かめる。
describe('保存のときに Mediabunny へ渡すプレイリスト', () => {
  // serveMaster は、マスターへの要求（Range の有無が分かる）に返す応答を作る。
  function server(serveMaster, media = MEDIA) {
    const requests = [];
    const fetchFn = async (input, init = {}) => {
      const url = String(input);
      const range = new Headers(init.headers).get('Range');
      requests.push({ url, range });
      if (url === BASE) return serveMaster(range);
      return new Response(media, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };
    return { fetchFn, requests };
  }

  async function read(fetchFn, how) {
    const input = new mb.Input({
      formats: [new mb.HlsInputFormat(), ...mb.ALL_FORMATS],
      source: new mb.UrlSource(BASE, { fetchFn: wholePlaylistFetch(fetchFn, BASE, MID), getRetryDelay: () => null }),
    });
    try {
      return await how(input);
    } finally {
      input.dispose();
    }
  }
  // 保存では確かめた画質だけを読むので、マスターの真ん中の画質を選んで、全体を読めたかを見る。
  const MID = { width: 1280, height: 720, bandwidth: 2000000 };
  const bitratesRead = (fetchFn) => read(fetchFn, async (input) => Promise.all((await input.getVideoTracks()).map((t) => t.getBitrate())));

  it('Range の要求に途中までしか返さない配信でも、マスター全体を読んで確かめた画質を選べる', async () => {
    const text = master();
    const cut = text.indexOf('mid/index.m3u8');
    const { fetchFn } = server((range) =>
      range
        ? new Response(text.slice(0, cut), { status: 206, headers: { 'Content-Length': String(cut) } })
        : new Response(text),
    );
    expect(await bitratesRead(fetchFn)).toEqual([2000000]);
  });

  for (const [what, mess] of Object.entries({ ...MESSY, 'URI との間のタグ': () => master('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n') })) {
    it(`${what}があっても、マスター全体を読んで確かめた画質を選べる`, async () => {
      const { fetchFn } = server(() => new Response(mess(master())));
      expect(await bitratesRead(fetchFn)).toEqual([2000000]);
    });
  }

  it('画質のプレイリストも Range を付けずに全体を取り、CR だけの改行でもセグメントを読みに進める', async () => {
    const { fetchFn, requests } = server(() => new Response(master()), MESSY['CR だけの改行'](MEDIA));
    // セグメントの中身は用意していないので、長さを読む途中で失敗してよい。
    await read(fetchFn, (input) => input.computeDuration()).catch(() => {});
    expect(requests.some((r) => /^https:\/\/site\.example\/v\/mid\/seg\d\.ts$/.test(r.url))).toBe(true);
    expect(requests.filter((r) => r.url.endsWith('.m3u8')).every((r) => r.range === null)).toBe(true);
  });

  it('URI の来ない #EXT-X-STREAM-INF があると、どの行かを示して断る', async () => {
    const { fetchFn } = server(() => new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n'));
    await expect(bitratesRead(fetchFn)).rejects.toThrow('プレイリストの 2 行目「#EXT-X-STREAM-INF:BANDWIDTH=1」の後に、画質のプレイリストの URL がありません');
  });
});

const FIXTURES = new URL('../e2e/fixtures/video/', import.meta.url);
const fixture = (path) => new Uint8Array(readFileSync(new URL(path, FIXTURES)));
const HTML = '<!doctype html><html><head><title>login</title></head><body>login required</body></html>';

// 配信元の代わり。routes(url) が [中身, { type, redirectTo }] を返す。redirectTo があれば、そこへ転送した後の応答にする。
// pagemark の fetch の層は応答を包み直すので、包み直しで転送の印が消えても正しく読めるかも見られるよう、keepRedirected で選ぶ。
function origin(routes, { keepRedirected = true } = {}) {
  const requests = [];
  const fetchFn = async (input) => {
    const url = String(input);
    requests.push(url);
    const [body, { type = 'video/mp2t', redirectTo } = {}] = routes(url);
    const res = new Response(body, { headers: { 'Content-Type': type } });
    Object.defineProperty(res, 'url', { value: redirectTo ?? url });
    Object.defineProperty(res, 'redirected', { value: keepRedirected && Boolean(redirectTo) });
    return res;
  };
  return { fetchFn, requests };
}

async function packetsRead(rootUrl, fetchFn, want = null) {
  const input = new mb.Input({
    formats: [new mb.HlsInputFormat(), ...mb.ALL_FORMATS],
    source: new mb.UrlSource(rootUrl, { fetchFn: wholePlaylistFetch(fetchFn, rootUrl, want), getRetryDelay: () => null }),
  });
  try {
    const counts = [];
    for (const track of await input.getTracks()) {
      let n = 0;
      for await (const _ of new mb.EncodedPacketSink(track).packets()) n++;
      counts.push(`${track.type}:${n}`);
    }
    return counts;
  } finally {
    input.dispose();
  }
}

describe('転送された画質のプレイリストの、セグメント・初期化セグメント・鍵は転送後の場所から取る', () => {
  const SITE = 'https://site.example/hls/abc/index.m3u8';
  const CDN = 'https://cdn.example/x/y/index.m3u8';
  const media = `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment-3-1.ts\n#EXTINF:2,\nsegment-3-2.ts\n#EXT-X-ENDLIST\n`;
  // 転送前のサイトは、無いパスにもアプリの index.html を 200 で返す。
  const routes = (url) => {
    if (url === SITE) return [media, { type: 'application/vnd.apple.mpegurl', redirectTo: CDN }];
    if (url.startsWith('https://cdn.example/x/y/')) return [fixture(`hls/${url.split('/').pop()}`)];
    return [HTML, { type: 'text/html' }];
  };

  for (const [what, keepRedirected] of [['転送の印が残っている', true], ['包み直しで転送の印が消えた', false]]) {
    it(`${what}応答でも、相対 URI のセグメントを転送後の場所から取って読める`, async () => {
      const { fetchFn, requests } = origin(routes, { keepRedirected });
      expect(await packetsRead(SITE, fetchFn)).toEqual(expect.arrayContaining([expect.stringMatching(/^video:[1-9]/)]));
      expect(requests.filter((u) => u.startsWith('https://site.example/'))).toEqual([SITE]);
    });
  }

  it('転送されたことを、受け取った応答からも分かるようにする', async () => {
    const { fetchFn } = origin(routes);
    const res = await wholePlaylistFetch(fetchFn, SITE)(SITE);
    expect(res).toMatchObject({ url: CDN, redirected: true });
  });

  it('マスターから転送された画質の、初期化セグメント（#EXT-X-MAP）も転送後の場所から取る', async () => {
    const MASTER = 'https://site.example/v/master.m3u8';
    const MOVED = 'https://cdn.example/moved/playlist-3.m3u8';
    const { fetchFn, requests } = origin((url) => {
      if (url === MASTER) return [`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.64001e"\nplaylist-3.m3u8\n`, { type: 'application/vnd.apple.mpegurl' }];
      if (url === 'https://site.example/v/playlist-3.m3u8') return [fixture('hls-fmp4/playlist-3.m3u8'), { type: 'application/vnd.apple.mpegurl', redirectTo: MOVED }];
      if (url.startsWith('https://cdn.example/moved/')) return [fixture(`hls-fmp4/${url.split('/').pop()}`), { type: 'video/mp4' }];
      return [HTML, { type: 'text/html' }];
    }, { keepRedirected: false });
    expect(await packetsRead(MASTER, fetchFn)).toEqual(expect.arrayContaining([expect.stringMatching(/^video:[1-9]/)]));
    expect(requests).toContain('https://cdn.example/moved/init-3.m4s');
  });

  it('#EXT-X-KEY の鍵の URI も、転送後の URL を基準に絶対 URL にして渡す', async () => {
    const keyed = media.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF');
    const { fetchFn } = origin(() => [keyed, { type: 'application/vnd.apple.mpegurl', redirectTo: CDN }]);
    const text = await (await wholePlaylistFetch(fetchFn, SITE)(SITE)).text();
    expect(text).toContain('#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/x/y/key.bin"');
    expect(text).toContain('\nhttps://cdn.example/x/y/segment-3-1.ts\n');
  });

  it('#EXT-X-DEFINE の変数を含む URI は、置き換える前に壊さないよう、そのまま渡す', async () => {
    const defined = '#EXTM3U\n#EXT-X-DEFINE:NAME="token",VALUE="t1"\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s?{$token}"\n#EXTINF:2,\nseg.m4s?{$token}\n#EXT-X-ENDLIST\n';
    const { fetchFn } = origin(() => [defined, { type: 'application/vnd.apple.mpegurl', redirectTo: CDN }]);
    const text = await (await wholePlaylistFetch(fetchFn, SITE)(SITE)).text();
    expect(text).toContain('#EXT-X-MAP:URI="init.m4s?{$token}"');
    expect(text).toContain('\nseg.m4s?{$token}\n');
  });
});

describe('保存のときは、保存前に確かめた画質と、それと組になる音声だけを読む', () => {
  const MASTER = 'https://site.example/v/master.m3u8';
  // CODECS が無いと、Mediabunny はコーデックを知るために、マスターにある画質を全部読みに行く。
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="lo",NAME="lo",URI="audio-lo/p.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hi",NAME="hi",DEFAULT=YES,URI="playlist-1.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,AUDIO="lo"
low/p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="hi"
playlist-3.m3u8
`;
  // 選ばない画質と、それと組になる音声のセグメントだけが、動画ではないもの（HTML）を返す。
  const routes = (url) => {
    if (url === MASTER) return [master, { type: 'application/vnd.apple.mpegurl' }];
    if (url.includes('/low/') || url.includes('/audio-lo/')) {
      if (url.endsWith('.m3u8')) return ['#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n', { type: 'application/vnd.apple.mpegurl' }];
      return [HTML, { type: 'text/html' }];
    }
    return [fixture(`hls/${url.split('/').pop()}`)];
  };

  it('確かめた画質を指定すると、選ばない画質と、組にならない音声のプレイリストもセグメントも取りに行かない', async () => {
    const { fetchFn, requests } = origin(routes);
    const counts = await packetsRead(MASTER, fetchFn, { width: 640, height: 360, bandwidth: 900000 });
    expect(counts).toEqual(expect.arrayContaining([expect.stringMatching(/^video:[1-9]/), expect.stringMatching(/^audio:[1-9]/)]));
    expect(requests.filter((u) => u.includes('/low/') || u.includes('/audio-lo/'))).toEqual([]);
  });

  it('音声のグループ名を #EXT-X-DEFINE の変数で書いたマスターでも、組になる音声を残す', async () => {
    const defined = master
      .replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-DEFINE:NAME="aud",VALUE="hi"\n')
      .replace('AUDIO="hi"', 'AUDIO="{$aud}"');
    const { fetchFn, requests } = origin((url) => (url === MASTER ? [defined, { type: 'application/vnd.apple.mpegurl' }] : routes(url)));
    const counts = await packetsRead(MASTER, fetchFn, { width: 640, height: 360, bandwidth: 900000 });
    expect(counts).toEqual(expect.arrayContaining([expect.stringMatching(/^video:[1-9]/), expect.stringMatching(/^audio:[1-9]/)]));
    expect(requests.filter((u) => u.includes('/low/') || u.includes('/audio-lo/'))).toEqual([]);
  });

  it('確かめた画質がマスターから消えていたら、保存前の確認と同じく最高画質を選ぶ', async () => {
    const { fetchFn, requests } = origin(routes);
    await packetsRead(MASTER, fetchFn, { width: 1920, height: 1080, bandwidth: 5000000 });
    expect(requests).toContain('https://site.example/v/playlist-3.m3u8');
    expect(requests.filter((u) => u.includes('/low/') || u.includes('/audio-lo/'))).toEqual([]);
  });
});
