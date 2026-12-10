import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as mb from 'mediabunny';
import { sniff, traceFetch, redactUrls } from '../../extension/lib/fetch-trace.js';
import { wholePlaylistFetch } from '../../extension/lib/hls-playlist.js';

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : [...p])));
const ts = new Uint8Array(readFileSync(new URL('../e2e/fixtures/video/hls/segment-3-1.ts', import.meta.url)));
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe('受け取った中身の先頭から、何が返ってきたかを見分ける', () => {
  it.each([
    ['空', bytes(), '空'],
    ['HTML', bytes('﻿  <!doctype html><html>'), 'HTML'],
    ['大文字の HTML', bytes('<HTML><BODY>'), 'HTML'],
    ['XML', bytes('<?xml version="1.0"?><Error/>'), 'XML'],
    ['JSON', bytes('{"error":"token expired"}'), 'JSON'],
    ['JSON の配列', bytes(' [1,2]'), 'JSON'],
    ['プレイリスト', bytes('#EXTM3U\n'), 'プレイリスト'],
    ['PNG', bytes(PNG, new Array(40).fill(0)), 'PNG のヘッダー'],
    ['JPEG', bytes([0xff, 0xd8, 0xff, 0xe0], new Array(40).fill(0)), 'JPEG のヘッダー'],
    ['GIF', bytes('GIF89a'), 'GIF のヘッダー'],
  ])('%s', (_, head, label) => {
    expect(sniff(head, { complete: true }).label).toBe(label);
    expect(sniff(head, { complete: true }).media).toBe(false);
  });

  it('MPEG-TS と fMP4 は動画として見分ける', () => {
    expect(sniff(ts.slice(0, 2048), { complete: false })).toEqual({ label: 'MPEG-TS', media: true });
    const moof = bytes([0, 0, 0, 24], 'styp', new Array(16).fill(0));
    expect(sniff(moof, { complete: false })).toEqual({ label: 'MP4', media: true });
  });

  it('画像のヘッダーの後ろに MPEG-TS が続くときは、0x47 が何バイト目から始まるかも示す', () => {
    const disguised = bytes(PNG, new Array(112).fill(0), ts.slice(0, 1024));
    expect(sniff(disguised, { complete: false })).toEqual({ label: 'PNG のヘッダー、0x47 が 121 バイト目から', media: false });
  });

  it('途中で切れて短すぎる MPEG-TS は、動画として読めないものとして示す', () => {
    expect(sniff(ts.slice(0, 100), { complete: true })).toEqual({ label: '途中で切れた MPEG-TS', media: false });
  });

  it('見分けられない中身は、先頭の 8 バイトを 16 進で示す', () => {
    expect(sniff(bytes([1, 2, 3, 4, 5, 6, 7, 8, 9]), { complete: true }).label).toBe('不明（01 02 03 04 05 06 07 08）');
  });
});

describe('URL は最後のファイル名だけにして表示する', () => {
  it('ホスト名・途中のパス・クエリ・フラグメントを出さない', () => {
    expect(redactUrls('Error fetching https://cdn.secret.example/a/b/seg-12.ts?token=abc#x: 403 Forbidden')).toBe('Error fetching seg-12.ts: 403 Forbidden');
    expect(redactUrls('失敗 http://secret.example/')).toBe('失敗 （URL）');
  });
});

// 保存と同じ組み方（wholePlaylistFetch の外側で応答を覚える）で、本物の Mediabunny に動画でないセグメントを読ませる。
const ROOT = 'https://cdn.secret.example/path/to/index.m3u8?sig=private';
const playlist = (segments) =>
  `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:2\n${segments.map((s) => `#EXTINF:2,\n${s}`).join('\n')}\n#EXT-X-ENDLIST\n`;

