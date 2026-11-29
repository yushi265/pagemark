import { PagemarkDb } from './lib/db.js';
import { normalizeUrl } from './lib/url.js';
import { getPriorVisits } from './lib/visits.js';
import { createVisitLog } from './lib/visit-log.js';
import { registerTab, addTabToLater, fillLaterFromTab, PageChangedError } from './lib/register.js';
import { badgeFor } from './lib/badge.js';
import { exportData } from './lib/transfer.js';
import { loadSettings, SETTINGS_KEY } from './lib/settings.js';
import {
  runBackup,
  finalizeBackup,
  nextBackupDelayMinutes,
  BACKUP_ALARM,
  BACKUP_RETRY_ALARM,
  BACKUP_RETRY_MINUTES,
  BACKUP_STATE_KEY,
  readBackupState,
} from './lib/backup.js';
import { createVideoService } from './lib/video-service.js';
import {
  DISMISSED_KEY,
  loadDismissed,
  dismissedEntry,
  toggleDismissed,
  addDismissed,
  removeDismissed,
  mergeDismissed,
  parseDismissed,
} from './lib/dismissed.js';

const MENU_REGISTER = 'pagemark-register';
const MENU_OPEN_LIST = 'pagemark-open-list';
const MENU_DISMISS = 'pagemark-dismiss';
const MENU_OPEN_SIDE_PANEL = 'pagemark-open-side-panel';
const MENU_LATER_PAGE = 'pagemark-later-page';
const MENU_LATER_LINK = 'pagemark-later-link';
const LIST_PAGE = 'pages/list.html';
const POPUP_PAGE = 'popup/popup.html';

const ICONS = {
  default: { 16: 'icons/default-16.png', 32: 'icons/default-32.png', 48: 'icons/default-48.png', 128: 'icons/default-128.png' },
  saved: { 16: 'icons/saved-16.png', 32: 'icons/saved-32.png', 48: 'icons/saved-48.png', 128: 'icons/saved-128.png' },
};

