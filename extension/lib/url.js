const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:']);

export function normalizeUrl(input) {
  if (typeof input !== 'string' || input === '') return null;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol)) return null;
  let path = url.pathname.replace(/\/+$/, '');
  if (path === '') path = '/';
  return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

export function isSupportedUrl(input) {
  return normalizeUrl(input) !== null;
}

export function hostnameOf(input) {
  try {
    return new URL(input).hostname;
  } catch {
    return '';
  }
}

// 完全な URL を text に渡さないのは、history.search が語単位で照合するためスキームやクエリまで含めると候補が漏れるから。
export function historySearchText(input) {
  try {
    const url = new URL(input);
    return decodeURIComponentSafe(`${url.hostname}${url.pathname}`).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function isPrivateHost(hostname) {
  // 末尾のルートドット（"intranet.local."）は同じホストを指すので、付いたままだと接尾辞の判定をすり抜ける。
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // 単一ラベル（"nas" など）や home.arpa・lan は LAN 内の名前解決に使われる名前空間なので、名前だけで内部とみなす。
  if (!h.includes('.') && !h.includes(':')) return true;
  if (h === 'home.arpa' || h.endsWith('.home.arpa') || h.endsWith('.lan') || h.endsWith('.intranet') || h.endsWith('.corp')) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) {
    return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  }
  return false;
}
