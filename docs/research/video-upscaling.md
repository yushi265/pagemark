# 保存した動画を高画質にできるかの調査

調査日: 2026-11-28。この調査ではコードを書いていない。出典の URL は各項目に付けた。

数字には次の印を付けた。

- **[実測]** 手元の Mac で測った。条件は [付録 A](#付録-a-手元で試した条件と結果) に書いた。
- **[公開値]** 出典の作者が測った。
- **[換算]** 公開値か実測値から計算した。計算式も書いた。
- **[推定]** 資料と測定から考えたが、確かめていない。
- **[未確認]** 一次資料で確かめられなかった。

「1 分の動画」は 30fps の 1,800 フレームとして計算した。

## 結論

- **拡張の中で AI 超解像を動かすことはできるが、勧めない。** offscreen document の中で WebCodecs のデコード、WebGPU での推論、エンコード、Mediabunny での mux をつなげば動く。ただし使えるのは数 MB の小さいアニメ向けモデルだけで、720p を 1440p にするのに 1 分の動画で数十分かかる見込み [換算]。動画の保存と同じ offscreen document を長く占める。ONNX Runtime Web を使うなら manifest の CSP に `'wasm-unsafe-eval'` を足す必要がある [実測]。
- **パソコンで処理するなら、Mac も Windows も Real-ESRGAN ncnn-vulkan と ffmpeg の組み合わせが一番手軽。** 手元の Apple M6 で、720p のアニメを 1440p にするのに 1 分の動画で約 10 分かかった [実測から換算]。Windows ではこれを 1 コマンドにまとめた Video2X が使える。Video2X は Mac 版がない。
- **AI 超解像で目に見えて良くなるのはアニメ。** アニメ向けモデル（realesr-animevideov3、Real-CUGAN、Anime4K）は速く小さい。実写向けの realesrgan-x4plus は手元で 1 フレームに約 12 秒かかり、1 分の動画で約 6 時間になる [実測から換算]。実写をきれいにしたいなら、有料の Topaz Video（年 $299 から）が現実的な選択肢になる。
- **再生するときに高画質にする方法もある。** Anime4K を mpv や IINA で使うと、ファイルを作り直さずに再生中に高画質になる。Windows の RTX GPU なら NVIDIA RTX Video Super Resolution がブラウザと VLC で動く。待ち時間がないので、自分で見るだけならこちらのほうが合う。
- **案:** pagemark では、まず何もしないか、外部ツールの案内を 1 ページ置くだけにする（[§4](#4-pagemark-でどこまでやるか)）。Native Messaging でツールに渡す仕組みは、OS ごとのインストーラーが要るわりに得るものが小さい。
- **決めてほしいこと:** [§5](#5-決めてほしいこと) にまとめた。

---

## 1. 拡張の中で AI 超解像を動かせるか

### 1.1 ブラウザで動くモデルと実装

| モデル・実装 | 大きさ | 向いている動画 | 動かし方 | ライセンス |
| --- | --- | --- | --- | --- |
| Real-ESRGAN `realesr-animevideov3` | .pth が 2.5 MB、約 0.63M パラメータ [換算]。x2 版もある | アニメ | ONNX に書き出して ONNX Runtime Web（WebGPU）。tfjs 版もある | コードは BSD-3-Clause。重みのライセンスは別に書かれていない [未確認] |
| Real-ESRGAN `realesr-general-x4v3` | 4.9 MB、約 1.2M パラメータ。ONNX の fp16 版は 2.4 MB | 実写を含む一般の画像 | ONNX Runtime Web、WebSR（手書き WGSL） | 同上 |
| Real-ESRGAN `realesrgan-x4plus` | 67 MB、約 16.7M パラメータ | 実写を含む一般の画像 | ONNX Runtime Web | 同上 |
| Real-CUGAN 2x | ncnn 版で 2.6 MB | アニメ | ONNX に書き出せば ONNX Runtime Web | MIT |
| Anime4K-WebGPU | シェーダーのみ | アニメ | 手書き WGSL。wasm を使わない | MIT |
| WebSR | 1.4k〜17 MB のモデルを選べる | 両方 | 手書き WGSL と WebGL2。`VideoFrame` を直接受け取り、worker でも動く。README は「まだ本番に使わないで」と書いている | コードは MIT。重みは WEIGHTS.md による [未確認] |
| waifu2x（unlimited:waifu2x） | ONNX。大きさは書かれていない | アニメと写真 | ONNX Runtime Web の WASM | MIT |
| Swin2SR（Transformers.js） | fp16 で 32 MB | 一般の画像 | Transformers.js | Apache-2.0 |
| web-realesrgan | tfjs、fp16 で 1.3 MB | アニメ | tfjs の WebGPU と WebGL | GPL-2.0。pagemark に組み込むと配布条件が変わるので避ける |

MediaPipe と TensorFlow.js の公式モデルに超解像はない。

出典: <https://github.com/xinntao/Real-ESRGAN/releases> ／ <https://github.com/xinntao/Real-ESRGAN/blob/master/docs/model_zoo.md> ／ <https://github.com/xinntao/Real-ESRGAN/blob/master/LICENSE> ／ <https://huggingface.co/vlad-grig/realesr-general-x4v3-onnx> ／ <https://github.com/bilibili/ailab/tree/main/Real-CUGAN> ／ <https://github.com/Anime4KWebBoost/Anime4K-WebGPU> ／ <https://github.com/sb2702/websr> ／ <https://github.com/nagadomi/nunif/tree/master/waifu2x/unlimited_waifu2x> ／ <https://huggingface.co/Xenova/swin2SR-classical-sr-x2-64> ／ <https://github.com/xororz/web-realesrgan> ／ <https://github.com/tensorflow/tfjs-models>

### 1.2 ブラウザでの速さ

ブラウザでの速さは、手元では測っていない。下の表は他の人の測定と、そこからの換算。

| モデルと環境 | 公開値 | 1 分の動画（1,800 フレーム）への換算 |
| --- | --- | --- |
| `general-x4v3`、fp16、WebGPU、Apple M4 | 512×512 で 1 枚 0.7〜0.8 秒 [公開値] | 720p は 512×512 の 3.5 倍の画素なので 2.5〜2.8 秒。1,800 倍で **74〜84 分** [換算] |
| `animevideov3`、同じ環境 | 測定なし | `general-x4v3` の約 0.51 倍の演算量なので **38〜43 分** [換算] |
| `general-x4v3`、fp16、WebGPU、GPU の機種不明 | 720p の 24 フレームで 6.6 秒（全体時間） [公開値] | 6.6 ÷ 24 × 1,800 = 495 秒で **約 8 分** [換算] |
| `realesrgan-x4plus`、fp16、WebGPU、M1 Pro | 1 メガピクセルあたり約 30 秒 [公開値] | 720p は 0.92 メガピクセル。1,800 倍で **約 14 時間** [換算]。動画には使えない |
| Anime4K-WebGPU、RTX 3070 Ti と 4090 | 720p で 1 フレーム 3 ミリ秒以内（GPU 時間のみ） [公開値] | 推論は **5.4 秒以下**。全体はデコードとエンコードの時間で決まる [換算] |

- 1 行目と 3 行目は同じモデルなのに 10 倍違う。3 行目は GPU の機種が書かれていないので、原因は特定できない。平均せずに両方を載せた。
- 比べるために、ネイティブの PyTorch（V100）では 720p で `animevideov3` が 22.6fps、Real-CUGAN が 7.2fps と公開されている。1 分の動画でそれぞれ約 1.3 分と約 4.2 分になる [換算]。手元の Mac でネイティブの ncnn-vulkan 版を動かした結果は [§2.2](#22-手元の-mac-で測った速さ) にある。

**メモリ:** WebGPU の既定の上限では、1 つのストレージバッファにバインドできるのは 128 MiB まで。720p の中間データは fp32 で約 236 MB、fp16 で約 118 MB になるので、画面をタイルに分けて処理する前提になる。fp16 で計算するには GPU が `shader-f16` に対応している必要がある。手元の Apple M6 は対応していた [実測]。

出典: <https://huggingface.co/vlad-grig/realesr-general-x4v3-onnx> ／ <https://dev.to/sharksevenro/fp16-quantization-made-our-in-browser-real-esrgan-48x-faster-and-nearly-destroyed-our-inpainting-52m1> ／ <https://huggingface.co/othytenk/realesrgan-x4plus> ／ <https://github.com/Anime4KWebBoost/Anime4K-WebGPU> ／ <https://github.com/xinntao/Real-ESRGAN/blob/master/docs/anime_comparisons.md> ／ <https://www.w3.org/TR/webgpu/#limits>

### 1.3 拡張の中での処理の流れ

pagemark はすでに `extension/lib/video-service.js` で offscreen document を `reasons: ['BLOBS']` で開き、Mediabunny で mp4 を作っている。高画質化を足すなら、同じ offscreen document で次の順に処理する。

1. Mediabunny で mp4 を読み、WebCodecs の `VideoDecoder` で `VideoFrame` にする。
2. `VideoFrame` を `importExternalTexture`（Chrome 116 から）で WebGPU に渡す。
3. 超解像のモデルで推論する。ONNX Runtime Web なら `Tensor.fromGpuBuffer` と `preferredOutputLocation: 'gpu-buffer'` で、GPU と CPU の間のコピーを避けられる。
4. `VideoEncoder` で H.264 か HEVC にエンコードする。HEVC は M130 から使えるが、OS とハードウェアが対応している場合に限る。どれがハードウェアで動くかは `VideoEncoder.isConfigSupported` で実行時に確かめる。
5. Mediabunny の Conversion で mux する。音声は再エンコードせずにコピーできる。

同じ構成（WebSR と WebCodecs）で、1 か月に 3 万時間分の動画を処理している公開事例がある。

出典: <https://developer.chrome.com/blog/new-in-webgpu-116> ／ <https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html> ／ <https://groups.google.com/a/chromium.org/g/blink-dev/c/YJ1QijNiHeM> ／ <https://mediabunny.dev/guide/converting-media-files> ／ <https://web.dev/case-studies/ai-video-upscaler-case-study>

### 1.4 MV3 の制約

**offscreen document**

- 時間で閉じられるのは `AUDIO_PLAYBACK` で開いた文書だけ。`BLOBS` や `WORKERS` で開いた文書は、何十分の処理でも閉じられない。
- 同時に開ける offscreen document は 1 つだけ。高画質化の処理中は、動画の保存と同じ文書を使うことになる。
- offscreen document から使える拡張の API は `chrome.runtime` だけ。worker を立てるなら reason に `WORKERS` を足す。

出典: <https://developer.chrome.com/docs/extensions/reference/api/offscreen>

**Service Worker**

- 30 秒何もしないか、1 つの処理が 5 分を超えると止まる。offscreen document から届くメッセージでタイマーは戻る（Chrome 109 から）。
- WebGPU は Service Worker でも Chrome 124 から使える。ただし WebCodecs は Service Worker で使えないので、処理は offscreen document に置くことになる。

出典: <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle> ／ <https://developer.chrome.com/blog/new-in-webgpu-124>

**CSP（wasm を使うなら manifest の変更が要る）**

Chrome のドキュメントは 2 か所で違うことを書いている。

- 「Default Policy」の節は、manifest に CSP を書かないときの既定を `script-src 'self'; object-src 'self';` とし、「WebAssembly will be disabled」と書いている。
- 「Minimum」の節は、緩められない最低限の値を `script-src 'self' 'wasm-unsafe-eval'; object-src 'self';` と書いている。

手元の Chromium 159 で、CSP を書かない拡張と、`'wasm-unsafe-eval'` を足した拡張を読み込んで確かめた [実測]。

| manifest の `content_security_policy` | `WebAssembly.instantiate` | WebGPU のアダプター | WebCodecs | WebNN（`navigator.ml`） |
| --- | --- | --- | --- | --- |
| 書かない（今の pagemark と同じ） | CSP 違反で失敗 | 取れた（`shader-f16` あり） | あり | なし |
| `"extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"` | 成功 | 取れた | あり | なし |

- 試したのは拡張のタブのページで、offscreen document では試していない。offscreen document で WebGPU が使えることは、作例でしか確かめられていない [未確認]。
- ONNX Runtime Web は WebGPU で動かすときも `ort-wasm-simd-threaded.jsep.wasm` を読み込むので、`'wasm-unsafe-eval'` が要る。
- 手書き WGSL の実装（Anime4K-WebGPU、WebSR）は wasm を使わないので、CSP を変えなくてよい。

出典: <https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy> ／ <https://onnxruntime.ai/docs/tutorials/web/deploy.html> ／ <https://medium.com/@GenerationAI/transformers-js-onnx-runtime-webgpu-in-chrome-extension-13b563933ca9>

**モデルの置き場所**

- Chrome Web Store のパッケージ上限は 2 GB なので、数 MB の重みは拡張に同梱できる。
- 重みを後からダウンロードする場合、MV3 の規約は「ロジックを含まないデータ」なら外部から読み込んでよいとしている。ML の重みや ONNX のグラフがこれに当たるかは書かれていない [未確認]。同梱すればこの問題は起きない。

出典: <https://developer.chrome.com/docs/webstore/publish> ／ <https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements>

**WebNN と Brave**

- WebNN は Origin Trial が M146 から延期され、M147〜149 に予定されていた。2026-11 時点の状態は確かめられなかった [未確認]。手元の Chromium 159 では `navigator.ml` がなかった [実測]。当てにしない。
- Brave は 1.93（2026-08）から、WebGPU のアダプター情報（vendor、architecture、device）を空にしている。WebGPU そのものは無効にしていない。拡張のページにこの保護がかかるかは書かれていない [未確認]。

出典: <https://chromestatus.com/feature/5176273954144256> ／ <https://groups.google.com/a/chromium.org/g/blink-dev/c/5CWKSChYo98> ／ <https://brave.com/privacy-updates/38-webgl-webgpu-fingerprinting-protections>

### 1.5 拡張の中でやる場合の判断

- 使えるのは `animevideov3` の x2 版、Real-CUGAN の 2x、Anime4K のような、アニメ向けの小さいモデルに限られる。実写向けの `x4plus` と Swin2SR は遅すぎる。
- 手元のネイティブ版でも 1 分の動画に約 10 分かかった（[§2.2](#22-手元の-mac-で測った速さ)）。ブラウザでは同じかそれより遅い見込み [換算]。その間、動画の保存は offscreen document を共有して待つか、同時に進めるための作りが要る。
- 作るとしたら、デコード、推論、エンコード、mux、途中で止まったときの再開を全部書くことになる。保存の機能と同じくらいの量になる [推定]。

---

## 2. 保存した後にパソコンで処理する方法

### 2.1 ツールの一覧

| ツール | Windows | Mac | 入れ方 | 動画を直接扱えるか | ライセンス | 費用 |
| --- | --- | --- | --- | --- | --- | --- |
| **Video2X 6.4.0** | ○ | ×（Linux 版はある） | インストーラーか zip | ○ 1 コマンドで mp4 から mp4 | AGPL-3.0。同梱物は MIT と BSD-3 | 無料 |
| **Real-ESRGAN ncnn-vulkan**（20220424） | ○ | ○（Intel と Apple Silicon 両方。MoltenVK 同梱） | zip を展開するだけ。モデル同梱 | × 画像だけ。ffmpeg で分解と再結合が要る | BSD-3（本体）と MIT（ncnn 版）。重みは [未確認] | 無料 |
| **Real-CUGAN ncnn-vulkan**（20220728） | ○ | ○ | 同上 | × 画像だけ | MIT（重みも同じフォルダにあるので MIT と推定） | 無料 |
| **waifu2x ncnn-vulkan**（20250915） | ○ | ○ | 同上 | × 画像だけ | MIT | 無料 |
| **Anime4K 4.0.1**（mpv、IINA） | ○ | ○ | mpv を入れて、シェーダーと設定を `~/.config/mpv/` に置く | 再生中に高画質にする。ファイルは作らない | MIT | 無料 |
| **ffmpeg 9.1** | ○ | ○ | Homebrew、gyan.dev のビルド | ○ | LGPL か GPL（ビルドによる） | 無料 |
| **Topaz Video**（旧 Video AI。1.7.2） | ○ | ○（macOS 15 以降） | インストーラー | ○ | プロプライエタリ | 月 $59 か年 $299。Pro は年 $699 |
| **NVIDIA RTX Video Super Resolution** | ○（RTX GPU） | × | ドライバーの設定 | 再生中に高画質にする | NVIDIA のドライバー | 無料（GPU が要る） |

補足:

- **Video2X** は Real-ESRGAN、Real-CUGAN、RIFE、Anime4K（libplacebo 経由）をまとめた GUI と CLI。例: `video2x -i in.mp4 -o out.mp4 -p realesrgan -s 4 --realesrgan-model realesr-animevideov3`。Docker イメージは Mac でも動くが、Docker Desktop の GPU のパススルーは Windows の WSL2 だけなので、Mac では GPU を使えない [推定]。
- **ncnn-vulkan の 3 つ** は画像を変換するだけなので、ffmpeg でフレームに分け、変換し、音声と一緒にまとめ直す。手順は Real-ESRGAN の公式ドキュメントにある。実写向けの `realesr-general-x4v3` は ncnn 版の zip に入っていない。実写向けで同梱されているのは `realesrgan-x4plus`。
- **ffmpeg** の `scale`（lanczos）、`zscale`、`libplacebo` は画素を補間するだけで、細部は増えない。`sr` と `dnn_processing` は TensorFlow、OpenVINO、Torch、ONNX Runtime のどれかを入れてビルドし、モデルを自分で用意する必要がある。Homebrew の ffmpeg 9.1 にはどちらも入っていなかった [実測]。`sr_amf` は Windows と AMD の GPU だけ。
- **Topaz Video** のモデルは Proteus、Iris、Nyx、Rhea、Gaia（アニメ向けは Gaia CG と Gaia 2）と、拡散モデルの Starlight。Starlight Mini は NVIDIA の 10〜16 GB の GPU か、Mac なら 36 GB 以上のメモリが要り、「数時間かかることがある」と書かれている。1.2.0 のリリースノートで CLI を段階的に廃止すると書いているので、外から呼び出す先には向かない。
- **Mac の VideoToolbox** には macOS 26 から超解像の API（`VTSuperResolutionScalerConfiguration`）がある。コマンドはなく、ffmpeg も対応していないので、使うには Swift で小さいアプリを書くことになる [推定]。
- **RTX Video Super Resolution** は Chrome、Edge、Firefox 126 以降、VLC で動く。Chrome でローカルの mp4 を開いたときに効くかは確かめられなかった [未確認]。VLC では効くと NVIDIA が書いている。Edge の Video Super Resolution は 720p 未満の動画だけが対象。

出典: <https://github.com/k4yt3x/video2x> ／ <https://docs.video2x.org/running/command-line.html> ／ <https://docs.docker.com/desktop/features/gpu/> ／ <https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0> ／ <https://github.com/xinntao/Real-ESRGAN/blob/master/docs/anime_video_model.md> ／ <https://github.com/xinntao/Real-ESRGAN-ncnn-vulkan/blob/master/LICENSE> ／ <https://github.com/nihui/realcugan-ncnn-vulkan> ／ <https://github.com/bilibili/ailab/blob/main/Real-CUGAN/LICENSE> ／ <https://github.com/nihui/waifu2x-ncnn-vulkan> ／ <https://github.com/bloc97/Anime4K> ／ <https://github.com/bloc97/Anime4K/blob/master/md/GLSL_Instructions_Mac_MPV.md> ／ <https://ffmpeg.org/ffmpeg-filters.html> ／ <https://www.gyan.dev/ffmpeg/builds/> ／ <https://www.topazlabs.com/pricing> ／ <https://docs.topazlabs.com/topaz-video/project-starlight-series/starlight-mini> ／ <https://community.topazlabs.com/t/topaz-video-1-2-0/100383> ／ <https://developer.apple.com/documentation/videotoolbox/vtsuperresolutionscalerconfiguration> ／ <https://blogs.nvidia.com/blog/ai-decoded-rtxvideo-firefox/> ／ <https://blogs.windows.com/msedgedev/2023/03/08/video-super-resolution-in-microsoft-edge/>

### 2.2 手元の Mac で測った速さ

Apple M6（メモリ 32 GB）で、ncnn-vulkan の公式バイナリを動かした。入力は Real-ESRGAN に同梱のアニメのサンプルを 1280×720 に拡大したもの。条件の詳細は [付録 A](#付録-a-手元で試した条件と結果)。

| 処理 | 速さ [実測] | 1 分の動画にかかる時間 [換算] |
| --- | --- | --- |
| `realesr-animevideov3`、2 倍（720p から 1440p） | 3.1〜3.2fps | 約 10 分 |
| 同上、分解・変換・再エンコードまで全部（10 秒の動画） | 103 秒 | 約 10 分 |
| Real-CUGAN se、2 倍、ノイズ除去なし | 2.1fps | 約 14 分 |
| `realesrgan-x4plus`、4 倍（720p から 2880p） | 1 フレーム約 12 秒 | 約 6 時間 |
| ffmpeg の lanczos で 1440p に拡大（AI なし） | 10 秒の動画で 1.6 秒 | 約 10 秒 |

- 全部の処理の 103 秒のうち、超解像が 94.6 秒、フレームへの分解が 0.3 秒、ハードウェアエンコード（`h264_videotoolbox`）が 8.2 秒だった。時間はほぼ超解像で決まる。
- 超解像が GPU の計算で決まっていることを、TTA（8 通りに向きを変えて平均する設定）で確かめた。1 フレームの処理が 0.63 秒から 2.96 秒になり、計算量に応じて遅くなった。
- 途中のフレームを JPEG で置くと、10 秒の動画で 707 MB 使った。1 分の動画では約 4 GB のディスクが要る [換算]。
- プロセスの最大メモリは約 290 MB だった。Apple Silicon では GPU のメモリをこの数字に含まないことがあるので、GPU 側の使用量は測れていない。
- `x4plus` は 60 フレームのうち 31 フレームを処理したところで、残りの入力画像の読み込みに失敗した（`decode image failed`）。原因は調べていない。速さは処理できた 31 フレームの 380 秒から出した。
- どの測定も 1 回ずつで、ばらつきは測っていない。`animevideov3` の 2 回（60 フレームの PNG と 300 フレームの JPEG）は 3.14fps と 3.17fps だった。

**Windows での速さ:** 手元に Windows がないので測っていない。V100 での公開値（[§1.2](#12-ブラウザでの速さ)）から見ると、NVIDIA の GPU ではこの Mac より数倍速いと考えられる [推定]。

---

## 3. 比べた結果

| 方法 | 手間 | 1 分の 720p 動画にかかる時間 | アニメの画質 | 実写の画質 | ライセンス | 費用 |
| --- | --- | --- | --- | --- | --- | --- |
| 何もしない | なし | 0 | 元のまま | 元のまま | なし | 無料 |
| ffmpeg の lanczos で拡大 | 小 | 約 10 秒 [実測] | 大きくなるだけで細部は増えない | 同じ | LGPL か GPL | 無料 |
| Anime4K で再生中に高画質化 | 小（mpv の設定） | 0（再生と同時） | 線がはっきりする | 向かない | MIT | 無料 |
| RTX Video Super Resolution | 小（設定 1 つ） | 0（再生と同時） | 少し良くなる | 少し良くなる | NVIDIA | RTX GPU が要る |
| Real-ESRGAN ncnn-vulkan と ffmpeg | 中（3 つのコマンド） | Mac M6 で約 10 分 [実測] | よく効く | `x4plus` は約 6 時間で現実的でない | BSD-3 と MIT | 無料 |
| Video2X（Windows） | 小（GUI） | 中身は Real-ESRGAN などと同じ | よく効く | 同上 | AGPL-3.0 | 無料 |
| Topaz Video | 小（GUI） | 公開値なし [未確認] | 効く（Gaia） | 効く（Proteus、Iris、Starlight） | プロプライエタリ | 年 $299 から |
| 拡張の中（WebGPU） | 大（実装が要る） | 数十分 [換算] | 小さいモデルなら効く | 現実的でない | モデルによる | 無料 |

画質について:

- アニメ向けとして公開されているのは `realesr-animevideov3`、Real-CUGAN、Anime4K、Topaz の Gaia。アニメは線と平らな色でできているので、小さいモデルでも効果が出やすい。
- 実写では一般向けモデルが細部を作りすぎて不自然になる、という話はよく聞くが、一次資料は見つからなかった [未確認]。Real-ESRGAN は `realesr-general-x4v3` に、ノイズ除去の強さを調整して「滑らかになりすぎる」のを避ける設定を付けている。
- 手元では画質を数値では比べていない。比べるなら、同じ 10 秒の動画を lanczos と AI で 1440p にして並べて見るのが一番早い。

---

## 4. pagemark でどこまでやるか

| 案 | すること | 作業量の目安 | 良い点 | 悪い点 |
| --- | --- | --- | --- | --- |
| **A. 何もしない** | なし | 0 | 保存の機能に集中できる | 高画質にしたいときは自分で調べる |
| **B. 外部ツールの案内だけ**（推奨） | ヘルプか README に、OS とアニメ・実写ごとのツールとコマンドを書く。保存した動画のカードからそのページへのリンクを出してもよい | 0.5〜1 日 | 権限も CSP も変えない。ツールが新しくなっても文書を直すだけ | 自分でツールを入れてコマンドを打つ必要がある |
| **C. Native Messaging で外部ツールに渡す** | 保存した動画のカードに「高画質にする」ボタンを置き、手元の小さいプログラムに渡して ffmpeg と Real-ESRGAN を動かす。進み具合を返す | 5〜10 日 [推定] | ボタン 1 つで処理できる | OS ごとにホストのプログラムとインストーラーが要る（Mac は `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`、Windows はレジストリ）。Brave は置き場所が違う [未確認]。`nativeMessaging` 権限が増える |
| **D. 拡張の中で処理する** | offscreen document で WebCodecs と WebGPU を使って作り直す | 10 日以上 [推定] | 何も入れなくてよい | アニメ向けの小さいモデルだけ。1 分に数十分かかる。保存と offscreen document を取り合う。ONNX Runtime Web なら CSP に `'wasm-unsafe-eval'` を足す |
| **E. 拡張のページで再生するときに高画質にする** | pagemark のページで動画を再生し、Anime4K-WebGPU をかける | 3〜5 日 [推定] | 待ち時間がない。wasm も要らない | 保存先のダウンロードフォルダのファイルを拡張のページから開くには、ユーザーが選ぶ必要がある。アニメだけ |

**推奨は B。** 理由は次のとおり。

- 時間がかかる処理はパソコンのツールのほうが速く、選べるモデルも多い。拡張の中で同じことをしても、遅くなるうえにアニメにしか使えない。
- C は、自分用の拡張にしては OS ごとのインストーラーという維持の手間が大きい。B で使ってみて、毎回コマンドを打つのが面倒になったら C を考えればよい。
- 自分で見るだけなら、Anime4K（mpv、IINA）か RTX Video Super Resolution で再生中に高画質にするほうが、待ち時間もディスクも使わない。B の案内にはこれを最初に書く。

Native Messaging の要点（C を選ぶ場合）:

- manifest に `"nativeMessaging"` 権限を足し、ホストのプログラムはユーザーが別に入れる。
- ホストの manifest には `name`、`path`、`type: "stdio"`、`allowed_origins`（`chrome-extension://<ID>/` を正確に書く。ワイルドカードは使えない）を書く。
- やり取りは標準入出力の JSON で、先頭に 32 ビットの長さが付く。ホストから拡張へは 1 回 1 MB まで。長い処理には `runtime.connectNative` を使い、進み具合を送り続ける。

出典: <https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging>

---

## 5. 決めてほしいこと

1. **どの案にするか。** 推奨は B（案内だけ）。A（何もしない）でもよい。
2. **B にするなら、案内をどこに置くか。** README に書くか、拡張の中にヘルプのページを作って保存した動画のカードからリンクするか。
3. **高画質にしたい動画は主にアニメか実写か。** 実写が多いなら、無料の方法では効果が薄いので、Topaz Video（年 $299 から）を案内に入れるかどうかも決めたい。
4. **いつか C や D を作る可能性を残すか。** 残すなら、保存の機能の offscreen document を、ほかの重い処理と共有できる作りにしておく。

---

## 付録 A. 手元で試した条件と結果

**環境:** Apple M6、メモリ 32 GB、macOS（Darwin 27.2）、ffmpeg 9.1（Homebrew）、Chromium 159.0.8154.6（Playwright 同梱）。

**使ったもの:**

- `realesrgan-ncnn-vulkan-20220424-macos.zip`（Real-ESRGAN v0.2.5.0 のリリース）
- `realcugan-ncnn-vulkan-20220728-macos.zip`

**入力:** zip に同梱の `onepiece_demo.mp4`（640×480、約 24fps、7.5 秒）。

**超解像の速さ:**

1. lanczos で 1280×720 に拡大し、先頭の 60 フレームを PNG にした。
2. 次のコマンドで 60 フレームを変換し、全体の時間を測った。出力は PNG。
   - `realesrgan-ncnn-vulkan -n realesr-animevideov3 -s 2`: 60 フレーム 19.1 秒（3.14fps）。出力は 2560×1440。
   - `realcugan-ncnn-vulkan -m models-se -s 2 -n -1`: 60 フレーム 28.3 秒（2.12fps）。
   - `realesrgan-ncnn-vulkan -n realesrgan-x4plus -s 4`: 31 フレーム 380 秒（12.3 秒／フレーム）。32 フレーム目から入力の読み込みに失敗した。
3. `realesr-animevideov3` で TTA（`-x`）あり・なしを 1 フレームで比べた。なしが 0.63 秒、ありが 2.96 秒だった。どちらも起動時間を含む。

**分解から再エンコードまで:**

1. 動画を 3 回つなぎ、1280×720、30fps、10 秒（300 フレーム）の mp4 にした。音声は AAC。
2. `ffmpeg -i src720.mp4 -qscale:v 1 -fps_mode passthrough f/%05d.jpg`: 0.3 秒。
3. `realesrgan-ncnn-vulkan -i f -o u -n realesr-animevideov3 -s 2 -f jpg`: 94.6 秒（3.17fps）。最大メモリ 290 MB（`/usr/bin/time -l` の peak memory footprint）。
4. `ffmpeg -framerate 30 -i u/%05d.jpg -i src720.mp4 -map 0:v -map 1:a? -c:v h264_videotoolbox -b:v 12M -c:a copy out1440.mp4`: 8.2 秒。出力は 2560×1440 の H.264 と AAC。
5. 途中のファイルは入力のフレームが 45 MB、出力のフレームが 662 MB だった。

**比べるための lanczos:** `ffmpeg -i src720.mp4 -vf scale=2560:1440:flags=lanczos -c:v h264_videotoolbox -b:v 12M -c:a copy`: 10 秒の動画で 1.6 秒。

**拡張の CSP:** 何もしない拡張のページで、空の wasm モジュールの `WebAssembly.instantiate`、`navigator.gpu.requestAdapter()`、`typeof VideoEncoder`、`'ml' in navigator` を調べた。manifest に CSP を書かない拡張と、`'wasm-unsafe-eval'` を足した拡張の 2 つを Playwright の Chromium（headless）で読み込んだ。結果は [§1.4](#14-mv3-の制約) の表のとおり。`--enable-unsafe-webgpu` を付けなくても WebGPU のアダプターは取れた。
