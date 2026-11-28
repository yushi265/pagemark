// content script から動的 URL で読み込むモジュールは、相対 import が拡張の固定 ID の URL に解決されて読めないため、
// ほかのモジュールを import せず、URL の正規化（lib/url.js の normalizeUrl）は呼び出し側から keyOf で受け取る。

// 推定がうまく当たらないサイトは、ここにホストごとの指定を足して調整する（ホストはサブドメインも含めて照合する）。
//   scope: ×リンクを含むこのセレクタの要素を隠す（推定より優先し、広すぎる判定もしない。当たらないリンクは推定に戻る）
//   hide: false にすると、そのサイトでは「隠す」をオンにしても薄くするだけにとどめる
const MAX_HIDE_HOSTS = 1000;

export function cleanHost(host) {
  return typeof host === 'string' ? host.trim().toLowerCase().replace(/\.+$/, '') : '';
}

// settings の hideDismissedHosts を読む。content script は settings.js（ほかのモジュールを import する）を読めないので、ここに置く。
export function cleanHideHosts(hosts) {
  return Array.isArray(hosts) ? [...new Set(hosts.map(cleanHost).filter(Boolean))].slice(0, MAX_HIDE_HOSTS) : [];
}

export function hidesOnHost(hosts, host) {
  return cleanHideHosts(hosts).includes(cleanHost(host));
}

export const SITE_RULES = [
  {
    hosts: ['youtube.com'],
    scope: 'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model',
  },
];

export function siteRuleFor(host, rules = SITE_RULES) {
  const h = String(host ?? '').toLowerCase();
  return rules.find((r) => r.hosts.some((x) => h === x || h.endsWith(`.${x}`))) ?? null;
}

// ×を付けたページの中にある、同じページ内へのリンク（目次の # など）までは薄くしない。
export function isDismissedLink(href, { keys, pageKey, keyOf }) {
  const key = keyOf(href);
  return key !== null && key !== pageKey && keys.has(key);
}

const ITEM_SELECTOR = 'li, article, tr, [role="listitem"], [role="article"], [role="row"]';
const CARD_CLASS = /(^|[-_\s])(card|item|entry|post|tile|result|story|teaser)s?($|[-_\s])/i;
// ここまで上がっても一覧の 1 項目らしい要素が無ければ、リンクの外側を隠す根拠がない。
const MAX_DEPTH = 8;
// 一覧の 1 行・1 枚には作者やタグへのリンクも並ぶが、これより多く別のページへ飛べる要素は一覧そのものとみなす。
export const MAX_OTHER_LINKS = 4;
const STOP_SELECTOR = 'html, body, main, [role="main"]';

function guessScope(anchor) {
  let el = anchor;
  for (let depth = 0; el && depth <= MAX_DEPTH; depth += 1, el = el.parentElement) {
    if (el.matches(STOP_SELECTOR)) return null;
    if (el.matches(ITEM_SELECTOR) || CARD_CLASS.test(el.getAttribute('class') ?? '')) return el;
  }
  return null;
}

function tooBroad(scope, { keys, pageKey, keyOf }) {
  // サイトのメニューから項目が消えると、×と関係のない行き先まで見失う。
  if (scope.closest('nav, [role="navigation"]')) return true;
  if (scope.querySelector('main, [role="main"]')) return true;
  const others = new Set();
  for (const a of scope.querySelectorAll('a[href]')) {
    const key = keyOf(a.href);
    if (!key || key === pageKey || keys.has(key)) continue;
    others.add(key);
    if (others.size > MAX_OTHER_LINKS) return true;
  }
  return false;
}

export function hideScopeFor(anchor, { rule = null, ...judge }) {
  if (rule?.hide === false) return null;
  const fixed = rule?.scope ? anchor.closest(rule.scope) : null;
  if (fixed) return fixed;
  const scope = guessScope(anchor);
  return scope && !tooBroad(scope, judge) ? scope : null;
}