let dbPromise = null;
// 開くのに失敗した Promise やブラウザに閉じられた接続を使い回すと、Service Worker が再起動するまで何もできなくなる。
function getDb() {
  dbPromise ??= PagemarkDb.open(undefined, {
    onTerminated: () => {
      dbPromise = null;
    },
  }).catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

// Service Worker は止まって再起動されるため、タブごとの読み込み開始時刻はメモリではなく session ストレージに置く。
const loadKey = (tabId) => `load:${tabId}`;
const noticeKey = (tabId) => `notice:${tabId}`;
const PRIOR_PREFIX = 'prior:';
const priorKey = (tabId) => `${PRIOR_PREFIX}${tabId}`;

// リロードやクエリだけの変更で読み込み時刻を更新すると、直前の閲覧が「前回の訪問」に数えられてしまう。
// ただしソース表示は view-source: を外した URL で確定するので、同じページかどうかだけで続きとみなすと、ソース表示から
// 戻った再訪を続きと取り違える。リロード以外で同じ URL がもう一度確定したときは新しい読み込みとして扱う。
async function recordLoad(tabId, url, at, { committedAgain = false } = {}) {
  const key = normalizeUrl(url);
  const prev = (await chrome.storage.session.get(loadKey(tabId)))[loadKey(tabId)];
  if (!key) {
    // 消すだけだと、この後に届く view-source: を外したソース表示の確定を、元のページへ戻ったものと見分けられない。
    await chrome.storage.session.set({ [loadKey(tabId)]: { key: null, url } });
    return;
  }
  // ソース表示に移ったことは tabs.onUpdated が先に知らせているので、その表示の確定は閲覧の区切りのままにしておく。
  // 印を残したままにすると、同じ URL へ戻ったときの確定までソース表示のものとして捨ててしまう。
  if (prev?.key === null && prev.url === `view-source:${url}`) {
    await chrome.storage.session.set({ [loadKey(tabId)]: { key: null, url: null } });
    return;
  }
  if (!prev || prev.key !== key || (committedAgain && prev.url === url)) {
    await chrome.storage.session.set({ [loadKey(tabId)]: { key, url, at } });
    await chrome.storage.session.remove(noticeKey(tabId));
  } else if (prev.url !== url) {
    // 閲覧開始時の URL と比べると、クエリだけ変えて元の URL へ戻ったときに同じ URL の再確定と取り違える。
    await chrome.storage.session.set({ [loadKey(tabId)]: { ...prev, url } });
  }
}

// 起動待ちの後は同じタブの通知がまとめて届き、並行に読み書きすると前の通知の記録を読む前に次の通知が判定してしまう。
const loadQueues = new Map();

function recordLoadInOrder(tabId, ...args) {
  const done = (loadQueues.get(tabId) ?? Promise.resolve()).then(() => recordLoad(tabId, ...args));
  const settled = done.catch(() => {});
  loadQueues.set(tabId, settled);
  settled.then(() => {
    if (loadQueues.get(tabId) === settled) loadQueues.delete(tabId);
  });
  return done;
}

// バッジは全タブを描き直すたびに×の一覧を引くので、変わるまで読み込んだものを使い回す。
let dismissedCache = null;
function getDismissed() {
  dismissedCache ??= loadDismissed().catch((e) => {
    dismissedCache = null;
    throw e;
  });
  return dismissedCache;
}

// サイドパネル・一覧・右クリック・ショートカットから同時に書くと、読んでから書くまでの間に他方の変更を消すので、
// 書き込みはすべてここで 1 つずつ順に流す。
let dismissedChain = Promise.resolve();
function updateDismissed(change) {
  const run = dismissedChain.then(async () => {
    const list = await loadDismissed();
    const { list: next, result } = change(list);
    if (next !== list) await chrome.storage.local.set({ [DISMISSED_KEY]: next });
    return result;
  });
  dismissedChain = run.catch(() => {});
  return run;
}

function toggleDismissedPage(page) {
  return updateDismissed((list) => {
    const { list: next, entry } = toggleDismissed(list, page);
    return { list: next, result: { dismissed: Boolean(entry), entry } };
  });
}

// 登録内容が変わるたびに全タブの履歴を引き直すと重いので、訪問回数はページが変わるまで使い回す。
const visitsCache = new Map();
const visitLog = createVisitLog();

export async function getPageState(tabId, { reuseVisits = false } = {}) {
  const tab = await chrome.tabs.get(tabId);
  const key = normalizeUrl(tab.url);
  if (!key) return { supported: false, tabId, url: tab.url ?? '', title: tab.title ?? '' };
  const db = await getDb();
  const cached = visitsCache.get(tabId);
  const visitsPromise =
    reuseVisits && cached?.key === key
      ? Promise.resolve(cached.visits)
      : chrome.storage.session.get([loadKey(tabId), priorKey(tabId)]).then(async (stored) => {
          const load = stored[loadKey(tabId)];
          const at = load?.key === key ? load.at : undefined;
          // 取り込みは毎回進めるが、同じ読み込みの「前回まで」は最初に求めたものを使う。履歴が消された後や、後から同じページを
          // 何度も開かれた後に求め直すと、記録だけでは今回以降の訪問を差し引ききれず、今回までを前回と数えてしまう。
          const visits = await getPriorVisits(chrome.history, tab.url, at, visitLog);
          if (at === undefined) return visits;
          const kept = stored[priorKey(tabId)];
          if (kept?.key === key && kept.at === at) return kept.visits;
          // 読み込みの途中では今回の訪問がまだ履歴に無く、直前の訪問を今回と取り違えることがあるので、読み込みが終わるまでは固めない。
          if (tab.status === 'complete') await chrome.storage.session.set({ [priorKey(tabId)]: { key, at, visits } });
          return visits;
        });
  const [visits, bookmark, media, dismissed] = await Promise.all([
    visitsPromise,
    db.findBookmarkByUrl(tab.url),
    videos.mediaFor(tabId, key),
    getDismissed(),
  ]);
  visitsCache.set(tabId, { key, visits });
  return { supported: true, tabId, url: tab.url, title: tab.title ?? '', key, visits, bookmark, media, dismissed: dismissedEntry(dismissed, tab.url) };
}

const refreshSeq = new Map();

async function refreshTab(tabId, options) {
  const seq = (refreshSeq.get(tabId) ?? 0) + 1;
  refreshSeq.set(tabId, seq);
  let state;
  let settings;
  try {
    [state, settings] = await Promise.all([getPageState(tabId, options), loadSettings()]);
  } catch {
    return;
  }
  // 古い計算結果が新しいナビゲーションの表示を上書きしないよう、最後に始めた更新だけを反映する。
  if (refreshSeq.get(tabId) !== seq) return;
  const badge = badgeFor(state, { visitGapDays: settings.visitGapDays });
  try {
    await Promise.all([
      chrome.action.setIcon({ tabId, path: badge.saved ? ICONS.saved : ICONS.default }),
      chrome.action.setBadgeText({ tabId, text: badge.text }),
      chrome.action.setBadgeBackgroundColor({ tabId, color: badge.colors.background }),
      chrome.action.setBadgeTextColor({ tabId, color: badge.colors.text }),
      chrome.action.setTitle({ tabId, title: badge.title }),
    ]);
  } catch {
    // 更新中に閉じられたタブへの失敗を上へ投げても、利用者にできることはない。
  }
}

async function refreshAllTabs(options) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((t) => refreshTab(t.id, options)));
}

