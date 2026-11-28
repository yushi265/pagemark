// manifest の content script は ES モジュールにできないので、×の一覧があるページでだけ本体をモジュールとして読み込む。
// ×が 1 件もない間はモジュールの読み込みも DOM の監視もせず、一覧が埋まるのを待つだけにする。
(() => {
  // lib/dismissed.js の DISMISSED_KEY と同じ名前（ここではモジュールを読めない）。
  const KEY = 'dismissed';
  let started = false;
  const hasAny = (v) => Boolean(v) && typeof v === 'object' && Object.keys(v).length > 0;
  function start() {
    if (started) return;
    started = true;
    chrome.storage.onChanged.removeListener(onChanged);
    // 固定の拡張 ID の URL で公開すると、どのサイトからでも読めるかどうかでこの拡張を入れていると分かってしまう。
    import(`chrome-extension://${chrome.runtime.dynamicId}/content/dim-links.js`).then((m) => m.start());
  }
  function onChanged(changes, area) {
    if (area === 'local' && hasAny(changes[KEY]?.newValue)) start();
  }
  chrome.storage.onChanged.addListener(onChanged);
  chrome.storage.local.get(KEY).then((stored) => {
    if (hasAny(stored[KEY])) start();
  });
})();
