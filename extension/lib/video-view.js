import { REFUSALS, formatDuration, formatBytes } from './media-policy.js';
import { FAILURE_MESSAGES, isActive, canRetry } from './video-status.js';
import { sendMessage } from './messaging.js';

export const DEFAULT_VIDEO_DIR = 'ダウンロード\\pagemark-video';

// 記録の ID が同じでも、置き換えの読み込みで別のページになっていることがあるので、ページの URL まで同じものだけを結び付ける。
export function videosByBookmark(videos, bookmarks) {
  const map = new Map();
  for (const v of videos) {
    if (bookmarks.get(v.bookmarkId)?.key !== v.pageKey) continue;
    if (!map.has(v.bookmarkId)) map.set(v.bookmarkId, []);
    map.get(v.bookmarkId).push(v);
  }
  for (const list of map.values()) list.sort((a, b) => b.createdAt - a.createdAt);
  return map;
}

// カードのサムネイルの隅に出す印。保存の途中なら進み具合を、保存済みなら本数と長さを出す。
export function videoChip(videos) {
  if (!videos?.length) return null;
  const running = videos.find((v) => v.status === 'running');
  if (running) return { cls: 'active', text: running.downloadId != null ? '🎞 書き出し中' : `🎞 保存中 ${Math.floor((running.progress ?? 0) * 100)}%` };
  if (videos.some((v) => v.status === 'waiting')) return { cls: 'active', text: '🎞 許可待ち' };
  if (videos.some((v) => v.status === 'queued')) return { cls: 'active', text: '🎞 保存待ち' };
  const done = videos.filter((v) => v.status === 'done');
  if (done.length > 0) return { cls: '', text: ['🎞', done.length > 1 ? `${done.length} 本` : '', formatDuration(done[0].duration)].filter(Boolean).join(' ') };
  if (videos[0].status === 'failed') return { cls: 'failed', text: '🎞 保存失敗' };
  return null;
}

export function sizeText({ width, height, duration, bytes }) {
  return [width && height ? `${width}×${height}` : '', formatDuration(duration), bytes ? `約 ${formatBytes(bytes)}` : '']
    .filter(Boolean)
    .join(' · ');
}

export function videoStatus(video) {
  switch (video.status) {
    case 'queued':
      return { cls: 'queued', text: '保存を待っています' };
    case 'waiting':
      return { cls: 'waiting', text: '保存先フォルダの許可を待っています' };
    case 'running':
      return { cls: 'running', text: video.downloadId != null ? 'ダウンロードフォルダに書き出しています' : `保存中 ${Math.floor((video.progress ?? 0) * 100)}%` };
    case 'done':
      return {
        cls: 'done',
        text: video.dest?.type === 'folder' ? `保存済み（フォルダ「${video.dest.folder}」）` : `保存済み（${DEFAULT_VIDEO_DIR}）`,
      };
    case 'cancelled':
      return { cls: 'cancelled', text: '中止しました' };
    default: {
      const reason = video.error?.reason;
      return { cls: 'failed', text: `保存できませんでした: ${REFUSALS[reason] ?? FAILURE_MESSAGES[reason] ?? video.error?.message ?? '不明なエラー'}` };
    }
  }
}

function button(label, action, extra = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.dataset.videoAction = action;
  if (extra) b.className = extra;
  return b;
}

