import { describe, it, expect } from 'vitest';
import { assertFetchable } from '../../extension/lib/thumbnail.js';

describe('assertFetchable（ページ指定の画像 URL）', () => {
  it('公開ページから LAN 内の機器へは取りに行かない', () => {
    expect(() => assertFetchable('http://192.168.1.1/a.png', 'https://example.com/')).toThrow('private address');
    expect(() => assertFetchable('http://localhost:8080/a.png', 'https://example.com/')).toThrow('private address');
  });

  it('社内サイトなどプライベートなページからはプライベートな画像も許し、転送も追う', () => {
    expect(assertFetchable('http://10.0.0.5/a.png', 'http://intranet.local/page')).toEqual({ followRedirects: true });
  });

  it('公開ページの指定した URL は、転送先を検査できないので転送を追わない', () => {
    expect(assertFetchable('https://cdn.example/a.png', 'https://example.com/')).toEqual({ followRedirects: false });
  });

  it('公開画像と data URL は許し、それ以外のスキームは拒む', () => {
    expect(() => assertFetchable('https://cdn.example/a.png', 'https://example.com/')).not.toThrow();
    expect(() => assertFetchable('data:image/png;base64,AA', 'https://example.com/')).not.toThrow();
    expect(() => assertFetchable('file:///etc/passwd', 'https://example.com/')).toThrow();
  });
});