async function save(segments, serve) {
  const fetchFn = async (input) => {
    const url = String(input);
    const [body, headers = {}] = url === ROOT ? [playlist(segments), { 'Content-Type': 'application/vnd.apple.mpegurl' }] : serve(url);
    const res = new Response(body, { headers });
    Object.defineProperty(res, 'url', { value: url });
    return res;
  };
  const trace = traceFetch(wholePlaylistFetch(fetchFn, ROOT));
  const input = new mb.Input({
    formats: [new mb.HlsInputFormat(), ...mb.ALL_FORMATS],
    source: new mb.UrlSource(ROOT, { fetchFn: trace.fetchFn, getRetryDelay: () => null }),
  });
  try {
    for (const track of await input.getTracks()) for await (const _ of new mb.EncodedPacketSink(track).packets());
    return 'ok';
  } catch (e) {
    return trace.explain(e);
  } finally {
    input.dispose();
  }
}

describe('セグメントの中身が動画でないとき、どの切れ端で何が返ってきたかを伝える', () => {
  const HTML = '<!doctype html><title>login</title>' + 'x'.repeat(1200);

  it('B. 2 本目のセグメントがログイン画面の HTML を 200 で返す', async () => {
    const message = await save(['seg-1.ts?token=a', 'seg-12.ts?token=b'], (url) =>
      url.includes('seg-12') ? [HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(HTML.length) }] : [ts],
    );
    expect(message).toBe('動画の切れ端（seg-12.ts）の中身が動画ではありませんでした（HTTP 200、text/html、1.2 KB、先頭が HTML）');
  });

  it('B. 1 本目のセグメントが JSON を 200 で返す', async () => {
    const json = JSON.stringify({ error: 'token expired' });
    const message = await save(['seg-1.ts'], () => [json, { 'Content-Type': 'application/json' }]);
    expect(message).toMatch(/^動画の切れ端（seg-1\.ts）の中身が動画ではありませんでした（HTTP 200、application\/json、.*先頭が JSON）$/);
  });

  it('D. セグメントが 200 で空を返す', async () => {
    const message = await save(['seg-1.ts'], () => [new Uint8Array(0), { 'Content-Type': 'video/mp2t', 'Content-Length': '0' }]);
    expect(message).toBe('動画の切れ端（seg-1.ts）の中身が動画ではありませんでした（HTTP 200、video/mp2t、0 バイト、先頭が 空）');
  });

  it('I. セグメントが途中で切れて 100 バイトしかない', async () => {
    const message = await save(['seg-1.ts'], () => [ts.slice(0, 100), { 'Content-Type': 'video/mp2t', 'Content-Length': '100' }]);
    expect(message).toBe('動画の切れ端（seg-1.ts）の中身が動画ではありませんでした（HTTP 200、video/mp2t、100 バイト、先頭が 途中で切れた MPEG-TS）');
  });

  it('伝える内容に、ホスト名・途中のパス・クエリを含めない', async () => {
    const message = await save(['seg-1.ts?token=private'], () => [HTML, { 'Content-Type': 'text/html' }]);
    expect(message).toContain('seg-1.ts');
    for (const secret of ['secret.example', 'path/to', 'token', 'private', 'sig=', 'https://']) expect(message).not.toContain(secret);
  });

  it('セグメントが 403 のときも、URL を出さずにファイル名と HTTP ステータスを伝える', async () => {
    const fetchFn = async (input) => {
      const url = String(input);
      if (url === ROOT) return Object.defineProperty(new Response(playlist(['seg-1.ts?token=a'])), 'url', { value: url });
      return Object.defineProperty(new Response('no', { status: 403, statusText: 'Forbidden' }), 'url', { value: url });
    };
    const trace = traceFetch(wholePlaylistFetch(fetchFn, ROOT));
    const input = new mb.Input({ formats: [new mb.HlsInputFormat(), ...mb.ALL_FORMATS], source: new mb.UrlSource(ROOT, { fetchFn: trace.fetchFn, getRetryDelay: () => null }) });
    const error = await input.getTracks().then(() => null, (e) => e);
    input.dispose();
    const message = trace.explain(error);
    expect(message).toBe('動画の切れ端（seg-1.ts）を取得できませんでした（HTTP 403）');
  });

  it('動画の取得と関係のない失敗は、URL だけ伏せてそのまま伝える', () => {
    const trace = traceFetch(async () => new Response(''));
    expect(trace.explain(new Error('この動画の形式は mp4 にまとめられません'))).toBe('この動画の形式は mp4 にまとめられません');
  });
});
