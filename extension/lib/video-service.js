import { normalizeUrl } from './url.js';
import { mediaKindOf, isYouTubeUrl, REFUSALS, videoFileName, assertReachable } from './media-policy.js';
import { inspectMedia } from './media-inspect.js';
import { registerTab, PageChangedError } from './register.js';

const MEDIA_LIMIT = 20;
const SENT_HEADERS_LIMIT = 500;
const FETCH_TIMEOUT_MS = 20_000;
// 見つけた動画を調べる取得と、保存の取得とで、Referer を付け足す規則を分ける（互いの対象ホストを上書きしない）。
const CHECK_RULE = 1;
const JOB_RULE = 2;
const OFFSCREEN_URL = 'offscreen/video.html';
const DOWNLOAD_DIR = 'pagemark-video';
const mediaKey = (tabId) => `media:${tabId}`;

const HLS_FILTER = { urls: ['*://*/*.m3u8*'], types: ['xmlhttprequest', 'other', 'media'] };
// <video> の読み込みだけなら数は少ないので、URL を問わず受けて Content-Type で判定する。
const MEDIA_FILTER = { urls: ['<all_urls>'], types: ['media'] };

function header(headers, name) {
  return headers?.find((h) => h.name.toLowerCase() === name)?.value ?? null;
}

// 範囲指定の応答（206）では Content-Length が一部の長さなので、Content-Range の全体の長さを使う。
function totalBytes(d) {
  const range = header(d.responseHeaders, 'content-range');
  const total = Number(range?.split('/')[1]);
  if (Number.isFinite(total) && total > 0) return total;
  const length = Number(header(d.responseHeaders, 'content-length'));
  return d.statusCode === 200 && length > 0 ? length : null;
}

function hostOf(url) {
  return new URL(url).hostname;
}

function inOrder() {
  const chains = new Map();
  return (key, fn) => {
    const run = (chains.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.catch(() => {});
    chains.set(key, settled);
    settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return run;
  };
}

// 拡張からの fetch には Referer を付けられない（禁止ヘッダー）ので、ページが送っていた値をセッションの規則で付け足す。
// 対象はタブに属さない要求（拡張の Service Worker と offscreen document の取得）で、この動画の取得先のホストに限る。
// 見つけた動画の確認は、保存中の動画と同じ CDN に取りに行くことがある。確認の規則は取りに行く URL そのものに限り、
// 優先度を上げて、保存の規則（ホスト単位）と同じ要求で値がぶつからないようにする。
async function setRefererRule(id, hosts, headers = {}, { exactUrl = null } = {}) {
  const requestHeaders = [];
  if (headers.referer) requestHeaders.push({ header: 'referer', operation: 'set', value: headers.referer });
  if (headers.origin) requestHeaders.push({ header: 'origin', operation: 'set', value: headers.origin });
  const addRules =
    requestHeaders.length > 0 && hosts.length > 0
      ? [
          {
            id,
            priority: exactUrl ? 2 : 1,
            action: { type: 'modifyHeaders', requestHeaders },
            condition: {
              requestDomains: hosts,
              ...(exactUrl && !/[*^|]/.test(exactUrl) ? { urlFilter: `|${exactUrl}|` } : {}),
              tabIds: [chrome.tabs.TAB_ID_NONE],
              resourceTypes: ['xmlhttprequest', 'media', 'other'],
            },
          },
        ]
      : [];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules });
}

