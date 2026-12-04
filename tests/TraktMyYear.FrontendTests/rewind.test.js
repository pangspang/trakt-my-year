const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');

const assets = resolve(__dirname, '..', '..', 'personal-rewind');

test('Personal Rewind series rows show episode counts independently of ratings', async t => {
  const series = JSON.parse(readFileSync(resolve(assets, 'data', '2025-series.json'), 'utf8'));
  series.titles.push(
    { title: 'One episode', episodesWatched: 1 },
    { title: 'Rated only', rating: 9, episodesWatched: 0 },
    { title: 'Legacy series' }
  );
  const files = {
    '/data/2025-series.json': series,
    '/data/2025-films.json': JSON.parse(readFileSync(resolve(assets, 'data', '2025-films.json'), 'utf8'))
  };
  const dom = new JSDOM(readFileSync(resolve(assets, 'index.html'), 'utf8'), {
    url: 'http://localhost:8765/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const { window } = dom;
  t.after(() => window.close());
  window.matchMedia = () => ({ matches: true });
  window.fetch = async path => {
    const pathname = new URL(path, window.location.href).pathname;
    const body = pathname === '/manifest.json'
      ? { files: Object.keys(files).map(name => name.slice(1)) }
      : files[pathname];
    assert.ok(body, `Unexpected request: ${pathname}`);
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  };
  window.eval(readFileSync(resolve(assets, 'js', 'data.js'), 'utf8'));
  window.eval(readFileSync(resolve(assets, 'js', 'app.js'), 'utf8'));
  const rows = () => [...window.document.querySelectorAll('#seriesList .row')];
  for (let attempt = 0; attempt < 400 && rows().length !== series.titles.length; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(rows().length, series.titles.length);
  const row = title => rows().find(node => node.querySelector('.t').textContent === title);
  for (const [title, expected] of [
    ['Cosmic Diner', '6 eps'],
    ['Lanterns', '4 eps'],
    ['One episode', '1 ep'],
    ['Rated only', '0 eps'],
    ['Legacy series', '\u2013 eps']
  ]) {
    assert.equal(row(title).querySelector('.episodes').textContent, expected, title);
  }
  assert.equal(row('Cosmic Diner').querySelector('.score').textContent, '8');
  assert.equal(row('Lanterns').querySelector('.score').textContent, '\u2013');
  assert.equal(row('Lanterns').querySelector('.episodes').getAttribute('aria-label'),
    '4 episodes watched in 2025, including rewatches');
  assert.equal(row('Legacy series').querySelector('.episodes').title, 'Episode count unavailable');
  assert.ok(window.document.querySelectorAll('#filmList .row').length > 0);
  assert.equal(window.document.querySelectorAll('#filmList .episodes').length, 0);

  const search = window.document.querySelector('#search');
  search.value = 'Lanterns';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelector('.episodes').textContent, '4 eps');
});