// 一覧ページが開いていないと送信は失敗するが、知らせる相手がいないだけなので無視する。
function broadcastDataChanged() {
  chrome.runtime.sendMessage({ type: 'dataChanged' }).catch(() => {});
}

const videos = createVideoService({
  getDb,
  onMediaChanged: (tabId) => {
    refreshTab(tabId, { reuseVisits: true });
    chrome.runtime.sendMessage({ type: 'mediaChanged', tabId }).catch(() => {});
  },
  onRegistered: async () => {
    await refreshAllTabs({ reuseVisits: true });
    broadcastDataChanged();
  },
});

async function flashBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    return;
  }
  setTimeout(() => refreshTab(tabId), 1500);
}

// popup は「今アクティブなタブ」を対象に開くので、登録の間に別タブへ移っていたら別ページの画面を出してしまう。
async function targetStillShowing(tab) {
  try {
    const now = await chrome.tabs.get(tab.id);
    if (!now.active || normalizeUrl(now.url) !== normalizeUrl(tab.url)) return false;
    // 自分のウィンドウ内でアクティブなだけでは、利用者が別ウィンドウへ移っていても表示中と判定してしまう。
    return (await chrome.windows.get(now.windowId)).focused;
  } catch {
    return false;
  }
}

// sidePanel.open() は利用者の操作の最中にしか呼べず、設定を読む await を挟むと操作の外になる。
// そのため設定は先に読んでおき、ショートカットや右クリックの処理では同期的に参照する。
let toolbarOpens = null;
// Brave は通常のウィンドウ以外（ポップアップ型のウィンドウ）でサイドパネルを開かせるとブラウザごと落ちる（brave-browser#59256）。
const plainWindows = new Set();
let windowsKnown = false;

async function applyToolbarMode() {
  const settings = await loadSettings();
  const useSidePanel = Boolean(chrome.sidePanel) && settings.toolbarOpens === 'sidepanel';
  toolbarOpens = useSidePanel ? 'sidepanel' : 'popup';
  // popup が設定されているとアイコンのクリックは popup を開き、サイドパネルの開閉は起きない。
  await chrome.action.setPopup({ popup: useSidePanel ? '' : POPUP_PAGE });
  await chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: useSidePanel });
}

async function trackWindows() {
  for (const w of await chrome.windows.getAll()) if (w.type === 'normal') plainWindows.add(w.id);
  windowsKnown = true;
}

chrome.windows.onCreated.addListener((w) => {
  if (w.type === 'normal') plainWindows.add(w.id);
});
chrome.windows.onRemoved.addListener((id) => plainWindows.delete(id));

// 呼び出し元のイベント処理の中で、await より前に呼ぶこと（利用者の操作として扱われなくなる）。
function openSidePanelIn(tab) {
  if (!chrome.sidePanel || !windowsKnown || !plainWindows.has(tab?.windowId)) return null;
  return chrome.sidePanel.open({ windowId: tab.windowId }).then(
    () => true,
    () => false,
  );
}

