# ブックマークしたページの動画を保存する機能の調査

調査日: 2026-11-28。この調査ではコードを書いていない。出典の URL は各節の末尾に付けた。「未確認」と書いたことは、一次資料で確かめられなかったか、実機で試していない。

参考にした拡張: [Stream Recorder - HLS & m3u8 Video Downloader](https://chromewebstore.google.com/detail/iogidnfllpdhagebkblkgbfijkbkjdmm)

## 結論（先に要点）

- **作れる。** HLS（m3u8）の VOD と mp4 の直リンクは、拡張の中だけで再エンコードせずに 1 つの mp4 にまとめられる。ライブも録れるが、ブラウザを閉じると止まる。
- **設計案:** 動画の検出は `webRequest`（観察だけ）。取得と mux は offscreen document の中の Worker が Mediabunny（MPL-2.0）で行う。途中のデータは OPFS に書き、できあがった mp4 を `downloads.download` でダウンロードフォルダの `pagemark-video\` に保存する。保存した記録は IndexedDB に `videos` ストアを足して持ち、カードとサイドパネルに出す。
- **対応しないもの:** DRM（SAMPLE-AES、Widevine・FairPlay・PlayReady などの鍵形式、暗号化された fMP4）と YouTube（`youtube.com`・`youtu.be`・`youtube-nocookie.com`・`googlevideo.com`）。どちらもコードで検出して断る。
- **作業量の目安:** 1 人で 13〜19.5 日（約 3〜4 週間）。最初の 1〜2 日で Brave の実機確認とプロトタイプを作り、Mediabunny の HLS 入力で足りるかを決める。
- **決めてほしいこと:** 保存先、AES-128（DRM ではない鍵）に対応するか、ライブを初版に入れるか、ストアに公開しないかどうか、ブックマークを消したときに動画も消すか（[§6](#6-決めてほしいこと)）。

---

## 1. 仕組み

### 1.1 参考拡張（Stream Recorder）がしていること

- 一般的な HLS（m3u8）で配信される「ライブとアーカイブ」を保存する。mp4 のソースは独自の「キャプチャ機能」で録画する。
- ストアの説明文に「再エンコードせずに同じ画質のまま mp4 に変換する」「変換は拡張の中で行い、外部のサーバーは使わない」とある。
- 使い方は「動画を再生する → アクションボタンが有効になっていれば押す → 有効にならなければキャプチャモードを試す」。つまり、再生中にページが読み込んだ m3u8 を拾う方式で、拾えないときに画面の録画へ切り替える。
- ストアの説明にも公式サイトにも、YouTube と DRM への言及はない（著作権は利用者が確かめるように、とだけある）。2026-11-28 時点で利用者は約 100 万人、バージョンは 2.2.9。

出典: <https://chromewebstore.google.com/detail/iogidnfllpdhagebkblkgbfijkbkjdmm> ／ <https://www.hlsloader.com/>

### 1.2 ページが読み込む動画の見つけ方

MSE で再生するプレイヤー（hls.js など）では `video.src` が `blob:` になる。このため DOM を見ても元の URL は分からず、ネットワークを見る必要がある。

| 方法 | 長所 | 短所 |
| --- | --- | --- |
| **`chrome.webRequest.onResponseStarted`（観察のみ）**（推奨） | MV3 でも使える。プレイヤーの種類に関係なく、iframe の中の要求も拾える。`responseHeaders` で Content-Type も見られる | `webRequest` 権限を足す必要がある。Service Worker がリクエストのたびに起きないよう、URL の条件を絞る |
| `scripting.executeScript` で `performance.getEntriesByType('resource')` と `video.currentSrc` を読む | 権限を足さなくてよい。必要なとき（パネルを開いたとき）だけ動く | Resource Timing のバッファ（既定 250 件）が埋まると取りこぼす。Content-Type が分からない。拾えるのは開いた後に残っていた分だけ |
| content script で fetch や XHR を書き換える | 応答の中身まで見られる | 壊れやすい。ページの動作に割り込む。pagemark の方針（ページに手を入れない）と合わない |

MV3 で使えなくなったのは `webRequestBlocking` だけで、それ以外の `webRequest` は今までどおり使える。使うには `webRequest` 権限とホスト権限が要る（pagemark は `<all_urls>` をすでに持っている）。サブリソースの要求を拾うには、要求先と要求元の両方にアクセスできる必要がある。

判定の手順:

1. 要求の URL のパスが `.m3u8` か `.mp4` で終わる。または Content-Type が `application/vnd.apple.mpegurl`・`application/x-mpegURL`・`video/mp4` のどれか。
2. タブごとに見つけたものを `chrome.storage.session` に入れる。そのタブが別のページへ移ったら消す。既存の `webNavigation` で移動を検出できる。
3. 見つけたのがマスタープレイリスト（`#EXT-X-STREAM-INF` を含む）なら、解像度とビットレートの一覧を出す。メディアプレイリストが別に見つかっていても、まとめて 1 本として扱う。

出典: <https://developer.chrome.com/docs/extensions/reference/api/webRequest>

### 1.3 セグメントを取得して 1 つの mp4 にまとめる流れ

1. プレイリストを取得して解析する。
2. 画質（variant）を選ぶ。
3. セグメント（MPEG-TS または fMP4）を順に取得する。
4. AES-128 のときは復号する。
5. 再エンコードせずに mux し直す（transmux）。
6. ファイルに書き出す。

RFC 8216 の決まりで、この流れに関係するもの:

- `EXT-X-KEY` の `METHOD` は `NONE`・`AES-128`・`SAMPLE-AES` の 3 つ。`AES-128` はセグメント全体を AES-CBC で暗号化したもの。IV は `IV` 属性で指定され、無ければメディアシーケンス番号を使う。WebCrypto の `AES-CBC` で復号できる。`SAMPLE-AES` はセグメント内の音声・映像のサンプルを暗号化したもので、FairPlay などの DRM に使われる。
- `EXT-X-ENDLIST` は、これ以上セグメントが足されないことを示す。これが無く、`EXT-X-PLAYLIST-TYPE: VOD` でもなければ、プレイリストは更新される。ライブとして扱い、`EXT-X-TARGETDURATION` の間隔で取り直す。

出典: <https://www.rfc-editor.org/rfc/rfc8216>

### 1.4 使えるライブラリとライセンス

| ライブラリ | ライセンス | できること | pagemark での評価 |
| --- | --- | --- | --- |
| **Mediabunny** | MPL-2.0 | MPEG-TS・HLS（.m3u8）を読み、MP4 を書く。Conversion API は、できる限りコピー（再エンコードしない）で変換する。HLS のライブも入力にでき、既定ではライブが終わるまで変換を続ける。`StreamTarget` は `FileSystemWritableFileStream` に直接書ける。サイズは読み書きの両方で数十 kB（min+gz） | **第一候補。** 純粋な JS で、WASM も SharedArrayBuffer も要らない。MPL-2.0 はファイル単位の copyleft なので、手を入れずに `vendor/` に置いてライセンスを添えれば足りる（`idb.LICENSE` と同じ扱い）。ただし AES-128 への対応はドキュメントに書かれていない。HLS 入力が自分でセグメントを取りに行くこと、その要求に Referer などを付けられるかも未確認 |
| mux.js（video.js） | Apache-2.0 | MPEG-TS を fMP4 に transmux する。`remux` で 1 つの fragmented MP4 の断片を作る | 第二候補。fMP4 の断片を順に並べて 1 ファイルにする。平らな mp4 にはならないが、再生はできる。状態は「Stable」（保守のみ） |
| m3u8-parser（video.js） | Apache-2.0 | プレイリストを解析する。`EXT-X-KEY` の method・uri・iv も取り出す（復号はしない） | Mediabunny の HLS 入力を使わずに自前で組む場合に使う |
| hls.js | Apache-2.0 | MSE 向けのプレイヤー。AES-128 の復号に対応している | 中の transmuxer を単独で使う公開 API が無い。ファイルへの書き出しには向かない |
| mp4box.js | BSD-3-Clause | MP4 の解析と分割 | MPEG-TS を扱えないので、HLS の主な用途には合わない |
| ffmpeg.wasm | 本体（`@ffmpeg/ffmpeg`）は MIT、**`@ffmpeg/core` は GPL-2.0-or-later** | 何でもできる | **採らない。** core が GPL。入力は WebAssembly の制約で 2 GB まで。公式の計測ではネイティブより 10〜25 倍遅い（10 秒の変換にネイティブ 5.2 秒、core 128.8 秒、core-mt 60.4 秒）。安定度は「experimental」。マルチスレッド版を使うには、manifest の `cross_origin_embedder_policy`・`cross_origin_opener_policy` でクロスオリジン分離が必要になる |

拡張ページの CSP の最低ラインには、もともと `'wasm-unsafe-eval'` が入っている。このため WASM を使う場合でも CSP は変えなくてよい（Mediabunny は WASM を使わない）。

出典:
- <https://mediabunny.dev> ／ <https://mediabunny.dev/guide/supported-formats-and-codecs> ／ <https://mediabunny.dev/guide/converting-media-files> ／ <https://mediabunny.dev/guide/writing-media-files> ／ <https://github.com/Vanilagy/mediabunny>
- <https://github.com/videojs/mux.js> ／ <https://github.com/videojs/m3u8-parser> ／ <https://github.com/video-dev/hls.js> ／ <https://github.com/gpac/mp4box.js>
- <https://ffmpegwasm.netlify.app/docs/faq> ／ <https://ffmpegwasm.netlify.app/docs/performance> ／ <https://raw.githubusercontent.com/ffmpegwasm/ffmpeg.wasm/main/packages/core/package.json>
- <https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy> ／ <https://developer.chrome.com/docs/extensions/reference/manifest/cross-origin-embedder-policy>

### 1.5 取得するときに気をつけること

- 拡張のページ（offscreen document を含む）からの `fetch` は、ホスト権限があれば CORS で止められない。Cookie は `credentials: 'include'` を付ければ送れる。
- **Referer や Origin を確かめる CDN がある。** これらは fetch では付けられないヘッダなので、`declarativeNetRequest` のセッションルールで、その取得の間だけ付け足す必要がある（権限 `declarativeNetRequestWithHostAccess` が増える）。初版では付けずに作り、403 になったサイトが出てから足す方法もある。どれくらいのサイトで必要になるかは未確認。
- 署名付き URL（期限付きのトークン）は、時間が経つと 403 になる。長い動画では、途中でプレイリストを取り直す処理が要る。

---

## 2. pagemark に入れたときの形

### 2.1 今のコードとのつながり

- manifest はすでに `downloads`・`unlimitedStorage`・`scripting`・`webNavigation`・`<all_urls>` を持っている。新たに要るのは `webRequest` と `offscreen` で、必要なら `declarativeNetRequestWithHostAccess` と `downloads.open` も足す。
- `extension/lib/backup.js` には、すでに「拡張が保存したファイルを downloadId で記録し、自分が保存したものだけを消す」処理がある。動画の保存も同じ考え方で作れる。
- 今の Service Worker は `URL.createObjectURL` を使えないので、バックアップは data URL でダウンロードしている（`backup.js:170`）。数 GB の動画ではこの方法を使えないため、offscreen document が必要になる（[§3](#3-manifest-v3-の制約)）。
- 別の worker が進めているサイドバーの作業（`yushi265/feat-tags-sidebar-display`）では、ツールバーで開くものを `toolbarOpens: 'sidepanel' | 'popup'` で選べるようにしている。登録や編集の UI は `popup/page-editor.js` に切り出して、サイドパネルとポップアップの両方で使う形になっている。動画の UI もこの共通部品に足すのが自然。
- IndexedDB は `DB_VERSION = 1`。動画の記録には、`DB_VERSION = 2` で `videos` ストアを足す。タグの作業も DB を変えるので、版の番号はタグの作業が main に入った後で決める。

### 2.2 保存の流れ（案）

1. ページで動画を再生する。`webRequest` が m3u8 か mp4 を見つけ、そのタブを「動画あり」として記録する。ツールバーのアイコンに小さな印を出すかどうかは決めていない。今のバッジは訪問回数に使っているので、印を出す場合は別の形を考える。
2. サイドパネル（またはポップアップ）の「このページ」の欄に、見つけた動画を一覧で出す（種類が VOD かライブか、画質、長さ、見込みの容量）。YouTube や DRM のものは、理由を添えて「保存できません」と出す。
3. 「動画を保存」を押す。ページがまだ登録されていなければ、今の登録処理（`register.js`）で先にブックマークを作る。サムネイルや本文も今までどおり取る。
4. Service Worker が offscreen document を作り、仕事を渡す。進み具合は `runtime` のメッセージでパネルと一覧ページに伝える。
5. できあがった mp4 を `ダウンロード\pagemark-video\<ドメイン>-<タイトル>-<日時>.mp4` に保存する。`videos` ストアには `{ id, bookmarkId, sourceUrl, kind: 'hls'|'mp4', live, status, bytes, duration, downloadId, filename, createdAt, error }` を記録する。

### 2.3 保存先

| 案 | 長所 | 短所 |
| --- | --- | --- |
| **ダウンロードフォルダ（`pagemark-video\`）**（推奨） | 普通のファイルなので、ほかのプレイヤーで見たり移したりできる。拡張を消しても残る。バックアップの JSON が大きくならない | ファイルを移したり消したりすると、記録と実体がずれる。`downloads.search` で確かめて「見つかりません」と出す |
| 拡張の中（OPFS か IndexedDB） | ブックマークと一体で扱える。拡張のページの中で再生できる | 拡張を消すとデータも消える。ディスクの容量が外から見えない。書き出しやバックアップに入れられない（数 GB になる） |
| 毎回保存先を選ぶ（`showSaveFilePicker`） | 好きな場所に保存できる | 直前のユーザー操作が要るので、Service Worker や offscreen では呼べない。パネルを閉じると書き込みが止まる |

推奨の流れでも、組み立ての途中は OPFS を使う。Worker の中で `createSyncAccessHandle` を使い、セグメントを受け取った順にディスクへ書いていく。こうするとメモリに全体を持たずに済む（[§3.3](#33-メモリと容量)）。

出典: <https://developer.chrome.com/docs/extensions/reference/api/downloads> ／ <https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system> ／ <https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker>

### 2.4 容量の扱い

- 保存を始める前に、`BANDWIDTH × 長さ` から見込みの容量を出して見せる。目安は 1080p（4〜8 Mbps）で 1 時間あたり 1.8〜3.6 GB。
- OPFS は拡張のストレージの割り当てに数えられる。pagemark は `unlimitedStorage` を持っているので、割り当ての上限と追い出しの対象からは外れる。それでもディスクの空きは減るので、`navigator.storage.estimate()` で空きを確かめ、足りなければ始めない。
- ダウンロードが終わったら、OPFS の途中ファイルを消す。失敗したときや中止したときも消す。次に起動したときには、残っている途中ファイルを片付ける。
- 書き出しやバックアップの JSON には、動画の記録（ファイル名・元の URL・長さ）だけを入れ、動画そのものは入れない。

出典: <https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies>

### 2.5 カードとサイドバーでの見せ方

- **カード（一覧ページ）:** サムネイルの隅に 🎞 と長さ（例 `12:34`）を出す。保存中は進み具合の帯を、失敗したときは赤い印を出す。カードのメニューには「動画を開く」（`downloads.open`）、「フォルダで表示」（`downloads.show`）、「動画の記録を外す」を置く。
- **左のサイドバー（一覧ページ）:** タグの欄の下に、「動画あり」の絞り込みと「保存中 n 件」を置く。保存中の件数は、押すと進み具合の一覧が開く。
- **サイドパネル（ツールバー）:** 「このページ」の編集欄の下に「このページの動画」を置く。見つけた動画の一覧、保存ボタン、進み具合、中止ボタンを並べる。保存した後は、ファイル名と「開く」を出す。
- **編集ダイアログ:** 保存した動画の一覧（同じページで何本保存してもよい）と、それぞれの「開く」「記録を外す」を出す。

---

## 3. Manifest V3 の制約

### 3.1 Service Worker が止まる

- Service Worker が止まるのは次のとき。
  - 何もしない状態が 30 秒続いたとき（イベントを受けるか、拡張の API を呼ぶとタイマーが戻る）。
  - 1 つの処理が 5 分を超えたとき。
  - `fetch()` の応答が 30 秒以上来ないとき。
- Chrome 109 からは、offscreen document から届くメッセージでもタイマーが戻る。
- 公式ドキュメントは「予期せず止まっても壊れないように作ること」と書いている。グローバル変数は消えるので、状態はストレージに置く。
- このため、**取得と mux を Service Worker で行ってはいけない。** 長い動画では 5 分の制限に、ライブではそもそも終わりが無いことに引っかかる。

出典: <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle>

### 3.2 offscreen document は要るか

**要る。** 理由は次の 3 つ。

- Service Worker では Worker を作れず、`URL.createObjectURL` も使えない。
- offscreen document は、理由（reason）が `BLOBS`（Blob と `URL.createObjectURL` を使う）や `WORKERS`（Worker を作る）なら、**いつまで開いておけるかに制限が無い**。制限があるのは `AUDIO_PLAYBACK` だけで、音が 30 秒鳴らないと閉じられる。
- 中で使える拡張の API は `chrome.runtime` だけ。`downloads.download` は、offscreen が作った Blob URL を Service Worker に渡して呼んでもらう。

使い方の決まり:

- 拡張が同時に開ける offscreen document は 1 つだけ。保存の仕事はキューにして、1 つの document の中で同時に 1〜2 本ずつ処理する。
- 開いているかどうかは `runtime.getContexts()`（Chrome 116 以降）で確かめる。`minimum_chrome_version` は今 127 なので、条件を満たしている。
- 仕事が無くなったら `closeDocument()` で閉じる。

未確認: offscreen document で作った `blob:` URL を `downloads.download` に渡して保存できるか。公式ドキュメントには、blob や data の URL を渡せるかが書かれていない。プロトタイプの最初に確かめる。駄目なら、拡張のページ（下の「保存中」タブ）から保存する。

もう 1 つの案として、拡張のページ（`pages/recording.html`）を裏のタブで開いて仕事をさせる方法もある。ユーザーから見えるので、閉じれば止まることが分かりやすい。また、Brave で offscreen が使えなかったときの逃げ道になる。

出典: <https://developer.chrome.com/docs/extensions/reference/api/offscreen>

### 3.3 メモリと容量

- 取得したセグメントをメモリに溜めずに、Worker の中で OPFS の `SyncAccessHandle` にその場で書いていく。Mediabunny を使うなら、`StreamTarget` を OPFS のファイルにつなぐ。こうすると、メモリが使うのは数本のセグメントの分（数十 MB）で済む。
- 書き終えたら `getFile()` で `File` を取り出し、`URL.createObjectURL` にする。この `File` はディスク上のデータを指すので、メモリには読み込まれない。それをダウンロードに渡す。
- ffmpeg.wasm を採らないので、WASM の 2 GB の上限には関係しない。
- 中断から戻す: VOD は、何番目のセグメントまで書いたかを IndexedDB に残しておけば、ブラウザを開き直したときに続きから取れる（署名付き URL が切れていれば最初からやり直す）。ライブは、止まっていた間の分を取り戻せない。

### 3.4 必要な権限（Chrome と Brave）

| 権限 | 理由 | 今あるか |
| --- | --- | --- |
| `webRequest` | m3u8 や mp4 の要求を観察する | **足す** |
| `offscreen` | 取得と mux を長く続ける | **足す** |
| `downloads` | mp4 を保存する | ある |
| `downloads.open` | カードから動画を開く | 足す（任意。無ければ `downloads.show` だけ使う） |
| `declarativeNetRequestWithHostAccess` | Referer や Origin を確かめる CDN 向け | 必要になったら足す |
| `unlimitedStorage` | OPFS の途中ファイル | ある |
| `<all_urls>` | セグメントの取得、要求の観察 | ある |

Brave について:

- Brave は Chromium をもとにしているので、上の API は Chrome と同じに動くはず。ただし一次資料で確かめられたのは次の範囲だけ。
  - `webRequest`: Brave の Issue に関連する不具合が出ているので、使えることは確か。ただし、Brave の広告ブロックで弾かれた要求が `onError` に伝わらない不具合（#47985）が開いている。
  - 拡張のサイドパネル: 存在する。ポップアップのウィンドウからサイドパネルを開くとクラッシュする不具合（#59256）が開いている。
  - `chrome.offscreen`: 対応しているか、Brave の Issue からは分からなかった。**未確認**なので、実機で最初に確かめる。
- Brave Shields が CDN の要求を止めると、動画を見つけられない。ただし再生できているなら、その要求は止められていない。
- Brave の「Playlist」は Brave の中でオフライン再生するための機能で、ファイルとして取り出すことはできない（公式ページでは iOS のみ、DRM には対応しない）。pagemark でやろうとしていることとは重ならない。

出典: <https://developer.chrome.com/docs/extensions/reference/api/sidePanel> ／ <https://github.com/brave/brave-browser/issues?q=offscreen> ／ <https://github.com/brave/brave-browser/issues/47985> ／ <https://github.com/brave/brave-browser/issues/59256> ／ <https://brave.com/playlist/>

---

## 4. 線引き（DRM と YouTube）

### 4.1 Chrome ウェブストアの規約（一次資料）

- プログラムポリシーの「Malicious and Prohibited Products」に「Do not encourage, facilitate, or enable the unauthorized access, download, or streaming of copyrighted content or media.」とある。同じ箇所に「Do not facilitate unauthorized access to content on websites, such as circumventing paywalls or login restrictions.」ともある。
- **YouTube は名前を挙げて書かれている。** 審査に通らない理由を説明するトラブルシューティングのページの「Prohibited products」節（違反の通知 ID は Blue Zinc / Blue Copper / Blue Lithium / Blue Magnesium）に、よくある削除・却下の理由として「The extension is facilitating download of YouTube videos.」が挙がっている。同じ節には「…facilitating download of content that is in violation of the content owner's intellectual property rights.」もあり、「これが拡張の主な機能なら、公開を取り下げることを勧める」とある。
- 動画ダウンローダーそのものは禁止されていない。「Feature Products」に「…such as VPN extensions and video downloaders—may be restricted from feature in the store, but will still be available to users.」とあり、ストアのおすすめに載らないだけで公開はできる。
- 単一目的の決まり（Quality Guidelines）に「An extension must have a single purpose that is narrow and easy to understand.」とある。ブックマーク拡張に動画の保存を足すと、関係の薄い機能をまとめた拡張とみなされるおそれがある。
- MV3 の決まりでは、外部から取ってきたコードを実行してはいけない。Mediabunny などのライブラリは `vendor/` に同梱するので、この決まりには当たらない。

**pagemark への当てはめ:** README のとおり、pagemark は Brave に「パッケージ化されていない拡張」として読み込む自分専用の拡張で、ストアには公開していない。したがってストアの規約は直接には効かない。それでも、YouTube と DRM はストアの規約・YouTube の利用規約・著作権のどれから見ても扱うべきでないので、コードで断る。将来ストアに出すなら、単一目的の決まりと「主な機能が動画のダウンロードなら非公開を勧める」という一文があるため、動画の保存は別の拡張に分けるほうが安全だ。

出典: <https://developer.chrome.com/docs/webstore/program-policies/policies> ／ <https://developer.chrome.com/docs/webstore/troubleshooting> ／ <https://developer.chrome.com/docs/webstore/program-policies/impersonation-and-intellectual-property> ／ <https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines> ／ <https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements>

### 4.2 YouTube の利用規約

「Permissions and Restrictions」に、サービスまたはコンテンツの一部を「access, reproduce, download, distribute, …」することを、サービスが明示的に認めた場合か書面での許可がある場合を除いて禁じる、とある。コピーを防ぐ機能を回避することも禁じられている。

出典: <https://www.youtube.com/t/terms?hl=en&override_hl=1>（日本語版 <https://www.youtube.com/static?template=terms>）

### 4.3 コードでの断り方

| 対象 | 判定 | 表示 |
| --- | --- | --- |
| YouTube | ページの URL か要求の URL のホストが `youtube.com`・`*.youtube.com`・`youtu.be`・`youtube-nocookie.com`・`*.googlevideo.com` のどれか（埋め込みの iframe も含む） | 「YouTube の動画は保存できません」 |
| DRM（HLS） | `EXT-X-KEY` か `EXT-X-SESSION-KEY` が `METHOD=SAMPLE-AES` か `SAMPLE-AES-CTR`、または `KEYFORMAT` が `identity` 以外（Widevine・FairPlay・PlayReady など） | 「著作権保護（DRM）付きの動画は保存できません」 |
| DRM（fMP4・mp4） | 初期化セグメントに `pssh`・`encv`・`enca`・`tenc` のボックスがある | 同上 |
| DASH（.mpd） | 扱わない（初版の対象外） | 一覧に出さない |

- 判定するのは見つけたときと保存を始める前の 2 回。保存を始めた後に変わった場合に備えて、途中でも確かめる。
- 断る処理は単体テストで固定する。ホストの一覧と、プレイリストの例をテストに入れる。
- AES-128（`KEYFORMAT="identity"`）は、仕様のうえでは DRM ではない。ただ、鍵のアクセスで利用者を制限するために使われることがある。このためストアの規約の「paywall の回避」に近づく。対応するかは決めてもらう（[§6](#6-決めてほしいこと)）。

---

## 5. 設計案と作業量

### 5.1 構成

```
[タブ] --(webRequest で観察)--> [Service Worker]
                                   ├ タブごとの見つけた動画: storage.session
                                   ├ 保存の記録・キュー: IndexedDB の videos
                                   └ offscreen document を作る / 閉じる
[サイドパネル / 一覧] <--runtime のメッセージ--> [offscreen document (BLOBS, WORKERS)]
                                                └ Worker: プレイリストの解析 → セグメントの取得（並列 3〜4、再試行あり）
                                                   → (AES-128 の復号) → Mediabunny で mp4 に → OPFS に書く
                                                   → File → blob: URL → SW が downloads.download
```

- 新しいファイル（案）: `lib/media-detect.js`（判定と断る処理）、`lib/hls-playlist.js`、`lib/video-jobs.js`（キューと記録）、`offscreen/recorder.html`・`recorder.js`・`recorder-worker.js`、`vendor/mediabunny.js` と `.LICENSE`。
- mp4 の直リンクは mux しなくてよいので、`downloads.download({ url })` だけで保存する。HTTP(S) の URL なら、そのホストの Cookie も付く。Stream Recorder の「キャプチャモード」（再生中の画面を MediaRecorder で録画するもの）は再エンコードになり、時間も等倍でかかるので、初版の対象から外す。

### 5.2 作業量の目安（1 人）

| 段階 | 内容 | 日数 |
| --- | --- | --- |
| 0. 実機確認とプロトタイプ | Brave の offscreen、blob: の downloads、Mediabunny の HLS 入力（AES-128 や Referer に対応するか）、OPFS への書き込みの速さ | 1〜2 |
| 1. 検出 | webRequest、タブごとの記録、YouTube と DRM の判定、そのテスト | 1.5〜2 |
| 2. VOD の保存 | プレイリストの解析、画質の選択、取得（並列・再試行・期限切れの取り直し）、mux、OPFS、ダウンロード、中断と再開 | 3〜5 |
| 3. ライブの録画 | プレイリストの取り直し、重複の除去、停止、ENDLIST での終了 | 2〜3 |
| 4. mp4 の直リンク | downloads だけ | 0.5 |
| 5. DB と UI | `videos` ストア（DB の版を上げる）、サイドパネル、カードの印、絞り込み、進み具合、中止、エラー、書き出しとバックアップの記録、README | 3〜4 |
| 6. テスト | 単体（解析・判定・キュー）、E2E（`tools/` で ffmpeg を使って HLS の例を作り、ローカルのサーバーで配信して保存まで確かめる） | 2〜3 |
| **合計** | | **13〜19.5 日** |

ライブを後回しにすると 11〜16.5 日になる。

### 5.3 リスク

- Mediabunny の HLS 入力が AES-128 や Referer に対応していない場合は、取得と復号を自分で書き、Mediabunny には MPEG-TS や fMP4 のバイト列だけを渡す形にする。段階 2 が 1〜2 日増える。
- Brave で offscreen が使えない場合は、拡張のページを裏のタブで開く方式にする。UI が少し増える。
- サイトごとの差（署名付き URL、Referer の確認、音声と映像が別のプレイリスト）には限りがない。初版では「よくある HLS」に絞り、取れないサイトは理由を出して断る。

---

## 6. 決めてほしいこと

1. **保存先:** ダウンロードフォルダの `pagemark-video\`（推奨）か、拡張の中か。
2. **AES-128（DRM ではない鍵での暗号化）に対応するか。** 対応すると保存できるサイトが増える。一方で、鍵で見られる人を制限しているサイトでは paywall の回避に近くなる。推奨は「プレイヤーが普通に鍵を取れている場合（ログインした本人として見ている場合）に限って対応する」だが、慎重にいくなら初版では断る。
3. **ライブの録画を初版に入れるか。** 入れなければ 3 日ほど減る。
4. **ストアには公開しない前提でよいか。** 公開するなら、動画の保存は pagemark とは別の拡張に分けることを勧める（単一目的の決まりと、ダウンロード機能への審査が厳しいため）。
5. **ブックマークを消したとき、保存した動画のファイルも消すか。** 推奨は、記録だけを外してファイルは残すこと。バックアップと同じく「拡張が保存したファイルだけを消す」形にもできる。
6. **画質:** いつも一番高い画質で保存するか、毎回選ばせるか（推奨は、一番高い画質を初期値にして選び直せる形）。
7. **動画を見つけたことの知らせ方:** ツールバーに印を出すか、サイドパネルを開いたときだけ見せるか。今のバッジは訪問回数に使っている。

## 7. 実機で確かめていないこと

- offscreen document で作った `blob:` URL を `downloads.download` で保存できるか（Chrome と Brave の両方）。
- Brave が `chrome.offscreen` に対応しているか。
- Mediabunny の HLS 入力が、セグメントの要求に Cookie や Referer を付けられるか、AES-128 に対応するか。
- 数 GB の `File`（OPFS）を Blob URL にしてダウンロードするとき、メモリをどれだけ使うか。
