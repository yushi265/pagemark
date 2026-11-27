import { describe, it, expect } from 'vitest';
import { planThumbnail, oembedEndpointForEmbed } from '../../extension/lib/thumbnail-plan.js';

const sources = (plan) => plan.map((s) => s.source);

describe('planThumbnail', () => {
  it('動画ページは poster → oEmbed → og:video の og:image → フレーム → og:image → スクショ → アイコンの順', () => {
    const plan = planThumbnail({
      posters: ['https://cdn.example/poster.jpg'],
      oembedLinks: ['https://example.com/oembed?url=x'],
      embeds: ['https://www.youtube.com/embed/abcdefghijk'],
      ogVideo: true,
      ogImage: 'https://cdn.example/og.jpg',
      frames: [{ dataUrl: 'data:image/webp;base64,AA', rect: null }],
    });
    expect(sources(plan)).toEqual([
      'video-poster',
      'oembed',
      'oembed',
      'og-video-image',
      'video-frame',
      'screenshot',
      'favicon',
    ]);
    expect(plan[2].endpoint).toBe(
      'https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk',
    );
  });

  it('動画のないページは og:image → スクショ → アイコン', () => {
    expect(sources(planThumbnail({ ogImage: 'https://cdn.example/og.jpg', frames: [] }))).toEqual([
      'og-image',
      'screenshot',
      'favicon',
    ]);
  });

  it('og:video がなければ og:image は動画扱いにしない（フレームのほうを先に試す）', () => {
    expect(
      sources(planThumbnail({ ogImage: 'https://cdn.example/og.jpg', frames: [{ dataUrl: 'data:,', rect: null }] })),
    ).toEqual(['video-frame', 'og-image', 'screenshot', 'favicon']);
  });

  it('何も取れなかったページでもスクショ → アイコンが残る', () => {
    expect(sources(planThumbnail({}))).toEqual(['screenshot', 'favicon']);
  });

  it('同じ画像 URL と同じ oEmbed は 1 回しか試さない', () => {
    const plan = planThumbnail({
      posters: ['https://cdn.example/a.jpg', 'https://cdn.example/a.jpg'],
      oembedLinks: ['https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk'],
      embeds: ['https://www.youtube.com/embed/abcdefghijk?autoplay=1'],
    });
    expect(sources(plan)).toEqual(['video-poster', 'oembed', 'screenshot', 'favicon']);
  });
});

describe('oembedEndpointForEmbed', () => {
  it('YouTube（nocookie 含む）と Vimeo の埋め込みを oEmbed に変換する', () => {
    expect(oembedEndpointForEmbed('https://www.youtube-nocookie.com/embed/abcdefghijk')).toContain('youtube.com/oembed');
    expect(oembedEndpointForEmbed('https://player.vimeo.com/video/123456')).toBe(
      'https://vimeo.com/api/oembed.json?url=https%3A%2F%2Fvimeo.com%2F123456',
    );
  });

  it('動画以外の iframe は対象外', () => {
    expect(oembedEndpointForEmbed('https://www.google.com/maps/embed?pb=1')).toBeNull();
    expect(oembedEndpointForEmbed('about:blank')).toBeNull();
  });
});