async function openEditor(tab, result, sidePanel = null) {
  await chrome.storage.session.set({ [noticeKey(tab.id)]: { status: result.status, bookmarkId: result.bookmark.id, at: Date.now() } });
  if (sidePanel && (await sidePanel)) {
    // 登録より先に開いたパネルは「未登録」を描いているので、知らせを置いた後で描き直させる。
    broadcastDataChanged();
    return 'sidepanel';
  }
  const showing = await targetStillShowing(tab);
  try {
    if (!showing) throw new Error('target tab is no longer showing');
    await chrome.action.openPopup({ windowId: tab.windowId });
    return 'popup';
  } catch {
    // 新規登録は保存済みでバッジにも出ているので、開けなくても一覧ページまで開いて作業を遮らない。
    // 利用者がすでに別タブへ移っているなら、編集用の一覧も背面で開いてそちらの作業を奪わない。
    if (result.status === 'exists') {
      await chrome.tabs.create({
        url: chrome.runtime.getURL(`${LIST_PAGE}#edit=${result.bookmark.id}`),
        windowId: tab.windowId,
        index: tab.index + 1,
        active: showing,
      });
      return 'list';
    }
    return 'none';
  }
}

async function activeTarget(tab) {
  return tab?.id !== undefined && tab.url ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
}

export async function quickRegister(tab, { sidePanel = null } = {}) {
  const target = await activeTarget(tab);
  if (!target) return { status: 'error', message: 'タブが見つかりません' };
  if (!normalizeUrl(target.url)) {
    await flashBadge(target.id, '×', '#b91c1c');
    return { status: 'unsupported' };
  }
  try {
    const result = await registerTab(await getDb(), target);
    // 操作したタブだけ描き直すと、同じページを開いている他のタブが未登録の表示のまま残る。
    await refreshAllTabs({ reuseVisits: true });
    if (result.status === 'created') {
      await flashBadge(target.id, '✓', '#15803d');
      broadcastDataChanged();
    }
    const opened = await openEditor(target, result, sidePanel);
    return { status: result.status, bookmarkId: result.bookmark.id, opened, thumbAttempts: result.thumbAttempts };
  } catch (e) {
    await flashBadge(target.id, '×', '#b91c1c');
    return { status: 'error', message: String(e?.message ?? e) };
  }
}

async function toggleDismissedTab(tab) {
  const target = await activeTarget(tab);
  if (!target) return { status: 'error', message: 'タブが見つかりません' };
  if (!normalizeUrl(target.url)) {
    await flashBadge(target.id, '×', '#b91c1c');
    return { status: 'unsupported' };
  }
  return { status: 'ok', ...(await toggleDismissedPage({ url: target.url, title: target.title })) };
}

async function addTabToLaterFrom(tab) {
  const target = await activeTarget(tab);
  if (!target) return { status: 'error', message: 'タブが見つかりません' };
  if (!normalizeUrl(target.url)) {
    await flashBadge(target.id, '×', '#b91c1c');
    return { status: 'unsupported' };
  }
  try {
    const result = await addTabToLater(await getDb(), target);
    await flashBadge(target.id, '✓', '#15803d');
    if (result.status === 'created') broadcastDataChanged();
    return { status: result.status, item: result.item };
  } catch (e) {
    await flashBadge(target.id, '×', '#b91c1c');
    return { status: 'error', message: String(e?.message ?? e) };
  }
}

// 右クリックの情報にはリンクの文字が入らないので、押されたフレームの中から同じ行き先のリンクを探して読む。
async function linkTextIn(tab, frameId, linkUrl) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId ?? 0] },
      args: [linkUrl],
      func: (href) => {
        const a = [...document.querySelectorAll('a[href]')].find((el) => el.href === href);
        const text = a && (a.innerText || a.getAttribute('aria-label') || a.title || a.querySelector('img[alt]')?.alt || '');
        return text ? text.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      },
    });
    return res?.result ?? '';
  } catch {
    return '';
  }
}

async function addLinkToLater(info, tab) {
  if (!normalizeUrl(info.linkUrl)) {
    if (tab?.id !== undefined) await flashBadge(tab.id, '×', '#b91c1c');
    return { status: 'unsupported' };
  }
  const title = tab?.id !== undefined ? await linkTextIn(tab, info.frameId, info.linkUrl) : '';
  const result = await (await getDb()).addLater({ url: info.linkUrl, title, needsThumb: true });
  if (tab?.id !== undefined) await flashBadge(tab.id, '✓', '#15803d');
  if (result.status === 'created') broadcastDataChanged();
  return { status: result.status, item: result.item };
}

