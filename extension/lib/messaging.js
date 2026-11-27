export async function sendMessage(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res?.ok) {
    const err = new Error(res?.error ?? '拡張の内部でエラーが起きました');
    err.name = res?.name ?? 'Error';
    throw err;
  }
  return res.value;
}

export function notifyDataChanged() {
  return sendMessage({ type: 'dataChanged' }).catch(() => {});
}
