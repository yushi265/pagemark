import { describe, it, expect } from 'vitest';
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
      source: new mb.UrlSource(BASE, { fetchFn: wholePlaylistFetch(fetchFn, BASE), getRetryDelay: () => null }),
    });
    try {
      return await how(input);
    } finally {
      input.dispose();
    }
  }
  const bitratesRead = (fetchFn) => read(fetchFn, async (input) => Promise.all((await input.getVideoTracks()).map((t) => t.getBitrate())));

  it('Range の要求に途中までしか返さない配信でも、全部の画質を読める', async () => {
    const text = master();
    const cut = text.indexOf('mid/index.m3u8');
    const { fetchFn } = server((range) =>
      range
        ? new Response(text.slice(0, cut), { status: 206, headers: { 'Content-Length': String(cut) } })
        : new Response(text),
    );
    expect(await bitratesRead(fetchFn)).toEqual([800000, 2000000, 5000000]);
  });

  for (const [what, mess] of Object.entries({ ...MESSY, 'URI との間のタグ': () => master('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n') })) {
    it(`${what}があっても、全部の画質を読める`, async () => {
      const { fetchFn } = server(() => new Response(mess(master())));
      expect(await bitratesRead(fetchFn)).toEqual([800000, 2000000, 5000000]);
    });
  }

  it('画質のプレイリストも Range を付けずに全体を取り、CR だけの改行でもセグメントを読みに進める', async () => {
    const { fetchFn, requests } = server(() => new Response(master()), MESSY['CR だけの改行'](MEDIA));
    // セグメントの中身は用意していないので、長さを読む途中で失敗してよい。
    await read(fetchFn, (input) => input.computeDuration()).catch(() => {});
    expect(requests.some((r) => /^https:\/\/site\.example\/v\/high\/seg\d\.ts$/.test(r.url))).toBe(true);
    expect(requests.filter((r) => r.url.endsWith('.m3u8')).every((r) => r.range === null)).toBe(true);
  });

  it('URI の来ない #EXT-X-STREAM-INF があると、どの行かを示して断る', async () => {
    const { fetchFn } = server(() => new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n'));
    await expect(bitratesRead(fetchFn)).rejects.toThrow('プレイリストの 2 行目「#EXT-X-STREAM-INF:BANDWIDTH=1」の後に、画質のプレイリストの URL がありません');
  });
});
