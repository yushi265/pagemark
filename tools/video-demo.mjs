// 動画の保存を手元のブラウザで試すための配信サーバー。E2E と同じテストサーバーを立てて、試せるページの URL を出す。
// Ctrl+C で止める。
import { startServers } from '../tests/e2e/support/server.js';

const server = await startServers();
const pages = [
  ['ふつうの HLS（2 画質。640×360 が保存される）', '/watch/plain'],
  ['AES-128 で暗号化され、Referer を確かめる HLS', '/watch/enc+ref'],
  ['セグメントがゆっくり届く HLS（中止を試す）', '/watch/slow'],
  ['セグメントが fMP4（CMAF）の HLS', '/watch/fmp4+ref'],
  ['URL に .m3u8 が付かず、text/plain で返るプレイリスト', '/watch/noext+text'],
  ['ページの Service Worker を通して読み込む HLS', '/watch/sw+ref'],
  ['別オリジンの iframe の中で再生する HLS', '/embed/ref'],
  ['DRM（SAMPLE-AES）付きの HLS（断られる）', '/watch/drm'],
  ['鍵をそのまま配る SAMPLE-AES の HLS（未対応として断られる）', '/watch/sample'],
  ['ライブ配信の HLS（断られる）', '/watch/live'],
  ['mp4 の直リンク（<video>）', '/watch/mp4'],
];
console.log('動画の保存を試せるページ:');
for (const [label, path] of pages) console.log(`  ${label}\n    ${server.origin}${path}`);
console.log('\nCtrl+C で止めます。');
process.on('SIGINT', async () => {
  await server.close();
  process.exit(0);
});
