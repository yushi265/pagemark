import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import { classifyLinkResult, checkLink, isFresh, LINK_FRESH_MS } from '../../extension/lib/link-status.js';

describe('classifyLinkResult', () => {
  const base = { originalUrl: 'https://example.com/a' };
  it.each([
    [{ status: 200 }, 'ok'],
    [{ status: 204 }, 'ok'],
    [{ status: 404 }, 'not_found'],
    [{ status: 410 }, 'not_found'],
    [{ status: 500 }, 'server_error'],
    [{ status: 503 }, 'server_error'],
    [{ status: 403 }, 'client_error'],
    [{ error: 'network' }, 'unreachable'],
    [{ error: 'timeout' }, 'timeout'],
  ])('%o → %s', (input, state) => {
    expect(classifyLinkResult({ ...base, ...input }).state).toBe(state);
  });

  it('別ページへのリダイレクトは行き先付きで redirect', () => {
    expect(
      classifyLinkResult({ ...base, status: 200, redirected: true, finalUrl: 'https://example.org/b' }),
    ).toEqual({ state: 'redirect', status: 200, location: 'https://example.org/b' });
  });

  it('クエリ付与や末尾スラッシュだけのリダイレクトは同じページなので ok', () => {
    expect(
      classifyLinkResult({ ...base, status: 200, redirected: true, finalUrl: 'https://example.com/a/?utm=1' }).state,
    ).toBe('ok');
  });

  it('リダイレクト先が 404 ならリンク切れを優先する', () => {
    expect(
      classifyLinkResult({ ...base, status: 404, redirected: true, finalUrl: 'https://example.com/b' }).state,
    ).toBe('not_found');
  });
});

describe('isFresh', () => {
  it('確認から 24 時間以内だけ新しいとみなす', () => {
    const now = 1_000_000_000;
    expect(isFresh({ checkedAt: now - LINK_FRESH_MS + 1 }, now)).toBe(true);
    expect(isFresh({ checkedAt: now - LINK_FRESH_MS }, now)).toBe(false);
    expect(isFresh(null, now)).toBe(false);
  });
});

describe('checkLink（ローカルサーバー）', () => {
  let server;
  let base;
  const seen = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const path = req.url;
      if (path === '/ok') return res.writeHead(200).end('ok');
      if (path === '/moved') return res.writeHead(301, { Location: '/elsewhere' }).end();
      if (path === '/elsewhere') return res.writeHead(200).end('here');
      if (path === '/missing') return res.writeHead(404).end();
      if (path === '/gone') return res.writeHead(410).end();
      if (path === '/error') return res.writeHead(500).end();
      if (path === '/head-not-allowed') return res.writeHead(req.method === 'HEAD' ? 405 : 200).end();
      if (path === '/slow') return setTimeout(() => res.writeHead(200).end(), 2000);
      return res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('200 は HEAD だけで ok', async () => {
    const r = await checkLink(`${base}/ok`);
    expect(r).toMatchObject({ state: 'ok', status: 200, method: 'HEAD' });
    expect(typeof r.checkedAt).toBe('number');
  });

  it('301 は行き先付きの redirect', async () => {
    expect(await checkLink(`${base}/moved`)).toMatchObject({ state: 'redirect', location: `${base}/elsewhere` });
  });

  it('404 / 410 / 500 を見分ける（HEAD が失敗したら GET で確かめる）', async () => {
    expect(await checkLink(`${base}/missing`)).toMatchObject({ state: 'not_found', status: 404, method: 'GET' });
    expect(await checkLink(`${base}/gone`)).toMatchObject({ state: 'not_found', status: 410 });
    expect(await checkLink(`${base}/error`)).toMatchObject({ state: 'server_error', status: 500 });
  });

  it('HEAD を受け付けないサーバーは GET の結果で判定する', async () => {
    expect(await checkLink(`${base}/head-not-allowed`)).toMatchObject({ state: 'ok', method: 'GET' });
  });

  it('HEAD が 404 で GET が切断されたら、HEAD の結果で判定する', async () => {
    const fetchImpl = async (u, init) => {
      if (init.method === 'HEAD') return new Response(null, { status: 404 });
      throw new TypeError('socket hang up');
    };
    expect(await checkLink('https://x.example/', { fetchImpl })).toMatchObject({ state: 'not_found', status: 404, method: 'HEAD' });
  });

  it('つながらないと unreachable', async () => {
    const probe = createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    expect((await checkLink(`http://127.0.0.1:${port}/`)).state).toBe('unreachable');
  });

  it('時間切れは timeout', async () => {
    expect((await checkLink(`${base}/slow`, { timeoutMs: 200 })).state).toBe('timeout');
  });
});