// 同じページの読み込み完了とタブの切り替えが重なっても、画像を取りに行くのは 1 度だけにする。
const fillingLater = new Set();
async function fillLaterFor(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  const key = normalizeUrl(tab.url);
  if (!key || tab.status !== 'complete' || fillingLater.has(key)) return;
  fillingLater.add(key);
  try {
    if (await fillLaterFromTab(await getDb(), tab)) broadcastDataChanged();
  } catch {
    // ページが切り替わった・差し込めないなどで取れなかったときは、次に開いたときにもう一度試す。
  } finally {
    fillingLater.delete(key);
  }
}

// あとで見るのカードの×は、×を付けてからリストから外す。順を逆にすると、×を付けられなかったときに項目だけが消える。
async function dismissLater(id, expectedUrl) {
  const db = await getDb();
  const item = await db.getLater(id);
  if (!item || item.url !== expectedUrl) throw new Error('別の画面でこの項目が変わりました。表示を更新してください');
  await updateDismissed((list) => ({ list: addDismissed(list, item), result: null }));
  await db.removeLater(id, { expectedUrl });
  broadcastDataChanged();
  return { ok: true };
}

// 起き抜けの Service Worker ではウィンドウの種類をまだ知らず、安全のためにパネルを開かない。そのときに何も起きないと
// 押し損ねたのか分からないので、popup の設定なら popup を、そうでなければ一覧を開く。
async function openSidePanelFromMenu(tab) {
  const opened = openSidePanelIn(tab);
  if (opened && (await opened)) return 'sidepanel';
  if (toolbarOpens !== 'sidepanel') {
    try {
      await chrome.action.openPopup({ windowId: tab?.windowId });
      return 'popup';
    } catch {
      // ウィンドウが前面にないなどで開けないときは、一覧で代わりにする。
    }
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL(LIST_PAGE), windowId: tab?.windowId });
  return 'list';
}

function onCommand(command, tab) {
  if (command === 'register-page') return quickRegister(tab, { sidePanel: toolbarOpens === 'sidepanel' ? openSidePanelIn(tab) : null });
  if (command === 'toggle-dismissed') return toggleDismissedTab(tab);
  if (command === 'add-later') return addTabToLaterFrom(tab);
  return undefined;
}

function onMenuClicked(info, tab) {
  if (info.menuItemId === MENU_REGISTER) return quickRegister(tab, { sidePanel: toolbarOpens === 'sidepanel' ? openSidePanelIn(tab) : null });
  if (info.menuItemId === MENU_DISMISS) return toggleDismissedTab(tab);
  if (info.menuItemId === MENU_LATER_PAGE) return addTabToLaterFrom(tab);
  if (info.menuItemId === MENU_LATER_LINK) return addLinkToLater(info, tab);
  if (info.menuItemId === MENU_OPEN_LIST) return chrome.tabs.create({ url: chrome.runtime.getURL(LIST_PAGE) });
  // ポップアップの設定でも、右クリックからはサイドパネルを開けるようにしておく。
  if (info.menuItemId === MENU_OPEN_SIDE_PANEL) return openSidePanelFromMenu(tab);
  return undefined;
}

async function scheduleBackup() {
  const settings = await loadSettings();
  const state = (await chrome.storage.local.get(BACKUP_STATE_KEY))[BACKUP_STATE_KEY];
  await chrome.alarms.create(BACKUP_ALARM, {
    delayInMinutes: nextBackupDelayMinutes(state, settings),
    periodInMinutes: settings.backupIntervalHours * 60,
  });
}

async function backupDeps() {
  const settings = await loadSettings();
  return {
    createExport: async () => exportData(await getDb(), { settings, dismissed: await loadDismissed() }),
    downloads: chrome.downloads,
    storage: chrome.storage.local,
    settings,
    extensionId: chrome.runtime.id,
  };
}

