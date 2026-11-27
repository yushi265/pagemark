import { createServer } from 'node:http';
import { solidPng } from './png.js';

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

/**
 * 2 つのオリジンを立てる。main はテストページ、cdn はクロスオリジン動画（CORS ヘッダなし）用。
 */
export async function startServers() {
  const state = { video: null, counts: new Map() };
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
    if (p === '/blank') return page('blank', '', '');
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

  // 「つながらない」用に、いったん確保してすぐ閉じたポート。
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
