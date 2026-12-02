import test from 'node:test';
import assert from 'node:assert/strict';
import { galleryThumbnailUrl } from './src/state/permanentGallery.js';

test('thumbnail projection changes only the known Unsplash display variant', () => {
  const base = 'https://images.unsplash.com/photo-1470071459604-3b5ec3a7fe05?q=80&w=2560&auto=format&fit=crop';
  assert.equal(galleryThumbnailUrl(base), base.replace('w=2560', 'w=512'));
  for (const url of [
    base + '&s=signature', base + '#fragment', base + '\n', base + '\r\n', base.replace('https:', 'http:'),
    base.replace('images.unsplash.com', 'images.unsplash.com.evil.example'),
    base.replace('images.unsplash.com', 'other.example'), base.replace('w=2560', 'w=1024'),
    base.replace('q=80&w=2560', 'w=2560&q=80'), '/api/google-photos/media/example',
    '/fixtures/example.svg', '', 'not a URL'
  ]) assert.equal(galleryThumbnailUrl(url), url, url);
});

test('Wallhaven projection uses only matching full-path IDs and preserves ambiguous URLs', () => {
  for (const extension of ['jpg', 'png']) {
    const original = `https://w.wallhaven.cc/full/ab/wallhaven-abcdef.${extension}`;
    assert.equal(galleryThumbnailUrl(original), 'https://th.wallhaven.cc/lg/ab/abcdef.jpg');
    for (const unchanged of [
      original + '?token=secret', original + '#fragment', original + '\n',
      original.replace('/full/ab/', '/full/cd/'),
      original.replace('w.wallhaven.cc', 'w.wallhaven.cc.evil.example'),
      original.replace('https:', 'http:'), original.replace('abcdef', 'abcde'),
      original.replace('abcdef', 'ABCDEF'), original.replace(extension, 'gif')
    ]) assert.equal(galleryThumbnailUrl(unchanged), unchanged, unchanged);
  }
});
