import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { createCipheriv } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { solidPng } from './png.js';

const VIDEO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'video');
export const VIDEO_KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const VIDEO_IV = '000102030405060708090a0b0c0d0e0f';

// tools/gen-video-fixtures.mjs で作った HLS を、配信のしかた（暗号化・Referer の確認・遅延・DRM・ライブ）を変えて返す。
// mode は /media/<mode>/<file> の <mode>。複数の性質は + でつなぐ（例: enc+ref）。
function videoResponse(mode, file, req) {
  const modes = new Set(mode.split('+'));
  if (modes.has('ref') && !(req.headers.referer ?? '').includes('/watch/')) return { status: 403 };
  // 動画のつもりの URL が、ログインし直しを求める HTML を 200 で返す。
  if (modes.has('html')) return { status: 200, type: 'text/html', body: Buffer.from('<!doctype html><title>login</title>') };
  if (file === 'key.bin') return { status: 200, type: 'application/octet-stream', body: VIDEO_KEY };
  // 拡張子は .mp4 でも、中身は MPEG-TS（別形式）を返す。
  const path =
    file === 'clip.mp4' ? (modes.has('ts') ? join(VIDEO_DIR, 'hls', 'segment-3-1.ts') : join(VIDEO_DIR, file)) : join(VIDEO_DIR, 'hls', basename(file));
  if (!existsSync(path)) return { status: 404 };
  let body = readFileSync(path);
  const isMediaPlaylist = file.endsWith('.m3u8') && file !== 'master.m3u8';
  // 2 つの画質の BANDWIDTH を同じにする（どちらを選ぶかを帯域だけでは決められない）。
  if (modes.has('nores') && file === 'master.m3u8') body = Buffer.from(body.toString().replace(/,RESOLUTION=\d+x\d+/g, ''));
  if (modes.has('tie') && file === 'master.m3u8') body = Buffer.from(body.toString().replace(/BANDWIDTH=\d+/g, 'BANDWIDTH=500000'));
  if (isMediaPlaylist) {
    let text = body.toString();
    if (modes.has('enc')) text = text.replace('#EXT-X-INDEPENDENT-SEGMENTS', `#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${VIDEO_IV}`);
    if (modes.has('drm')) text = text.replace('#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"');
    if (modes.has('live')) text = text.replace('#EXT-X-PLAYLIST-TYPE:VOD\n', '').replace('#EXT-X-ENDLIST', '');
    body = Buffer.from(text);
  }
  if (modes.has('enc') && file.endsWith('.ts')) {
    const c = createCipheriv('aes-128-cbc', VIDEO_KEY, Buffer.from(VIDEO_IV, 'hex'));
    body = Buffer.concat([c.update(body), c.final()]);
  }
  const type = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.mp4') ? 'video/mp4' : 'video/mp2t';
  return { status: 200, type, body, delay: modes.has('slow') && file.endsWith('.ts') ? 1500 : 0 };
}

// hls.js と同じように、ページのスクリプトがマスターと最高画質のプレイリストを fetch で読み込む。
const watchPage = (mode) => `<script>
  (async () => {
    const master = await (await fetch('/media/${mode}/master.m3u8')).text();
    const variant = master.trim().split('\\n').filter((l) => !l.startsWith('#')).pop();
    await fetch('/media/${mode}/' + variant);
    document.title = 'loaded ${mode}';
  })();
</script>`;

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
      const r = videoResponse(mode, rest.join('/'), req);
      state.videoRequests.push({ path: p, referer: req.headers.referer ?? null, cookie: req.headers.cookie ?? null });
      if (r.status !== 200) return send(r.status, 'text/plain', 'no');
      const reply = () => send(200, r.type, r.body, { 'Content-Length': r.body.length });
      if (r.delay) {
        const timer = setTimeout(reply, r.delay);
        req.on('close', () => clearTimeout(timer));
        return undefined;
      }
      return reply();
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
