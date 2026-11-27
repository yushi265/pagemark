import { describe, it, expect } from 'vitest';
import { normalizeUrl, historySearchText, isPrivateHost } from '../../extension/lib/url.js';

describe('normalizeUrl', () => {
  it('クエリとハッシュを無視する', () => {
    expect(normalizeUrl('https://example.com/a/b?x=1&y=2#top')).toBe('https://example.com/a/b');
  });

  it('host を小文字にそろえる', () => {
    expect(normalizeUrl('https://Example.COM/Path')).toBe('https://example.com/Path');
  });

  it('path の大文字小文字は区別する', () => {
    expect(normalizeUrl('https://example.com/A')).not.toBe(normalizeUrl('https://example.com/a'));
  });

  it('末尾スラッシュの有無を同じとみなす', () => {
    expect(normalizeUrl('https://example.com/docs/')).toBe(normalizeUrl('https://example.com/docs'));
    expect(normalizeUrl('https://example.com/docs//')).toBe('https://example.com/docs');
  });

  it('ルートは "/" にそろえる', () => {
    expect(normalizeUrl('https://example.com')).toBe('https://example.com/');
    expect(normalizeUrl('https://example.com/?q=1')).toBe('https://example.com/');
  });

  it('scheme は区別する', () => {
    expect(normalizeUrl('http://example.com/a')).not.toBe(normalizeUrl('https://example.com/a'));
  });

  it('既定ポートは省き、それ以外のポートは残す', () => {
    expect(normalizeUrl('https://example.com:443/a')).toBe('https://example.com/a');
    expect(normalizeUrl('http://localhost:8080/a')).toBe('http://localhost:8080/a');
  });

  it('http(s) 以外と不正な文字列は null', () => {
    expect(normalizeUrl('chrome://extensions')).toBeNull();
    expect(normalizeUrl('file:///C:/a.html')).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
    expect(normalizeUrl('')).toBeNull();
    expect(normalizeUrl(undefined)).toBeNull();
  });

  it('日本語 path はエンコード形で比べ、表記ゆれを吸収する', () => {
    expect(normalizeUrl('https://ja.wikipedia.org/wiki/東京')).toBe(
      normalizeUrl('https://ja.wikipedia.org/wiki/%E6%9D%B1%E4%BA%AC'),
    );
  });
});

describe('historySearchText', () => {
  it('scheme・クエリ・末尾スラッシュを除いた host+path を返す', () => {
    expect(historySearchText('https://example.com/a/b/?q=1#x')).toBe('example.com/a/b');
  });
});

describe('isPrivateHost', () => {
  it.each(['localhost', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.1.1', '[::1]', 'fd00::1', 'printer.local', 'printer.local.', 'localhost.', 'nas', 'router.home.arpa', 'fileserver.lan'])(
    '%s はプライベート',
    (h) => expect(isPrivateHost(h)).toBe(true),
  );
  it.each(['example.com', '8.8.8.8', '172.32.0.1', '2001:4860::8888'])('%s は公開', (h) => expect(isPrivateHost(h)).toBe(false));
});
