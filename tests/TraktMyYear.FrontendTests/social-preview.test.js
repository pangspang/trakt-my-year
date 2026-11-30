const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');

const root = resolve(__dirname, '..', '..');
for (const [name, directory, url] of [
  ['Trakt My Year', resolve(root, 'src', 'TraktMyYear.Api', 'wwwroot'), 'https://example.com/'],
  ['Personal Rewind', resolve(root, 'personal-rewind'), 'https://example.com/nested/rewind/']
]) {
  test(`${name} serves a complete share card without JavaScript`, () => {
    const dom = new JSDOM(readFileSync(resolve(directory, 'index.html'), 'utf8')
      .replaceAll('{{PUBLIC_BASE_URL}}', url), { url });
    try {
      const meta = key => {
        const tags = dom.window.document.querySelectorAll(`meta[property="${key}"], meta[name="${key}"]`);
        assert.equal(tags.length, 1, key);
        const value = tags[0].getAttribute('content');
        assert.ok(value?.trim(), key);
        return value;
      };
      assert.equal(meta('og:type'), 'website');
      assert.equal(meta('og:site_name'), name);
      assert.ok(meta('description'));
      assert.ok(meta('og:title').startsWith(name));
      assert.equal(meta('twitter:card'), 'summary_large_image');
      for (const field of ['title', 'description', 'image', 'image:alt']) {
        assert.equal(meta(`twitter:${field}`), meta(`og:${field}`));
      }
      const image = new URL(meta('og:image'), url);
      assert.equal(image.href, new URL('social-preview.png', url).href);
      assert.equal(meta('og:image:type'), 'image/png');
      const png = readFileSync(resolve(directory, 'social-preview.png'));
      assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.equal(png.toString('ascii', 12, 16), 'IHDR');
      assert.equal(png.readUInt32BE(16), 1200);
      assert.equal(png.readUInt32BE(20), 630);
      assert.equal(Number(meta('og:image:width')), png.readUInt32BE(16));
      assert.equal(Number(meta('og:image:height')), png.readUInt32BE(20));
    } finally {
      dom.window.close();
    }
  });
}