// アラームと「今すぐ」が重なると、同じ記録を読んだ 2 つの実行が互いの世代管理を上書きするため、順に流す。
let backupChain = Promise.resolve();
export function backupNow({ trigger = 'manual' } = {}) {
  const run = backupChain.then(async () => {
    const deps = await backupDeps();
    // 手動の保存中に鳴った定期実行や再試行が順番待ちの後にそのまま走ると、ほぼ同じ世代で古い復元点を押し出す。
    const state = await readBackupState(chrome.storage.local);
    if (trigger === 'periodic' && nextBackupDelayMinutes(state, deps.settings) > 1) {
      // 見送るだけだと、遅れて確定した成功の時刻とアラームの周期がずれたまま、次の実行が 2 周期近く先になる。
      await scheduleBackup();
      return { ok: true, skipped: true };
    }
    if (trigger === 'retry' && !(state.lastError && state.lastError.at > (state.lastSuccessAt ?? -1))) {
      return { ok: true, skipped: true };
    }
    const result = await runBackup(deps);
    if (result.ok) {
      await chrome.alarms.clear(BACKUP_RETRY_ALARM);
      // 手動で取った直後に予定どおりの自動実行が来ると、ほぼ同じ世代が古い復元点を押し出してしまう。
      await scheduleBackup();
    } else if (!result.pending && result.current !== false) {
      // 失敗のまま次の周期（最長 1 週間）まで待つと、その間の変更が守られない。
      await chrome.alarms.create(BACKUP_RETRY_ALARM, { delayInMinutes: BACKUP_RETRY_MINUTES });
    }
    return result;
  });
  backupChain = run.catch(() => {});
  return run;
}

async function settlePendingBackup(downloadId) {
  const { pendings } = await readBackupState(chrome.storage.local);
  const ids = downloadId === undefined ? pendings.map((p) => p.downloadId) : pendings.some((p) => p.downloadId === downloadId) ? [downloadId] : [];
  for (const id of ids) {
    const result = await finalizeBackup(await backupDeps(), id);
    if (result?.ok) await scheduleBackup();
    // onChanged で中断を知ったときも、次の周期まで待たずに再試行する。
    if (result && !result.ok && result.current) {
      await chrome.alarms.create(BACKUP_RETRY_ALARM, { delayInMinutes: BACKUP_RETRY_MINUTES });
    }
  }
}

