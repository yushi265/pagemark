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
