// chrome.scripting.executeScript の func としてページ内で実行されるため、外側の変数や import を参照しない。
export function extractPageInfo(maxChars) {
  const abs = (u) => {
    if (!u) return null;
    try {
      const url = new URL(u, document.baseURI);
      return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'data:' ? url.href : null;
    } catch {
      return null;
    }
  };
  const meta = (names) => {
    for (const n of names) {
      const el = document.querySelector(`meta[property="${n}"], meta[name="${n}"]`);
      const v = el?.getAttribute('content')?.trim();
      if (v) return v;
    }
    return null;
  };

  const ogImage = abs(meta(['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src']));
  const ogVideo = Boolean(meta(['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player']));
  const siteName = meta(['og:site_name', 'application-name']);
  const oembedLinks = [...document.querySelectorAll('link[type="application/json+oembed"]')]
    .map((l) => abs(l.getAttribute('href')))
    .filter(Boolean);
  const embeds = [...document.querySelectorAll('iframe[src]')]
    .map((f) => abs(f.getAttribute('src')))
    .filter(Boolean)
    .slice(0, 20);

  // 自動再生・無音・ループで操作部品のない動画は背景演出なので、ページの内容を表す画像として扱わない。
  const videos = [...document.querySelectorAll('video')].filter((v) => !(v.autoplay && v.muted && v.loop && !v.controls));
  const posters = videos.map((v) => abs(v.getAttribute('poster'))).filter(Boolean);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const frames = [];
  const candidates = videos
    .filter((v) => v.readyState >= 2 && v.videoWidth > 0 && (!v.paused || v.currentTime > 0))
    .map((v) => ({ v, rect: v.getBoundingClientRect() }))
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)
    .slice(0, 2);
  for (const { v, rect } of candidates) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(vw, rect.right);
    const bottom = Math.min(vh, rect.bottom);
    const visibleRect = right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
    try {
      const scale = Math.min(1, 960 / v.videoWidth);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      frames.push({ dataUrl: canvas.toDataURL('image/webp', 0.85), rect: visibleRect });
    } catch {
      // 汚染された canvas は読み出せないため、見えている範囲を画面キャプチャから切り抜く。
      if (visibleRect) frames.push({ dataUrl: null, rect: visibleRect });
    }
  }

  let text = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);

  return {
    url: location.href,
    title: document.title || meta(['og:title']) || '',
    siteName,
    ogImage,
    ogVideo,
    oembedLinks,
    embeds,
    posters,
    frames,
    viewport: { width: vw, height: vh },
    text,
  };
}
