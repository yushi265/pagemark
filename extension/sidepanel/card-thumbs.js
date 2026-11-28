// img の loading="lazy" だけでは、src に渡す blob URL を作るために全件のサムネイルを先に IndexedDB から読むことになるので、
// カードが画面に近づくまで読むこと自体を遅らせる。
const CACHE_LIMIT = 300;
const PRELOAD_MARGIN = '400px 0px';

export function createCardThumbs({ db, fallbackUrl }) {
  const cache = new Map();
  const loading = new Map();
  const targets = new WeakMap();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const target = targets.get(entry.target);
        if (target) show(target);
      }
    },
    { rootMargin: PRELOAD_MARGIN },
  );

  // 星やタグを変えただけでも updatedAt は進むが、置き換えの読み込みや登録し直しでサムネイルが変わるのを取りこぼさないほうを選ぶ。
  const keyOf = (bm) => `${bm.id}:${bm.thumbKind}:${bm.updatedAt}`;

  function urlFor(bm, key) {
    if (cache.has(key)) {
      const url = cache.get(key);
      cache.delete(key);
      cache.set(key, url);
      return Promise.resolve(url);
    }
    if (!loading.has(key)) {
      const pending = db
        .getThumb(bm.id)
        .then((thumb) => {
          const url = thumb?.blob ? URL.createObjectURL(thumb.blob) : null;
          cache.set(key, url);
          evict();
          return url;
        })
        .finally(() => loading.delete(key));
      loading.set(key, pending);
    }
    return loading.get(key);
  }

  function liveKeys() {
    const keys = new Set();
    for (const img of document.querySelectorAll('img[data-thumb-key]')) keys.add(img.dataset.thumbKey);
    return keys;
  }

  // 画面に出ている画像の URL を解放すると絵が消えるので、出ていないものから古い順に捨てる。
  function evict() {
    if (cache.size <= CACHE_LIMIT) return;
    const live = liveKeys();
    for (const [key, url] of cache) {
      if (cache.size <= CACHE_LIMIT) break;
      if (live.has(key)) continue;
      if (url) URL.revokeObjectURL(url);
      cache.delete(key);
    }
  }

  function showFallback(img, bm) {
    img.className = 'icon';
    img.src = fallbackUrl(bm.url);
  }

  async function show({ img, bm }) {
    const key = img.dataset.thumbKey;
    if (!bm.thumbKind) return showFallback(img, bm);
    let url = null;
    try {
      url = await urlFor(bm, key);
    } catch {
      // 読めないサムネイルは一覧ページと同じく、サイトのアイコンで代わりにする。
    }
    if (!img.isConnected || img.dataset.thumbKey !== key) return;
    if (!url) return showFallback(img, bm);
    img.className = bm.thumbKind === 'favicon' ? 'icon' : 'cover';
    img.src = url;
  }

  return {
    // 描き直しのたびに前のカードを見張りから外す。外さないと、捨てたカードを observer が持ち続ける。
    reset() {
      observer.disconnect();
    },
    attach(card, img, bm) {
      img.dataset.thumbKey = keyOf(bm);
      targets.set(card, { img, bm });
      observer.observe(card);
    },
  };
}
