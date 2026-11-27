export function oembedEndpointForEmbed(src) {
  let url;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '');
  if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'm.youtube.com') {
    const m = url.pathname.match(/^\/embed\/([\w-]{6,})/);
    if (!m) return null;
    const watch = `https://www.youtube.com/watch?v=${m[1]}`;
    return `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`;
  }
  if (host === 'player.vimeo.com') {
    const m = url.pathname.match(/^\/video\/(\d+)/);
    if (!m) return null;
    return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(`https://vimeo.com/${m[1]}`)}`;
  }
  return null;
}

export function planThumbnail(info) {
  const steps = [];
  const seen = new Set();
  const push = (step, dedupeKey) => {
    if (dedupeKey) {
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
    }
    steps.push(step);
  };

  for (const url of info.posters ?? []) push({ type: 'image', source: 'video-poster', url }, `img:${url}`);
  for (const endpoint of info.oembedLinks ?? []) push({ type: 'oembed', source: 'oembed', endpoint }, `oe:${endpoint}`);
  for (const src of info.embeds ?? []) {
    const endpoint = oembedEndpointForEmbed(src);
    if (endpoint) push({ type: 'oembed', source: 'oembed', endpoint }, `oe:${endpoint}`);
  }
  if (info.ogVideo && info.ogImage) {
    push({ type: 'image', source: 'og-video-image', url: info.ogImage }, `img:${info.ogImage}`);
  }
  for (const frame of info.frames ?? []) push({ type: 'video-frame', source: 'video-frame', frame });
  if (info.ogImage) push({ type: 'image', source: 'og-image', url: info.ogImage }, `img:${info.ogImage}`);
  push({ type: 'screenshot', source: 'screenshot' });
  push({ type: 'favicon', source: 'favicon' });
  return steps;
}
