// E2E テストで配信する HLS（MPEG-TS の H.264/AAC、2 画質）と mp4 を作る。
// ffmpeg を開発環境に入れずに済むよう、Google Chrome の WebCodecs で符号化し、同梱の Mediabunny で書き出す。
// Playwright 同梱の Chromium は H.264 と AAC の符号化器を持たないため、channel: 'chrome' を使う。
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'tests', 'e2e', 'fixtures', 'video');
const mediabunny = readFileSync(join(root, 'extension', 'vendor', 'mediabunny.js'));

const server = createServer((req, res) => {
  if (req.url === '/mediabunny.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end(mediabunny);
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  return res.end('<!doctype html><title>gen</title>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage();
await page.goto(origin);

const files = await page.evaluate(async () => {
  const mb = await import('/mediabunny.js');
  const SECONDS = 6;
  const FPS = 30;
  const toBase64 = (buf) => {
    let s = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  // 画質ごとに中央の色を変え、保存された mp4 がどちらの画質から作られたかを E2E で見分けられるようにする。
  function makeCanvas(width, height, rgb) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    return {
      canvas,
      draw(frame) {
        ctx.fillStyle = `rgb(${rgb.join(',')})`;
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = '#fff';
        ctx.fillRect((frame * 4) % width, 0, 8, height);
        // 単色だけだと画質によらず符号量がほぼ同じになり、マスタープレイリストの BANDWIDTH で画質を見分けられない。
        for (let i = 0; i < 200; i++) {
          ctx.fillStyle = `hsl(${Math.random() * 360} 80% 50%)`;
          ctx.fillRect(Math.random() * width, height * 0.8 + Math.random() * height * 0.2, 4, 4);
        }
      },
    };
  }

  function makeAudio() {
    const ctx = new OfflineAudioContext(2, 48000 * SECONDS, 48000);
    const buffer = ctx.createBuffer(2, 48000 * SECONDS, 48000);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < data.length; i++) data[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    return buffer;
  }

  async function encode(output, variants) {
    const sources = variants.map((v) => {
      const pic = makeCanvas(v.width, v.height, v.rgb);
      const source = new mb.CanvasSource(pic.canvas, { codec: 'avc', bitrate: v.bitrate, keyFrameInterval: 2 });
      output.addVideoTrack(source, { frameRate: FPS });
      return { pic, source };
    });
    const audio = new mb.AudioBufferSource({ codec: 'aac', bitrate: 64000 });
    output.addAudioTrack(audio);
    await output.start();
    for (let f = 0; f < SECONDS * FPS; f++) {
      for (const { pic, source } of sources) {
        pic.draw(f);
        await source.add(f / FPS, 1 / FPS);
      }
    }
    await audio.add(makeAudio());
    await output.finalize();
  }

  const out = {};
  const targets = new Map();
  const hls = new mb.Output({
    format: new mb.HlsOutputFormat({ segmentFormat: new mb.MpegTsOutputFormat(), targetDuration: 2 }),
    target: new mb.PathedTarget('master.m3u8', ({ path }) => {
      const t = new mb.BufferTarget();
      targets.set(path, t);
      return t;
    }),
  });
  await encode(hls, [
    { width: 320, height: 180, bitrate: 200_000, rgb: [40, 80, 220] },
    { width: 640, height: 360, bitrate: 800_000, rgb: [220, 40, 40] },
  ]);
  for (const [path, t] of targets) out[`hls/${path}`] = toBase64(t.buffer);

  const mp4Target = new mb.BufferTarget();
  const mp4 = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target: mp4Target });
  await encode(mp4, [{ width: 320, height: 180, bitrate: 200_000, rgb: [40, 160, 60] }]);
  out['clip.mp4'] = toBase64(mp4Target.buffer);
  return out;
});

await browser.close();
server.close();

rmSync(outDir, { recursive: true, force: true });
for (const [path, b64] of Object.entries(files)) {
  const file = join(outDir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(b64, 'base64'));
  console.log(path, Buffer.from(b64, 'base64').length);
}

// fMP4（CMAF）の HLS は、いま書き出した MPEG-TS の HLS から作り直す。
await import('./gen-fmp4-fixtures.mjs');
