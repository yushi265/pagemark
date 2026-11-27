import { normalizeUrl } from './url.js';

export const LINK_TIMEOUT_MS = 10_000;
export const LINK_FRESH_MS = 24 * 60 * 60 * 1000;
export const LINK_CONCURRENCY = 6;

export function classifyLinkResult({ originalUrl, status = null, finalUrl = null, redirected = false, error = null }) {
  if (error === 'timeout') return { state: 'timeout', status: null, location: null };
  if (error) return { state: 'unreachable', status: null, location: null };
  if (status === 404 || status === 410) return { state: 'not_found', status, location: null };
  if (status >= 500) return { state: 'server_error', status, location: null };
  if (status >= 400) return { state: 'client_error', status, location: null };
  if (redirected && finalUrl && normalizeUrl(finalUrl) !== normalizeUrl(originalUrl)) {
    return { state: 'redirect', status, location: finalUrl };
  }
  return { state: 'ok', status, location: null };
}

export function isFresh(check, now = Date.now()) {
  return Boolean(check && typeof check.checkedAt === 'number' && now - check.checkedAt < LINK_FRESH_MS && check.checkedAt <= now);
}

export async function checkLink(url, { timeoutMs = LINK_TIMEOUT_MS, fetchImpl = fetch, now = () => Date.now() } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const init = { redirect: 'follow', credentials: 'omit', cache: 'no-store', signal: controller.signal };
  let method = 'HEAD';
  try {
    let res = null;
    try {
      res = await fetchImpl(url, { ...init, method: 'HEAD' });
    } catch (e) {
      if (controller.signal.aborted) throw e;
    }
    // HEAD を拒否・誤応答するサーバーが多いので、成功以外は GET で確かめ直す。
    if (!res || !res.ok) {
      const head = res;
      method = 'GET';
      try {
        res = await fetchImpl(url, { ...init, method: 'GET' });
        res.body?.cancel().catch(() => {});
      } catch (e) {
        // GET だけ切断するサーバーで、HEAD で得た 404 や 5xx を「つながらない」に塗り替えない。
        if (controller.signal.aborted || !head) throw e;
        method = 'HEAD';
        res = head;
      }
    }
    return {
      ...classifyLinkResult({ originalUrl: url, status: res.status, finalUrl: res.url, redirected: res.redirected }),
      method,
      checkedAt: now(),
    };
  } catch {
    const error = controller.signal.aborted ? 'timeout' : 'network';
    return { ...classifyLinkResult({ originalUrl: url, error }), method, checkedAt: now() };
  } finally {
    clearTimeout(timer);
  }
}

function hostOrRaw(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url ?? '');
  }
}

export function linkStatusLabel(check) {
  if (!check) return { cls: 'unknown', text: '未確認', title: 'リンクはまだ確認していません' };
  const when = check.checkedAt ? new Date(check.checkedAt).toLocaleString('ja-JP') : '';
  const suffix = when ? `（${when} 確認）` : '';
  switch (check.state) {
    case 'pending':
      return { cls: 'pending', text: '確認中…', title: 'リンクを確認しています' };
    case 'ok':
      return { cls: 'ok', text: 'OK', title: `正常に開けます${suffix}` };
    case 'redirect': {
      const host = hostOrRaw(check.location);
      return { cls: 'redirect', text: `転送 → ${host}`, title: `転送先: ${check.location}${suffix}` };
    }
    case 'not_found':
      return { cls: 'not_found', text: `リンク切れ ${check.status}`, title: `ページがありません (${check.status})${suffix}` };
    case 'server_error':
      return { cls: 'server_error', text: `サーバーエラー ${check.status}`, title: `サーバーエラー (${check.status})${suffix}` };
    case 'client_error':
      return { cls: 'client_error', text: `エラー ${check.status}`, title: `HTTP ${check.status}${suffix}` };
    case 'unreachable':
      return { cls: 'unreachable', text: 'つながらない', title: `接続できませんでした${suffix}` };
    case 'timeout':
      return { cls: 'timeout', text: '時間切れ', title: `10 秒以内に応答がありませんでした${suffix}` };
    default:
      return { cls: 'unknown', text: '未確認', title: '' };
  }
}
