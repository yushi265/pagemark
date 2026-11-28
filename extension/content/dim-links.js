// 動的 URL で読み込まれたモジュールの相対 import は拡張の固定 ID の URL に解決され、web_accessible_resources の
// use_dynamic_url に拒まれるので、依存も動的 URL から読み込む。
const base = `chrome-extension://${chrome.runtime.dynamicId}/lib/`;
const [{ normalizeUrl }, { SETTINGS_KEY, sanitizeSettings, hidesDismissedOn }, { isDismissedLink, hideScopeFor, siteRuleFor }] = await Promise.all([
  import(`${base}url.js`),
  import(`${base}settings.js`),
  import(`${base}link-dim.js`),
]);

// lib/dismissed.js の DISMISSED_KEY と同じ名前。値は Service Worker が正規化した URL をキーにして書くので、キーだけを使う。
const DISMISSED_KEY = 'dismissed';
const DIM_ATTR = 'data-pagemark-dismissed';
const HIDE_ATTR = 'data-pagemark-hidden';
const REVEAL_ATTR = 'data-pagemark-reveal';
// 無限スクロールのように変化が続くページで待ち続けないよう、最初の変化から一定時間でまとめて処理する。
const BATCH_MS = 200;

const state = {
  keys: new Set(),
  hide: false,
  pageKey: null,
  observer: null,
  pending: new Set(),
  pendingScopes: new Set(),
  timer: 0,
  revealed: false,
  badge: null,
};

function judge() {
  return { keys: state.keys, pageKey: state.pageKey, keyOf: normalizeUrl };
}

function checkAnchor(a) {
  if (!isDismissedLink(a.href, judge())) {
    a.removeAttribute(DIM_ATTR);
    return;
  }
  a.setAttribute(DIM_ATTR, '');
  if (!state.hide) return;
  const scope = hideScopeFor(a, { ...judge(), rule: siteRuleFor(location.hostname) });
  scope?.setAttribute(HIDE_ATTR, '');
}

// 一覧の行やカードを使い回すサイトでは、隠した要素の中のリンクが別のページへ差し替わる。
// リンクの側だけを見直すと、×と関係なくなった行が隠れたまま残る。
function stillHidden(scope) {
  const anchors = scope.matches('a[href]') ? [scope, ...scope.querySelectorAll('a[href]')] : scope.querySelectorAll('a[href]');
  for (const a of anchors) {
    if (isDismissedLink(a.href, judge()) && hideScopeFor(a, { ...judge(), rule: siteRuleFor(location.hostname) }) === scope) return true;
  }
  return false;
}

function checkTree(node) {
  if (node.nodeType !== Node.ELEMENT_NODE || node === state.badge?.host) return;
  if (node.matches('a[href]')) checkAnchor(node);
  for (const a of node.querySelectorAll('a[href]')) checkAnchor(a);
}

function clearMarks() {
  for (const el of document.querySelectorAll(`[${DIM_ATTR}]`)) el.removeAttribute(DIM_ATTR);
  for (const el of document.querySelectorAll(`[${HIDE_ATTR}]`)) el.removeAttribute(HIDE_ATTR);
}

function rescan() {
  state.pageKey = normalizeUrl(location.href);
  clearMarks();
  if (state.keys.size > 0) checkTree(document.documentElement);
  renderBadge();
}

function flush() {
  state.timer = 0;
  // 履歴の書き換えで今のページが変わると、前のページ内リンクの判定がずれるので最初から見直す。
  if (normalizeUrl(location.href) !== state.pageKey) {
    state.pending.clear();
    state.pendingScopes.clear();
    rescan();
    return;
  }
  const nodes = [...state.pending];
  const scopes = [...state.pendingScopes];
  state.pending.clear();
  state.pendingScopes.clear();
  for (const node of nodes) if (node.isConnected) checkTree(node);
  for (const scope of scopes) if (scope.isConnected && scope.hasAttribute(HIDE_ATTR) && !stillHidden(scope)) scope.removeAttribute(HIDE_ATTR);
  renderBadge();
}

function onMutations(records) {
  for (const r of records) {
    if (r.type === 'attributes') state.pending.add(r.target);
    else for (const n of r.addedNodes) if (n.nodeType === Node.ELEMENT_NODE) state.pending.add(n);
    const hidden = (r.type === 'attributes' || r.removedNodes.length > 0) && r.target.closest?.(`[${HIDE_ATTR}]`);
    if (hidden) state.pendingScopes.add(hidden);
  }
  if ((state.pending.size > 0 || state.pendingScopes.size > 0) && !state.timer) state.timer = setTimeout(flush, BATCH_MS);
}

function observe(on) {
  if (on && !state.observer) {
    state.observer = new MutationObserver(onMutations);
    state.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  } else if (!on && state.observer) {
    state.observer.disconnect();
    state.observer = null;
    clearTimeout(state.timer);
    state.timer = 0;
    state.pending.clear();
    state.pendingScopes.clear();
  }
}

// ページのスタイルと互いに干渉しないよう Shadow DOM に置く。
function createBadge() {
  const host = document.createElement('pagemark-hidden-note');
  host.style.cssText = 'all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    .note { display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px; border-radius: 8px;
      background: rgba(31, 41, 55, .92); color: #fff; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 2px 8px rgba(0,0,0,.25); }
    button { all: unset; cursor: pointer; padding: 2px 8px; border-radius: 6px; background: #4b5563; color: #fff; font: inherit; }
    button:hover { background: #6b7280; }
    button:focus-visible { outline: 2px solid #93c5fd; }
  </style><div class="note" role="status"><span class="text"></span><button type="button"></button></div>`;
  root.querySelector('button').addEventListener('click', () => {
    state.revealed = !state.revealed;
    document.documentElement.toggleAttribute(REVEAL_ATTR, state.revealed);
    renderBadge();
  });
  return { host, text: root.querySelector('.text'), button: root.querySelector('button') };
}

function renderBadge() {
  const count = state.hide ? document.querySelectorAll(`[${HIDE_ATTR}]`).length : 0;
  if (count === 0) {
    state.badge?.host.remove();
    if (state.revealed) {
      state.revealed = false;
      document.documentElement.removeAttribute(REVEAL_ATTR);
    }
    return;
  }
  state.badge ??= createBadge();
  state.badge.text.textContent = state.revealed ? `×の ${count} 件を表示中` : `×で ${count} 件隠しています`;
  state.badge.button.textContent = state.revealed ? '隠す' : '表示する';
  if (!state.badge.host.isConnected) document.documentElement.append(state.badge.host);
}

// 消された値（newValue なし）も空として読み直すため、変わった項目かどうかはキーの有無で見分ける。
function apply(values) {
  if (DISMISSED_KEY in values) state.keys = new Set(Object.keys(values[DISMISSED_KEY]?.newValue ?? {}));
  if (SETTINGS_KEY in values) state.hide = hidesDismissedOn(sanitizeSettings(values[SETTINGS_KEY]?.newValue), location.hostname);
  observe(state.keys.size > 0);
  rescan();
}

export async function start() {
  const stored = await chrome.storage.local.get([DISMISSED_KEY, SETTINGS_KEY]);
  apply({ [DISMISSED_KEY]: { newValue: stored[DISMISSED_KEY] }, [SETTINGS_KEY]: { newValue: stored[SETTINGS_KEY] } });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (DISMISSED_KEY in changes || SETTINGS_KEY in changes)) apply(changes);
  });
}