// 利用者が「保存」を押す前の自動の確認（automatic）では、Cookie を見つけた動画と同じオリジンにだけ付け、
// 転送も追わない（転送先が LAN 内かどうかを、要求を送る前に確かめられないため）。
function fetchersFor(ruleId, headers, { pageUrl, sourceUrl, automatic }) {
  const cookieOrigin = new URL(sourceUrl).origin;
  async function get(url) {
    assertReachable(url, pageUrl);
    await setRefererRule(ruleId, [hostOf(url)], headers, { exactUrl: automatic ? url : null });
    const res = await fetch(url, {
      credentials: !automatic || new URL(url).origin === cookieOrigin ? 'include' : 'omit',
      redirect: automatic ? 'error' : 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    // 保存では転送を追うので、LAN 内へ転送された中身は使わない（要求そのものは送られてしまう）。
    assertReachable(res.url, pageUrl);
    if (!res.ok) throw new Error(`取得できませんでした（HTTP ${res.status}）`);
    return res;
  }
  return {
    fetchText: async (url) => {
      const res = await get(url);
      return { text: await res.text(), url: res.url };
    },
    fetchBytes: async (url) => new Uint8Array(await (await get(url)).arrayBuffer()),
  };
}

export function createVideoService({ getDb, onMediaChanged, onRegistered }) {
  const inTab = inOrder();
  const serial = inOrder();
  const inJobs = (fn) => serial('jobs', fn);
  const inCheck = (fn) => serial('check', fn);
  const sentHeaders = new Map();

  function broadcastVideos() {
    chrome.runtime.sendMessage({ type: 'videosChanged' }).catch(() => {});
  }

  async function readMedia(tabId) {
    return (await chrome.storage.session.get(mediaKey(tabId)))[mediaKey(tabId)] ?? null;
  }

  async function writeMedia(tabId, list) {
    await chrome.storage.session.set({ [mediaKey(tabId)]: list });
    onMediaChanged(tabId);
  }

  // ページが変わったら、前のページで見つけた動画を一覧から外す。
  function forgetTab(tabId, pageKey = null) {
    return inTab(tabId, async () => {
      const list = await readMedia(tabId);
      if (!list || list.pageKey === pageKey) return;
      await chrome.storage.session.remove(mediaKey(tabId));
      onMediaChanged(tabId);
    });
  }

  async function mediaFor(tabId, pageKey) {
    const list = await readMedia(tabId);
    return list?.pageKey === pageKey ? list.items : [];
  }

  function rememberHeaders(d) {
    if (d.tabId < 0) return;
    sentHeaders.set(d.requestId, { referer: header(d.requestHeaders, 'referer'), origin: header(d.requestHeaders, 'origin') });
    if (sentHeaders.size > SENT_HEADERS_LIMIT) sentHeaders.delete(sentHeaders.keys().next().value);
  }

  function onResponseStarted(d) {
    if (d.tabId < 0 || d.statusCode >= 400) return;
    const kind = mediaKindOf({ url: d.url, type: d.type, contentType: header(d.responseHeaders, 'content-type') });
    if (!kind) return;
    const headers = sentHeaders.get(d.requestId) ?? {};
    inTab(d.tabId, () => addMedia(d.tabId, { url: d.url, kind, bytes: kind === 'mp4' ? totalBytes(d) : null, headers })).catch(() => {});
  }

  async function addMedia(tabId, found) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const pageKey = normalizeUrl(tab?.url);
    if (!pageKey) return;
    const stored = await readMedia(tabId);
    const list = stored?.pageKey === pageKey ? stored : { pageKey, items: [] };
    // マスタープレイリストに載っている画質ごとのプレイリストは、まとめて 1 本として扱う。
    if (list.items.some((i) => i.url === found.url || i.covers?.includes(found.url))) return;
    if (list.items.length >= MEDIA_LIMIT) return;
    const youtube = isYouTubeUrl(tab.url) || isYouTubeUrl(found.url);
    const item = {
      id: crypto.randomUUID(),
      url: found.url,
      kind: found.kind,
      status: youtube ? 'refused' : 'checking',
      reason: youtube ? 'youtube' : null,
      bytes: found.bytes,
      headers: found.headers,
      covers: [],
    };
    list.items.push(item);
    await writeMedia(tabId, list);
    if (!youtube) inCheck(() => checkMedia(tabId, pageKey, tab.url, item)).catch(() => {});
  }

  async function checkMedia(tabId, pageKey, pageUrl, item) {
    let result;
    try {
      assertReachable(item.url, pageUrl);
      result = await inspectMedia(item, fetchersFor(CHECK_RULE, item.headers, { pageUrl, sourceUrl: item.url, automatic: true }));
    } catch (e) {
      result = { ok: false, reason: 'unknown', message: String(e?.message ?? e), covers: [] };
    } finally {
      await setRefererRule(CHECK_RULE, []);
    }
    await inTab(tabId, async () => {
      const list = await readMedia(tabId);
      const it = list?.pageKey === pageKey ? list.items.find((i) => i.id === item.id) : null;
      if (!it) return;
      if (result.ok) {
        Object.assign(it, {
          status: 'ok',
          duration: result.duration ?? null,
          width: result.width ?? null,
          height: result.height ?? null,
          bytes: result.bytes ?? it.bytes,
          covers: result.covers,
        });
      } else if (result.reason === 'unknown') {
        // 調べられなかっただけで、保存を始めれば取れることもある（調べた時点で署名付き URL が切れていたなど）。
        Object.assign(it, { status: 'unknown', message: result.message });
      } else {
        Object.assign(it, { status: 'refused', reason: result.reason, covers: result.covers });
      }
      list.items = list.items.filter((i) => i === it || !result.covers.includes(i.url));
      await writeMedia(tabId, list);
    });
  }

  async function save({ tabId, mediaId, expectedKey }) {
    const tab = await chrome.tabs.get(tabId);
    const pageKey = normalizeUrl(tab.url);
    if (expectedKey && pageKey !== expectedKey) throw new PageChangedError();
    const item = (await mediaFor(tabId, pageKey)).find((i) => i.id === mediaId);
    if (!item) throw new Error('動画が見つかりません。ページで動画を再生し直してから保存してください');
    if (item.status === 'refused') throw new Error(REFUSALS[item.reason]);
    const db = await getDb();
    // ブックマークに結び付けて記録するので、まだ登録していないページはここで登録する。
    const registered = await registerTab(db, tab);
    if (registered.status === 'created') await onRegistered();
    const video = await db.addVideo({
      bookmarkId: registered.bookmark.id,
      pageUrl: tab.url,
      sourceUrl: item.url,
      kind: item.kind,
      filename: videoFileName({ pageUrl: tab.url, title: registered.bookmark.title }),
      headers: item.headers,
      bytes: item.bytes ?? null,
      duration: item.duration ?? null,
      width: item.width ?? null,
      height: item.height ?? null,
    });
    broadcastVideos();
    pump();
    return { video, registered: registered.status };
  }


  async function hasOffscreen() {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return contexts.length > 0;
  }

  async function ensureOffscreen() {
    if (await hasOffscreen()) return;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      // 取得と mux は数分以上かかり、Service Worker の寿命では終わらない。BLOBS なら開いておける時間に制限が無い。
      reasons: ['BLOBS'],
      justification: '動画のセグメントを取得して 1 つの mp4 にまとめ、ファイルとして保存する',
    });
  }

  // 作った直後の document はまだ受け手を登録していないことがあるので、しばらく送り直す。
  async function sendToOffscreen(message) {
    for (let i = 0; ; i++) {
      try {
        const res = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
        if (res?.error) throw new Error(res.error);
        return res;
      } catch (e) {
        if (i >= 20 || !/Receiving end does not exist/.test(String(e?.message))) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  async function currentInOffscreen() {
    if (!(await hasOffscreen())) return null;
    return (await sendToOffscreen({ type: 'video:current' }).catch(() => null)) ?? null;
  }

  function release(id) {
    return hasOffscreen().then((open) => open && sendToOffscreen({ type: 'video:release', id }).catch(() => {}));
  }

  async function fail(db, id, error) {
    await setRefererRule(JOB_RULE, []);
    await db.updateVideo(id, { status: 'failed', error });
    broadcastVideos();
  }

  async function finishDownload(db, video, item) {
    if (item?.state === 'complete') {
      await db.updateVideo(video.id, {
        status: 'done',
        progress: 1,
        bytes: item.fileSize > 0 ? item.fileSize : video.bytes,
        filename: item.filename.split(/[\\/]/).pop(),
        dest: { type: 'downloads', path: item.filename },
      });
    } else {
      await db.updateVideo(video.id, { status: 'failed', error: { message: `ダウンロードフォルダに保存できませんでした（${item?.error ?? '不明'}）` } });
    }
    await release(video.id);
    broadcastVideos();
  }

  // Service Worker や offscreen document が途中で止まると、保存中のまま残った記録はもう進まない。
  // 今の様子（ダウンロードの状態・offscreen が持っている仕事）から、記録をあるべき状態に合わせ直す。
  async function reconcile(db, running) {
    for (const v of running) {
      if (v.downloadId != null) {
        const [item] = await chrome.downloads.search({ id: v.downloadId });
        if (item?.state !== 'in_progress') await finishDownload(db, v, item);
        continue;
      }
      if ((await currentInOffscreen()) !== v.id) await fail(db, v.id, { reason: 'interrupted' });
    }
  }

  async function start(db, queued) {
    const video = await db.updateVideo(queued.id, { status: 'running', progress: 0, error: null, dest: null, downloadId: null });
    if (!video) return;
    broadcastVideos();
    try {
      if (isYouTubeUrl(video.pageUrl) || isYouTubeUrl(video.sourceUrl)) return await fail(db, video.id, { reason: 'youtube' });
      // 見つけた後でプレイリストが差し替わることがあるので、保存を始める前にもう一度断る対象かを確かめる。
      assertReachable(video.sourceUrl, video.pageUrl);
      const info = await inspectMedia(
        { url: video.sourceUrl, kind: video.kind },
        fetchersFor(JOB_RULE, video.headers, { pageUrl: video.pageUrl, sourceUrl: video.sourceUrl, automatic: false }),
      );
      if (!info.ok) return await fail(db, video.id, { reason: info.reason });
      for (const host of info.hosts) assertReachable(`https://${host}/`, video.pageUrl);
      await setRefererRule(JOB_RULE, info.hosts, video.headers);
      await db.updateVideo(video.id, {
        status: 'running',
        duration: info.duration ?? video.duration,
        width: info.width ?? video.width,
        height: info.height ?? video.height,
      });
      await ensureOffscreen();
      const folder = await db.getVideoFolder();
      await sendToOffscreen({
        type: 'video:start',
        job: {
          id: video.id,
          kind: video.kind,
          sourceUrl: video.sourceUrl,
          pageUrl: video.pageUrl,
          variant: info.variant ?? null,
          filename: video.filename,
          toFolder: Boolean(folder),
        },
      });
    } catch (e) {
      await fail(db, video.id, { message: String(e?.message ?? e) });
    }
  }

  async function pumpLocked() {
    const db = await getDb();
    let videos = await db.listVideos();
    const running = videos.filter((v) => v.status === 'running');
    if (running.length > 0) {
      await reconcile(db, running);
      videos = await db.listVideos();
      if (videos.some((v) => v.status === 'running')) return;
    }
    const next = videos.filter((v) => v.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0];
    if (next) return start(db, next);
    // 仕事が無いのに開いたままだと、取得した動画の Blob などのメモリを持ち続ける。
    if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
    return undefined;
  }

  function pump() {
    return inJobs(pumpLocked).catch(() => {});
  }

  function onFinished(msg) {
    return inJobs(async () => {
      const db = await getDb();
      const video = await db.getVideo(msg.id);
      await setRefererRule(JOB_RULE, []);
      // 中止した後や記録を外した後に届いた結果は捨てる（offscreen 側は書きかけのファイルを片付け済み）。
      if (video?.status !== 'running' || video.downloadId != null) {
        if (msg.blobUrl) await release(msg.id);
        return pumpLocked();
      }
      if (msg.needsPermission) {
        await db.updateVideo(video.id, { status: 'waiting', error: { reason: 'permission' } });
      } else if (msg.cancelled) {
        await db.updateVideo(video.id, { status: 'cancelled' });
      } else if (!msg.ok) {
        await db.updateVideo(video.id, { status: 'failed', error: { reason: msg.reason ?? null, message: msg.error ?? null } });
      } else {
        const facts = { bytes: msg.bytes ?? video.bytes, duration: msg.duration ?? video.duration, width: msg.width ?? video.width, height: msg.height ?? video.height };
        if (msg.folder) {
          await db.updateVideo(video.id, { ...facts, status: 'done', progress: 1, filename: msg.filename, dest: { type: 'folder', folder: msg.folder } });
        } else {
          try {
            const downloadId = await chrome.downloads.download({
              url: msg.blobUrl,
              filename: `${DOWNLOAD_DIR}/${video.filename}`,
              conflictAction: 'uniquify',
              saveAs: false,
            });
            await db.updateVideo(video.id, { ...facts, status: 'running', progress: 1, downloadId });
          } catch (e) {
            await release(video.id);
            await db.updateVideo(video.id, { status: 'failed', error: { message: `ダウンロードフォルダに保存できませんでした（${e.message}）` } });
          }
        }
      }
      broadcastVideos();
      return pumpLocked();
    });
  }

  function onDownloadChanged(delta) {
    if (!delta.state || delta.state.current === 'in_progress') return;
    inJobs(async () => {
      const db = await getDb();
      const video = await db.findVideoByDownloadId(delta.id);
      if (video?.status !== 'running') return;
      const [item] = await chrome.downloads.search({ id: delta.id });
      await finishDownload(db, video, item);
      await pumpLocked();
    }).catch(() => {});
  }

  function cancel(id) {
    return inJobs(async () => {
      const db = await getDb();
      const video = await db.getVideo(id);
      const updated = video && (await db.updateVideo(id, { status: 'cancelled' }));
      if (!updated) throw new Error('この保存はもう中止できません');
      if (video.status === 'running') {
        await setRefererRule(JOB_RULE, []);
        if (video.downloadId != null) {
          await chrome.downloads.cancel(video.downloadId).catch(() => {});
          await release(id);
        } else if (await hasOffscreen()) {
          await sendToOffscreen({ type: 'video:cancel', id }).catch(() => {});
        }
      }
      broadcastVideos();
      await pumpLocked();
      return updated;
    });
  }

  function retry(id) {
    return inJobs(async () => {
      const db = await getDb();
      const updated = await db.updateVideo(id, { status: 'queued', progress: 0, error: null, dest: null, downloadId: null });
      if (!updated) throw new Error('この記録はやり直せません');
      broadcastVideos();
      await pumpLocked();
      return updated;
    });
  }

  // 保存先フォルダの許可を出し直した後に、許可を待っていた保存を続ける。
  function resumeWaiting() {
    return inJobs(async () => {
      const db = await getDb();
      for (const v of await db.listVideos()) if (v.status === 'waiting') await db.updateVideo(v.id, { status: 'queued', error: null });
      broadcastVideos();
      await pumpLocked();
    });
  }

  function onProgress({ id, progress }) {
    return getDb().then((db) => db.updateVideo(id, { progress }));
  }

  chrome.webRequest.onSendHeaders.addListener(rememberHeaders, HLS_FILTER, ['requestHeaders', 'extraHeaders']);
  chrome.webRequest.onSendHeaders.addListener(rememberHeaders, MEDIA_FILTER, ['requestHeaders', 'extraHeaders']);
  chrome.webRequest.onResponseStarted.addListener(onResponseStarted, HLS_FILTER, ['responseHeaders']);
  chrome.webRequest.onResponseStarted.addListener(onResponseStarted, MEDIA_FILTER, ['responseHeaders']);
  chrome.downloads.onChanged.addListener(onDownloadChanged);

  return { mediaFor, forgetTab, save, cancel, retry, resumeWaiting, pump, onFinished, onProgress };
}