// サイドパネルと一覧の編集ダイアログで、保存した動画の 1 行を同じ形で出す。
export function videoRow(video) {
  const li = document.createElement('li');
  li.className = `video-row ${video.status}`;
  li.dataset.videoId = video.id;
  const name = document.createElement('div');
  name.className = 'video-name';
  name.textContent = video.filename;
  name.title = video.filename;
  const status = document.createElement('div');
  const s = videoStatus(video);
  status.className = `video-status ${s.cls}`;
  status.textContent = [s.text, video.status === 'done' ? sizeText(video) : ''].filter(Boolean).join(' · ');
  li.append(name, status);
  if (video.status === 'running' && video.downloadId == null) {
    const bar = document.createElement('progress');
    bar.max = 1;
    bar.value = video.progress ?? 0;
    li.append(bar);
  }
  const actions = document.createElement('div');
  actions.className = 'video-actions';
  // 復元した記録はダウンロードの ID を持たず、このブラウザの履歴からファイルを開けない。
  if (video.status === 'done' && video.dest?.type === 'downloads' && video.downloadId != null) actions.append(button('開く', 'open'), button('フォルダで表示', 'show'));
  if (isActive(video)) actions.append(button('中止', 'cancel'));
  if (canRetry(video)) actions.append(button('やり直す', 'retry'));
  actions.append(button('履歴から消す', 'remove', 'danger'));
  li.append(actions);
  return li;
}

// 保存中の進み具合は、記録を読み直さずに行の表示だけを書き換える（offscreen から頻繁に届くため）。
export function applyProgress(container, { id, progress }) {
  const row = container.querySelector(`[data-video-id="${CSS.escape(id)}"]`);
  if (!row) return;
  const bar = row.querySelector('progress');
  if (bar) bar.value = progress;
  const status = row.querySelector('.video-status.running');
  if (status) status.textContent = `保存中 ${Math.floor(progress * 100)}%`;
}

export function removalPrompt(video, stopSaving) {
  return stopSaving
    ? { message: `「${video.filename}」の保存を中止して、動画の履歴から消します。書きかけのファイルは残りません。`, ok: '中止して消す' }
    : { message: `「${video.filename}」を動画の履歴から消します。記録だけを消し、保存した動画のファイルは消えません。`, ok: '消す' };
}

// 一覧では編集ダイアログの上に重ねて出すので、行の中ではなくモーダルのダイアログで聞く（行は保存の進み具合で描き直される）。
function confirmRemoval(video, stopSaving) {
  const { message, ok } = removalPrompt(video, stopSaving);
  const dialog = document.createElement('dialog');
  dialog.className = 'video-confirm';
  const form = document.createElement('form');
  form.method = 'dialog';
  const title = document.createElement('h2');
  title.textContent = '履歴から消す';
  const text = document.createElement('p');
  text.textContent = message;
  const actions = document.createElement('div');
  actions.className = 'video-confirm-actions';
  const cancel = document.createElement('button');
  cancel.value = 'cancel';
  cancel.textContent = 'やめる';
  const confirm = document.createElement('button');
  confirm.value = 'ok';
  confirm.className = 'primary danger-fill';
  confirm.textContent = ok;
  actions.append(cancel, confirm);
  form.append(title, text, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove();
        resolve(dialog.returnValue === 'ok');
      },
      { once: true },
    );
  });
}

