import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { createCipheriv } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { solidPng } from './png.js';

const VIDEO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'video');
export const VIDEO_KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const VIDEO_IV = '000102030405060708090a0b0c0d0e0f';

// tools/gen-video-fixtures.mjs（fMP4 は tools/gen-fmp4-fixtures.mjs）で作った HLS を、配信のしかた（暗号化・Referer の確認・
// 遅延・DRM・ライブ・入れ物・URL の形）を変えて返す。
// mode は /media/<mode>/<file> の <mode>。複数の性質は + でつなぐ（例: enc+ref）。
function videoResponse(mode, file, req, counts = new Map()) {
  const modes = new Set(mode.split('+'));
  // 見ていたページ（またはその中の iframe の再生画面）から送られた要求だけに答える CDN。
  if (modes.has('ref') && !/\/(watch|player)\//.test(req.headers.referer ?? '')) return { status: 403 };
  // 知らないオリジン（拡張など）からの要求を断る CDN。ページと同じオリジンからの要求には Origin が付かない。
  if (modes.has('orig') && /^chrome-extension:/.test(req.headers.origin ?? '')) return { status: 403 };
  // 動画のつもりの URL が、ログインし直しを求める HTML を 200 で返す。
  if (modes.has('html')) return { status: 200, type: 'text/html', body: Buffer.from('<!doctype html><title>login</title>') };
  // moved: 画質のプレイリストを別の場所（moved/）へ転送する配信。転送前の場所では、無いパスにもアプリの HTML を 200 で返す。
  if (modes.has('moved') && !file.startsWith('moved/')) {
    if (/^playlist-\d+\.m3u8$/.test(file)) return { status: 302, location: `moved/${file}` };
    if (file !== 'master.m3u8') return { status: 200, type: 'text/html', body: Buffer.from('<!doctype html><title>app</title><div id="app"></div>') };
  }
  // badseg: セグメントだけが、ログインし直しを求める HTML を 200 で返す。セグメントの URL にはトークンのクエリが付く。
  if (modes.has('badseg') && file.endsWith('.ts')) return { status: 200, type: 'text/html', body: Buffer.from('<!doctype html><title>login</title>') };
  if (file === 'key.bin') return { status: 200, type: 'application/octet-stream', body: VIDEO_KEY };
  // プレイリストの URL に .m3u8 が付かない配信（/media/noext/master など）。
  const name = modes.has('noext') && !/\.[a-z0-9]+$/.test(file) ? `${file}.m3u8` : file;
  const hlsDir = join(VIDEO_DIR, modes.has('fmp4') ? 'hls-fmp4' : 'hls');
  // 拡張子は .mp4 でも、中身は MPEG-TS（別形式）を返す。
  const path =
    name === 'clip.mp4' ? (modes.has('ts') ? join(VIDEO_DIR, 'hls', 'segment-3-1.ts') : join(VIDEO_DIR, name)) : join(hlsDir, basename(name));
  if (!existsSync(path)) return { status: 404 };
  let body = readFileSync(path);
  const isPlaylist = name.endsWith('.m3u8');
  const isMediaPlaylist = isPlaylist && name !== 'master.m3u8';
  // 2 つの画質の BANDWIDTH を同じにする（どちらを選ぶかを帯域だけでは決められない）。
  if (modes.has('nores') && name === 'master.m3u8') body = Buffer.from(body.toString().replace(/,RESOLUTION=\d+x\d+/g, ''));
  if (modes.has('tie') && name === 'master.m3u8') body = Buffer.from(body.toString().replace(/BANDWIDTH=\d+/g, 'BANDWIDTH=500000'));
  if (modes.has('noext') && isPlaylist) body = Buffer.from(body.toString().replace(/(playlist-\d+)\.m3u8/g, '$1'));
  if (isMediaPlaylist) {
    let text = body.toString();
    if (modes.has('enc')) text = text.replace('#EXT-X-INDEPENDENT-SEGMENTS', `#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${VIDEO_IV}`);
    if (modes.has('drm')) text = text.replace('#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"');
    // 鍵をそのまま配る（DRM ではない）SAMPLE-AES。
    if (modes.has('sample')) text = text.replace('#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin",IV=0x' + VIDEO_IV);
    if (modes.has('badseg')) text = text.replace(/^(segment-.*\.ts)$/gm, '$1?token=secret');
    if (modes.has('live')) text = text.replace('#EXT-X-PLAYLIST-TYPE:VOD\n', '').replace('#EXT-X-ENDLIST', '');
    body = Buffer.from(text);
  }
  if (modes.has('enc') && name.endsWith('.ts')) {
    const c = createCipheriv('aes-128-cbc', VIDEO_KEY, Buffer.from(VIDEO_IV, 'hex'));
    body = Buffer.concat([c.update(body), c.final()]);
  }
  // messy: 行の書き方が乱れたプレイリスト（マスターは BOM・CRLF・コメント・STREAM-INF と URI の間のタグ、メディアは CR だけの改行）。
  if (modes.has('messy') && isPlaylist) {
    const text = body.toString();
    body = Buffer.from(
      isMediaPlaylist
        ? text.replace(/\n/g, '\r')
        : `\uFEFF${text.replace(/^(#EXT-X-STREAM-INF:.*)$/gm, '$1\n# 画質の説明\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z').replace(/\n/g, '\r\n')}`,
    );
  }
  // text: プレイリストを text/plain で返す配信。
  const playlistType = modes.has('text') ? 'text/plain; charset=utf-8' : 'application/vnd.apple.mpegurl';
  const type = isPlaylist ? playlistType : name.endsWith('.mp4') || name.endsWith('.m4s') ? 'video/mp4' : 'video/mp2t';
  // slowcheck: 2 回目からのマスターの取得（拡張が中身を確かめに来たとき）を遅らせる。
  const recheck = modes.has('slowcheck') && name === 'master.m3u8' && (counts.get(req.url) ?? 0) > 1;
  // partial: Range の要求には、プレイリストの前半だけを 206 で返す（全体の大きさは知らせない）。
  const partial = modes.has('partial') && isPlaylist && req.headers.range !== undefined;
  return { status: 200, type, body, partial, delay: (modes.has('slow') && name.endsWith('.ts') ? 1500 : 0) || (recheck ? 3000 : 0) };
}

// hls.js と同じように、ページのスクリプトがマスターと最高画質のプレイリストを fetch で読み込む。
// sw のときは、ページの Service Worker を通して読み込む（拡張からはタブに属さない要求に見える）。
const watchPage = (mode) => {
  const modes = new Set(mode.split('+'));
  const master = modes.has('noext') ? 'master' : 'master.m3u8';
  const viaWorker = modes.has('sw')
    ? `if (!navigator.serviceWorker.controller) {
        await navigator.serviceWorker.register('/sw.js');
        await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      }`
    : '';
  return `<script>
  (async () => {
    ${viaWorker}
    const master = await (await fetch('/media/${mode}/${master}')).text();
    const variant = master.split(/\\r\\n|\\r|\\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).pop();
    await fetch('/media/${mode}/' + variant);
    // 再生画面を開いたことを、同じ URL のまま履歴に書き込むページ。
    if (${JSON.stringify(mode)}.includes('replace')) history.replaceState({ opened: true }, '');
    document.title = 'loaded ${mode}';
  })();
</script>`;
};

// ページへの要求を、ページの代わりに取りに行くだけの Service Worker。
const SERVICE_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).pathname.startsWith('/media/')) e.respondWith(fetch(e.request));
});`;

export const COLORS = {
  og: [220, 40, 40],
  poster: [40, 160, 60],
  oembed: [40, 80, 220],
  ogVideo: [200, 120, 20],
  frame: [180, 40, 200],
  tainted: [20, 190, 190],
  page: [250, 230, 40],
};

const html = (title, head = '', body = '') =>
  `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body style="margin:0">${body}</body></html>`;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

export async function startServers() {
  const state = { video: null, counts: new Map(), videoRequests: [] };
  const cdn = createServer((req, res) => {
    if (req.url === '/video.webm' && state.video) {
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': state.video.length });
      return res.end(state.video);
    }
    res.writeHead(404).end();
  });
  const cdnPort = await listen(cdn);
  const cdnOrigin = `http://127.0.0.1:${cdnPort}`;

  const main = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    state.counts.set(p, (state.counts.get(p) ?? 0) + 1);
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': type, ...headers });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const page = (title, head, body) => send(200, 'text/html; charset=utf-8', html(title, head, body));
    const fill = (rgb, text = '') =>
      `<div style="width:100vw;height:100vh;background:rgb(${rgb.join(',')})">${text}</div>`;

    if (p.startsWith('/img/')) {
      const name = p.slice(5).replace(/\.png$/, '');
      if (!COLORS[name]) return send(404, 'text/plain', 'no');
      return send(200, 'image/png', solidPng(640, 360, COLORS[name]));
    }
    if (p === '/oembed.json') {
      return send(200, 'application/json', JSON.stringify({ type: 'video', version: '1.0', thumbnail_url: '/img/oembed.png' }));
    }
    if (p === '/upload-video' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      state.video = Buffer.concat(chunks);
      return send(200, 'text/plain', 'ok');
    }
    if (p.startsWith('/media/')) {
      const [, , mode, ...rest] = p.split('/');
      const r = videoResponse(mode, rest.join('/'), req, state.counts);
      state.videoRequests.push({ path: p, referer: req.headers.referer ?? null, cookie: req.headers.cookie ?? null });
      if (r.location) return send(r.status, 'text/plain', '', { Location: r.location });
      if (r.status !== 200) return send(r.status, 'text/plain', 'no');
      const body = r.partial ? r.body.subarray(0, Math.floor(r.body.length / 2)) : r.body;
      const reply = () => send(r.partial ? 206 : 200, r.type, body, { 'Content-Length': body.length });
      if (r.delay) {
        const timer = setTimeout(reply, r.delay);
        req.on('close', () => clearTimeout(timer));
        return undefined;
      }
      return reply();
    }
    if (p === '/sw.js') return send(200, 'text/javascript', SERVICE_WORKER);
    // URL はプレイリストらしいが、中身は JSON の API（text/plain で返す）。
    if (p === '/api/playlist') return send(200, 'text/plain', JSON.stringify({ items: [] }));
    if (p === '/fake-playlist') return page('API', '', "<script>fetch('/api/playlist').then(() => (document.title = 'loaded'));</script>");
    // 別オリジン（localhost）の iframe の中の再生画面が動画を読み込む。
    if (p.startsWith('/embed/')) {
      const port = new URL(`http://${req.headers.host}`).port;
      return page('埋め込みの動画', '', `<iframe src="http://localhost:${port}/player/${p.slice(7)}" width="640" height="360"></iframe>`);
    }
    if (p.startsWith('/player/')) {
      return send(200, 'text/html; charset=utf-8', html('再生画面', '', watchPage(p.slice(8))), { 'Set-Cookie': 'session=watch; Path=/' });
    }
    if (p.startsWith('/watch/')) {
      const mode = p.slice(7);
      if (mode.startsWith('mp4')) {
        const media = mode === 'mp4' ? 'plain' : mode.slice(4);
        return page('mp4 の動画', '', `<video src="/media/${media}/clip.mp4" preload="auto" muted width="320" height="180"></video>`);
      }
      return send(200, 'text/html; charset=utf-8', html(`動画 ${mode}`, '', watchPage(mode)), { 'Set-Cookie': 'session=watch; Path=/' });
    }
    if (p === '/blank') return page('blank', '', '');
    // あとで見るに、開く前のリンクから足す。
    if (p === '/later-links') {
      return page('あとで読むリンク', '', `
        <a id="og-link" href="/og?from=links">  og の   記事を読む </a>
        <a id="poster-link" href="/video/poster"><img alt="動画のサムネ" src="/img/poster.png" width="64"></a>
        <a id="article-link" href="/article/later">記事</a>`);
    }
    // ×を付けたページ（/article/gone）へのリンクが、一覧の行・カード・メニュー・広い枠・本文の中にある。
    if (p === '/links') {
      const others = (n) => Array.from({ length: n }, (_, i) => `<a href="/other/${i}">他 ${i}</a>`).join(' ');
      return page('リンク集', '', `
        <nav><ul><li id="nav-item"><a id="nav-link" href="/article/gone">メニュー</a></li><li><a href="/other/menu">他</a></li></ul></nav>
        <main>
          <ul id="feed">
            <li id="row-gone"><a id="row-link" href="/article/gone?ref=feed">消したい記事</a> <a href="/user/1">作者</a> <a href="/tag/x">#x</a></li>
            <li id="row-keep"><a id="keep-link" href="/article/keep">残す記事</a></li>
          </ul>
          <div class="grid"><div class="post-card" id="card-gone"><a id="card-link" href="/article/gone#top"><span>カード</span></a></div></div>
          <ul><li id="big-row"><a id="big-link" href="/article/gone">まとめ</a> ${others(6)}</li></ul>
          <p id="para">本文の中の <a id="para-link" href="/article/gone">リンク</a> です。</p>
        </main>`);
    }
    if (p.startsWith('/article/')) {
      const name = decodeURIComponent(p.slice(9));
      return page(`記事 ${name}`, '', `${fill(COLORS.page, `<p>${name} の本文です。東京タワーと富士山の話。</p>`)}`);
    }
    if (p === '/og') {
      return page('og ページ', `<meta property="og:image" content="/img/og.png"><meta property="og:site_name" content="テストサイト">`, fill(COLORS.page, 'og 本文'));
    }
    if (p === '/video/poster') {
      return page('poster 動画', '<meta property="og:image" content="/img/og.png">', `<video poster="/img/poster.png" width="640" height="360"></video>`);
    }
    if (p === '/video/oembed') {
      return page(
        'oembed 動画',
        `<link rel="alternate" type="application/json+oembed" href="/oembed.json?url=x"><meta property="og:image" content="/img/og.png">`,
        '<p>動画</p>',
      );
    }
    if (p === '/wordpress') {
      return page(
        'ブログ記事',
        `<link rel="alternate" type="application/json+oembed" href="/oembed-rich.json"><meta property="og:image" content="/img/og.png">`,
        `<video autoplay muted loop playsinline poster="/img/poster.png" style="width:640px;height:360px"></video>${fill(COLORS.page, '記事')}`,
      );
    }
    if (p === '/oembed-rich.json') {
      return send(200, 'application/json', JSON.stringify({ type: 'rich', version: '1.0', thumbnail_url: '/img/oembed.png' }));
    }
    if (p === '/video/og') {
      return page(
        'og:video 動画',
        `<meta property="og:video" content="/v.mp4"><meta property="og:image" content="/img/ogVideo.png">`,
        '<p>動画</p>',
      );
    }
    if (p === '/video/frame') {
      const [r, g, b] = COLORS.frame;
      return page(
        'フレーム動画',
        '',
        `<video id="v" muted playsinline width="640" height="360"></video>
        <script>
          const c = document.createElement('canvas'); c.width = 320; c.height = 180;
          const ctx = c.getContext('2d');
          setInterval(() => { ctx.fillStyle = 'rgb(${r},${g},${b})'; ctx.fillRect(0, 0, 320, 180); }, 30);
          const v = document.getElementById('v');
          v.srcObject = c.captureStream(30);
          v.play();
        </script>`,
      );
    }
    if (p === '/video/tainted') {
      return page(
        'クロスオリジン動画',
        '',
        `<video id="v" muted playsinline loop src="${cdnOrigin}/video.webm" style="display:block;width:640px;height:360px"></video>
        <script>document.getElementById('v').play();</script>`,
      );
    }
    if (p === '/video/recorder') {
      const [r, g, b] = COLORS.tainted;
      return page(
        'recorder',
        '',
        `<script>
          window.recordVideo = async () => {
            const c = document.createElement('canvas'); c.width = 320; c.height = 180;
            const ctx = c.getContext('2d');
            const timer = setInterval(() => { ctx.fillStyle = 'rgb(${r},${g},${b})'; ctx.fillRect(0, 0, 320, 180); }, 30);
            const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' });
            const parts = [];
            rec.ondataavailable = (e) => parts.push(e.data);
            const done = new Promise((r) => (rec.onstop = r));
            rec.start(100);
            await new Promise((r) => setTimeout(r, 1500));
            rec.stop();
            await done;
            clearInterval(timer);
            await fetch('/upload-video', { method: 'POST', body: new Blob(parts) });
          };
        </script>`,
      );
    }
    const statusMatch = p.match(/^\/status\/(\d{3})$/);
    if (statusMatch) {
      const code = Number(statusMatch[1]);
      if (code === 301) return send(301, 'text/plain', '', { Location: '/status/moved-target' });
      return send(code, 'text/html', html(`status ${code}`));
    }
    if (p === '/status/moved-target') return page('moved target', '', 'moved');
    if (p === '/status/slow') {
      const timer = setTimeout(() => send(200, 'text/html', html('slow')), 15000);
      req.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return send(404, 'text/plain', 'not found');
  });
  const mainPort = await listen(main);

  const probe = createServer();
  const deadPort = await listen(probe);
  await new Promise((r) => probe.close(r));

  return {
    origin: `http://127.0.0.1:${mainPort}`,
    cdnOrigin,
    deadOrigin: `http://127.0.0.1:${deadPort}`,
    state,
    async close() {
      for (const s of [main, cdn]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
      }
    },
  };
}
