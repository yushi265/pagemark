// E2E の fMP4（CMAF）の HLS を、tests/e2e/fixtures/video/hls の MPEG-TS から作る。
// 符号化し直さずに入れ物だけを替えるので、Chrome も符号化器も要らず、映像と音声は TS 版と同じになる。
import { Input, Output, Conversion, HlsInputFormat, ALL_FORMATS, UrlSource, HlsOutputFormat, CmafOutputFormat, PathedTarget, BufferTarget } from 'mediabunny';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const videoDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'e2e', 'fixtures', 'video');
const srcDir = join(videoDir, 'hls');
const outDir = join(videoDir, 'hls-fmp4');

const fetchFile = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return new Response(readFileSync(fileURLToPath(url)));
};

const input = new Input({
  formats: [new HlsInputFormat(), ...ALL_FORMATS],
  source: new UrlSource(pathToFileURL(join(srcDir, 'master.m3u8')).href, { fetchFn: fetchFile }),
});
const targets = new Map();
const output = new Output({
  format: new HlsOutputFormat({ segmentFormat: new CmafOutputFormat(), targetDuration: 2 }),
  target: new PathedTarget('master.m3u8', ({ path }) => {
    const t = new BufferTarget();
    targets.set(path, t);
    return t;
  }),
});
const conversion = await Conversion.init({ input, output, tracks: 'all', showWarnings: false });
if (!conversion.isValid) throw new Error(`変換できません: ${JSON.stringify(conversion.discardedTracks.map((t) => t.reason))}`);
await conversion.execute();

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [path, t] of targets) {
  writeFileSync(join(outDir, path), Buffer.from(t.buffer));
  console.log(`hls-fmp4/${path}`, t.buffer.byteLength);
}