async function handleMessage(message) {
  switch (message?.type) {
    case 'getPageState':
      return getPageState(message.tabId);
    case 'register': {
      const tab = await chrome.tabs.get(message.tabId);
      // popup を開いてから押すまでにタブが別ページへ移ると、前のページのタイトルで別ページを保存してしまう。
      if (message.expectedKey && normalizeUrl(tab.url) !== message.expectedKey) throw new PageChangedError();
      const result = await registerTab(await getDb(), tab, {
        title: message.title,
        folderId: message.folderId ?? null,
        favorite: message.favorite ?? false,
        tags: Array.isArray(message.tags) ? message.tags : [],
      });
      await refreshAllTabs({ reuseVisits: true });
      return { status: result.status, bookmark: result.bookmark, thumbAttempts: result.thumbAttempts };
    }
    case 'takeNotice': {
      const key = noticeKey(message.tabId);
      const notice = (await chrome.storage.session.get(key))[key] ?? null;
      // 登録より先に描き始めた画面は登録前のページで照合するので、ここで消すと登録後の描き直しで出せなくなる。
      if (!notice || notice.bookmarkId !== message.bookmarkId) return null;
      await chrome.storage.session.remove(key);
      return notice;
    }
    case 'toggleDismissed': {
      const tab = await chrome.tabs.get(message.tabId);
      // 画面を描いてから押すまでにタブが別ページへ移ると、見ていないページに×を付けてしまう。
      if (message.expectedKey && normalizeUrl(tab.url) !== message.expectedKey) throw new PageChangedError();
      if (!normalizeUrl(tab.url)) throw new Error('このページには×を付けられません');
      return toggleDismissedPage({ url: tab.url, title: tab.title });
    }
    case 'toggleLater': {
      const tab = await chrome.tabs.get(message.tabId);
      if (message.expectedKey && normalizeUrl(tab.url) !== message.expectedKey) throw new PageChangedError();
      const db = await getDb();
      const existing = await db.findLaterByUrl(tab.url);
      if (existing) await db.removeLater(existing.id);
      const result = existing ? null : await addTabToLater(db, tab);
      broadcastDataChanged();
      return { later: result?.item ?? null };
    }
    case 'dismissLater':
      return dismissLater(message.id, message.url);
    case 'removeDismissed':
      return updateDismissed((list) => ({ list: removeDismissed(list, message.key), result: { ok: true } }));
    case 'importDismissed':
      return updateDismissed((list) => {
        const next = mergeDismissed(list, parseDismissed(message.list), message.mode);
        return { list: next, result: { count: Object.keys(next).length } };
      });
    case 'clearVisitLog': {
      const removed = await visitLog.clear();
      const kept = Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith(PRIOR_PREFIX));
      await chrome.storage.session.remove(kept);
      visitsCache.clear();
      await refreshAllTabs();
      return { removed };
    }
    case 'backupNow':
      return backupNow();
    case 'dataChanged':
      await refreshAllTabs({ reuseVisits: true });
      return { ok: true };
    case 'getPageMedia': {
      const tab = await chrome.tabs.get(message.tabId);
      const key = normalizeUrl(tab.url);
      if (!key) return { supported: false, media: [] };
      const [media, bookmark] = await Promise.all([videos.mediaFor(tab.id, key), (await getDb()).findBookmarkByUrl(tab.url)]);
      return { supported: true, key, media, bookmarkId: bookmark?.id ?? null };
    }
    case 'saveVideo':
      return videos.save(message);
    case 'cancelVideo':
      return videos.cancel(message.id);
    case 'removeVideo':
      return videos.remove(message.id, { stopSaving: message.stopSaving });
    case 'retryVideo':
      return videos.retry(message.id);
    case 'resumeVideos':
      return videos.resumeWaiting();
    case 'video:finished':
      return videos.onFinished(message);
    case 'video:progress':
      return videos.onProgress(message);
    default:
      throw new Error(`unknown message: ${message?.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // offscreen document 宛ての知らせは、そちらが答える。
  if (message?.target === 'offscreen' || message?.type === 'videosChanged' || message?.type === 'mediaChanged') return false;
  handleMessage(message).then(
    (value) => sendResponse({ ok: true, value }),
    (e) => sendResponse({ ok: false, error: String(e?.message ?? e), name: e?.name }),
  );
  return true;
});

// tabs.onUpdated を受け取った時刻を読み込み時刻にすると、ブラウザ起動直後のように Service Worker の起動を待つ間だけ遅れ、
// 今回の訪問を「前回」と数えてしまう。webNavigation はブラウザ側でナビゲーションが確定した時刻を持っている。
async function onNavigated(details, options) {
  if (details.frameId !== 0 || details.tabId < 0) return;
  // 新しい文書が読み込まれたら（同じ URL の再読み込みでも）、前の文書で見つけた動画の URL はもう使えないことがある
  // （署名付き URL）。履歴の書き換えだけなら、ページが変わったときに限って外す。
  await videos.forgetTab(details.tabId, options?.newDocument ? null : normalizeUrl(details.url));
  await recordLoadInOrder(details.tabId, details.url, details.timeStamp, options);
  await refreshTab(details.tabId);
}

chrome.webNavigation.onCommitted.addListener((details) =>
  onNavigated(details, { committedAgain: details.transitionType !== 'reload', newDocument: true }),
);
// replaceState などで同じ URL のまま履歴の状態だけを書き換えるページがあり、それを新しい読み込みとみなすと今の閲覧を「前回」と数える。
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => onNavigated(details));
// エラーページは onCommitted を伴わない。同じ通知は中止された読み込み（204・ダウンロード・停止）でも届き、そのときは元のページが
// 残っている。タブの今の URL で見分けると、通知の処理が遅れて元のページへ戻った後ではエラーページを見落とすので、エラーの種類で見分ける。
chrome.webNavigation.onErrorOccurred.addListener(async (details) => {
  if (details.error !== 'net::ERR_ABORTED') await onNavigated(details);
});

// 読み込みの開始や URL の変更でも描き直すと、上の webNavigation の描き直しと同じ履歴検索を遷移のたびに重ねてしまう。
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  // 確定通知の URL からは view-source: が外れているので、表示上の URL で対象外のページへ移ったことを記録する。
  if (changeInfo.url && !normalizeUrl(changeInfo.url)) await recordLoadInOrder(tabId, changeInfo.url);
  if (changeInfo.status === 'complete') {
    await refreshTab(tabId);
    await fillLaterFor(tabId);
  }
});

// 裏で開いたタブは画面を撮れないので、表示されたときに埋める。
chrome.tabs.onActivated.addListener(({ tabId }) => fillLaterFor(tabId));

chrome.tabs.onRemoved.addListener((tabId) => {
  refreshSeq.delete(tabId);
  visitsCache.delete(tabId);
  videos.forgetTab(tabId);
  chrome.storage.session.remove([loadKey(tabId), noticeKey(tabId), priorKey(tabId)]);
});

// プリレンダーなどでタブが差し替わると新しい ID には読み込み時刻もバッジもないため、引き継いで描き直す。
chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  const stored = await chrome.storage.session.get([loadKey(removedTabId), priorKey(removedTabId)]);
  const load = stored[loadKey(removedTabId)];
  const prior = stored[priorKey(removedTabId)];
  if (load) await chrome.storage.session.set({ [loadKey(addedTabId)]: load });
  if (prior) await chrome.storage.session.set({ [priorKey(addedTabId)]: prior });
  await chrome.storage.session.remove([loadKey(removedTabId), noticeKey(removedTabId), priorKey(removedTabId)]);
  refreshSeq.delete(removedTabId);
  visitsCache.delete(removedTabId);
  await refreshTab(addedTabId);
});

chrome.commands.onCommand.addListener(onCommand);
chrome.contextMenus.onClicked.addListener(onMenuClicked);

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: MENU_REGISTER, title: 'このページを pagemark に登録', contexts: ['page', 'frame', 'selection', 'image', 'video', 'audio'] });
  chrome.contextMenus.create({ id: MENU_DISMISS, title: 'このページに ×（もう見ない）を付ける・外す', contexts: ['page', 'frame', 'selection', 'image', 'video', 'audio'] });
  chrome.contextMenus.create({ id: MENU_OPEN_LIST, title: 'pagemark の一覧を開く', contexts: ['action'] });
  chrome.contextMenus.create({ id: MENU_LATER_PAGE, title: 'このページを あとで見る に追加', contexts: ['page', 'frame', 'selection', 'image', 'video', 'audio'] });
  chrome.contextMenus.create({ id: MENU_LATER_LINK, title: 'リンク先を あとで見る に追加', contexts: ['link'] });
  if (chrome.sidePanel) chrome.contextMenus.create({ id: MENU_OPEN_SIDE_PANEL, title: 'サイドパネルで開く', contexts: ['action'] });
  await settlePendingBackup();
  await scheduleBackup();
  await refreshAllTabs();
});

chrome.runtime.onStartup.addListener(() => {
  refreshAllTabs();
  settlePendingBackup().finally(scheduleBackup);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BACKUP_ALARM) backupNow({ trigger: 'periodic' });
  if (alarm.name === BACKUP_RETRY_ALARM) backupNow({ trigger: 'retry' });
});

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state) settlePendingBackup(delta.id);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[DISMISSED_KEY]) {
    dismissedCache = null;
    refreshAllTabs({ reuseVisits: true });
  }
  if (area === 'local' && changes[SETTINGS_KEY]) {
    scheduleBackup();
    applyToolbarMode();
    refreshAllTabs({ reuseVisits: true });
  }
});

// アイコンの動作は Service Worker が起きるたびに設定から合わせ直す（ブラウザの再起動で popup の指定が manifest の値に戻るため）。
applyToolbarMode();
trackWindows();
// 前回の Service Worker が保存の途中で止まっていたら、残った記録を今の様子に合わせ直して続きを始める。
videos.pump();

// ブラウザ UI のショートカットや右クリックメニューは自動操作できないため、E2E テストからは同じハンドラを直接呼ぶ。
globalThis.pagemark = { onCommand, onMenuClicked, getPageState, refreshTab, backupNow, scheduleBackup, applyToolbarMode, videos, fillLaterFor };