export async function runVideoAction(action, video, { db }) {
  switch (action) {
    case 'open':
      return chrome.downloads.open(video.downloadId);
    case 'show':
      return chrome.downloads.show(video.downloadId);
    case 'cancel':
      return sendMessage({ type: 'cancelVideo', id: video.id });
    case 'retry':
      await ensureFolderPermission(db);
      return sendMessage({ type: 'retryVideo', id: video.id });
    case 'remove': {
      const stopSaving = isActive(video);
      if (!(await confirmRemoval(video, stopSaving))) return undefined;
      return sendMessage({ type: 'removeVideo', id: video.id, stopSaving });
    }
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

// 保存先に選んだフォルダと、今その書き込みが許されているか、その許可を待って止まっている保存の数。
export async function videoFolderState(db) {
  const handle = await db.getVideoFolder();
  if (!handle) {
    const hint = await db.getVideoFolderHint();
    return hint ? { handle: null, name: hint.name, permission: 'missing', waiting: 0 } : { handle: null, name: DEFAULT_VIDEO_DIR, permission: 'granted', waiting: 0 };
  }
  let permission;
  try {
    permission = await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    permission = 'denied';
  }
  const waiting = (await db.listVideos()).filter((v) => v.status === 'waiting' && v.error?.reason === 'permission').length;
  return { handle, name: handle.name, permission, waiting };
}

// 許可の確認ダイアログは、クリックなどの操作から数秒の間しか出せない。保存を Service Worker に頼んだ後では出せないので、その前に呼ぶ。
export async function ensureFolderPermission(db) {
  const handle = await db.getVideoFolder();
  if (!handle) return true;
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
}

// Brave は既定で File System Access API を切っており、フォルダを選ぶ関数そのものが無い。
export function canChooseFolder() {
  return typeof window.showDirectoryPicker === 'function';
}

export async function chooseVideoFolder(db) {
  if (!canChooseFolder()) throw new Error('このブラウザではフォルダを選べません');
  const handle = await window.showDirectoryPicker({ id: 'pagemark-video', mode: 'readwrite', startIn: 'downloads' });
  await db.setVideoFolder(handle);
  return handle;
}

function bannerButton(label, cls, onClick, onChange) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', async () => {
    try {
      await onClick();
    } catch (e) {
      // 選ぶダイアログを閉じただけのときは、今のままにする。
      if (e?.name !== 'AbortError') throw e;
    } finally {
      // 一覧とサイドパネルの両方に出ているので、押さなかった側の知らせも消す。
      chrome.runtime.sendMessage({ type: 'videosChanged' }).catch(() => {});
      await onChange();
    }
  });
  return b;
}

// 許可を待って止まっている保存があるとき・復元したデータのフォルダを選び直すときに出す知らせ。
// Chrome は画面を閉じるたびに許可を「確認する」に戻すが、保存ボタンを押せばその場で確かめるので、許可が無いだけでは出さない。
export function renderPermissionBanner(el, state, { db, onChange }) {
  el.replaceChildren();
  const missing = state.permission === 'missing';
  el.hidden = !missing && (state.permission === 'granted' || state.waiting === 0);
  if (el.hidden) return;
  const resume = () => sendMessage({ type: 'resumeVideos' });
  const choose = (label, cls) =>
    bannerButton(label, cls, async () => {
      await chooseVideoFolder(db);
      await resume();
    }, onChange);
  const text = document.createElement('span');
  if (missing) {
    if (!canChooseFolder()) {
      text.textContent = `復元したデータでは動画の保存先がフォルダ「${state.name}」でした。このブラウザではフォルダを選べないので、${DEFAULT_VIDEO_DIR} に保存します。`;
      el.append(text, bannerButton('閉じる', '', () => db.dismissVideoFolderHint(), onChange));
      return;
    }
    text.textContent = `復元したデータでは動画の保存先がフォルダ「${state.name}」でした。このブラウザでもう一度選んでください（選ぶまでは ${DEFAULT_VIDEO_DIR} に保存します）。`;
    el.append(text, choose('フォルダを選ぶ', 'primary'), bannerButton(`${DEFAULT_VIDEO_DIR} のままにする`, '', () => db.dismissVideoFolderHint(), onChange));
    return;
  }
  // 'denied' のときや、確認ダイアログを出せない画面（Chrome 142 以前のサイドパネル）では『許可する』が効かないので、選び直す道も残す。
  text.textContent = `保存先フォルダ「${state.name}」への書き込みの許可を待っている動画が ${state.waiting} 本あります。${
    canChooseFolder()
      ? '許可できないときは、フォルダを選び直してください。'
      : 'このブラウザではフォルダを選び直せないので、許可できないときは一覧の「設定」で保存先をダウンロードフォルダに戻してください。'
  }`;
  const grant = bannerButton('許可する', 'primary', async () => {
    if ((await state.handle.requestPermission({ mode: 'readwrite' })) === 'granted') await resume();
  }, onChange);
  el.append(text, grant);
  if (canChooseFolder()) el.append(choose('フォルダを選び直す', ''));
}
