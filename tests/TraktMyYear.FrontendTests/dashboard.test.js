const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');

const assets = resolve(__dirname, '..', '..', 'src', 'TraktMyYear.Api', 'wwwroot');
const html = readFileSync(resolve(assets, 'index.html'), 'utf8');
const script = readFileSync(resolve(assets, 'app.js'), 'utf8');
const year = new Date().getFullYear();
const generatedAt = `${year}-06-01T12:00:00Z`;
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' }
});

function items(type, count) {
  return Array.from({ length: count }, (_, index) => ({
    traktId: index + 1,
    title: `${type} ${String(index + 1).padStart(4, '0')}`,
    personalRating: index % 10 + 1,
    watchedAt: index % 3 ? generatedAt : null,
    ratedAt: index % 2 ? generatedAt : null,
    traktUrl: `https://trakt.tv/${type}s/${index + 1}`
  }));
}

async function until(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Dashboard did not reach the expected state.');
}

function harness(t, { movieCount = 243, showCount = 101, override, autoLoad = true } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost:5000/', runScripts: 'outside-only' });
  const window = dom.window;
  const requests = [], downloads = [];
  const data = { movie: items('movie', movieCount), show: items('show', showCount) };
  const $ = selector => window.document.querySelector(selector);
  let account = 'synthetic-account';
  const page = (url, timestamp = generatedAt) => {
    const type = url.pathname.endsWith('/movies') ? 'movie' : 'show';
    const list = [...data[type]];
    if (url.searchParams.get('sort') === 'rating') {
      list.sort((a, b) => b.personalRating - a.personalRating || a.title.localeCompare(b.title));
    }
    const number = Number(url.searchParams.get('page'));
    return {
      year: Number(/year-reviews\/(\d+)/.exec(url.pathname)[1]),
      generatedAt: timestamp, totalCount: list.length, page: number, pageSize: 100,
      items: list.slice((number - 1) * 100, number * 100)
    };
  };
  const overview = () => ({
    year, generatedAt, movieCount, showCount,
    watchedTitleCount: Object.values(data).flat().filter(item => item.watchedAt).length,
    ratedTitleCount: Object.values(data).flat().filter(item => item.ratedAt).length
  });
  window.fetch = async (path, options = {}) => {
    const url = new URL(path, 'http://localhost:5000');
    requests.push({ url, options });
    const intercepted = await override?.({ url, options, page, overview });
    if (intercepted) return intercepted;
    if (url.pathname.endsWith('/auth/status')) return json({ connected: true, account });
    if (url.pathname.endsWith('/auth/csrf')) return json({ requestToken: 'synthetic-csrf' });
    if (url.pathname.endsWith('/movies') || url.pathname.endsWith('/shows')) return json(page(url));
    if (url.pathname.endsWith('/top')) {
      const type = url.pathname.includes('/movie/') ? 'movie' : 'show';
      return json({ items: data[type].slice(0, 10) });
    }
    if (url.pathname.endsWith('/export.csv') || url.pathname.endsWith('/export.json')) {
      const type = url.pathname.includes('/movie/') ? 'movie' : 'show';
      const rewind = url.pathname.endsWith('.json');
      const extension = rewind ? 'json' : type === 'show' ? 'zip' : 'csv';
      return new Response(rewind ? JSON.stringify(data[type]) : 'synthetic export', {
        headers: {
          'Content-Type': rewind ? 'application/json' : extension === 'zip' ? 'application/zip' : 'text/csv',
          'Content-Disposition': `attachment; filename="year-${year}-${type}.${extension}"`
        }
      });
    }
    if (url.pathname.endsWith('/refresh') || /\/year-reviews\/\d+$/.test(url.pathname)) {
      return json({ ...overview(), year: Number(/year-reviews\/(\d+)/.exec(url.pathname)[1]) });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  window.URL.createObjectURL = () => 'blob:synthetic-download';
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.confirm = () => true;
  window.eval(script);
  t.after(() => window.close());
  const load = async () => {
    await until(() => !$('#loadYear').disabled);
    $('#yearForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
  };
  if (autoLoad) void load();
  return {
    window, $, requests, downloads, data, load,
    setAccount: value => { account = value; },
    rows: () => [...window.document.querySelectorAll('#titleTable tbody tr')],
    loaded: (type, count) => until(() =>
      $('#collectionTitle').textContent === (type === 'movie' ? 'Movies' : 'Shows')
      && $('#collectionPanel').getAttribute('aria-busy') === 'false'
      && $('#watchedCount').textContent !== '—'
      && $('#retry').hidden
      && window.document.querySelectorAll('#titleTable tbody tr').length === count)
  };
}

test('connecting and returning to the page never retrieves a year until submitted', async t => {
  const h = harness(t, { autoLoad: false });
  await until(() => !h.$('#loadYear').disabled);
  h.$('#year').value = String(year - 1);
  h.$('#showTab').click();
  await h.window.checkConnection();
  assert.equal(h.$('#year').value, String(year - 1));
  assert.equal(h.requests.filter(r => r.url.pathname.includes('/year-reviews/')).length, 0);
  assert.ok([...h.window.document.querySelectorAll('[data-export-format]')].every(button => button.disabled));
  await h.load();
  await h.loaded('show', 101);
});

test('metadata selection stays with the loaded review across tabs, refresh and exports', async t => {
  const h = harness(t, { autoLoad: false });
  h.$('#includeShowMetadata').checked = false;
  await h.load();
  await h.loaded('movie', 243);
  h.$('#includeShowMetadata').checked = true;
  h.$('#showTab').click();
  await h.loaded('show', 101);
  h.$('#refresh').click();
  await until(() => h.requests.some(r => r.url.pathname.endsWith('/refresh')) && !h.$('#refresh').disabled);
  await h.loaded('show', 101);
  h.$('[data-export-format="rewind"]').click();
  await until(() => h.downloads.length === 1);
  for (const request of h.requests.filter(r => r.url.pathname.includes('/year-reviews/'))) {
    assert.equal(request.url.searchParams.get('includeShowMetadata'), 'false');
  }
});

test('retrieval shows a throbber and a visible actionable error without enabling more requests', async t => {
  let finish;
  const h = harness(t, { autoLoad: false, override: ({ url }) => {
    if (/\/year-reviews\/\d+$/.test(url.pathname)) return new Promise(resolve => { finish = resolve; });
  } });
  await h.load();
  await until(() => finish);
  assert.equal(h.$('#activityStatus').hidden, false);
  assert.match(h.$('#activityMessage').textContent, /Retrieving/);
  finish(json({}, 429));
  await until(() => !h.$('#globalError').hidden && h.$('#activityStatus').hidden);
  assert.match(h.$('#globalError').textContent, /Trakt.*limiting.*Wait.*uncheck/);
  assert.doesNotMatch(h.$('#tableContainer').textContent, /Loading/);
  assert.ok(h.$('#globalError').compareDocumentPosition(h.$('#tableContainer')) & h.window.Node.DOCUMENT_POSITION_FOLLOWING);
  h.$('#showTab').click();
  assert.ok([...h.window.document.querySelectorAll('[data-export-format]')].every(button => button.disabled));
  assert.equal(h.requests.filter(r => r.url.pathname.includes('/year-reviews/')).length, 1);
});

test('loads full collections across page boundaries after submitting the year', async t => {
  for (const count of [0, 1, 100, 101, 243, 1000]) {
    await t.test(`${count} titles`, async t => {
      const h = harness(t, { movieCount: count });
      await h.loaded('movie', count);
      assert.equal(h.rows().length, count);
      assert.equal(new Set(h.rows().map(row => row.cells[0].textContent)).size, count);
      assert.deepEqual(h.requests.filter(r => r.url.pathname.endsWith('/movies')).map(r => r.url.searchParams.get('page')),
        Array.from({ length: Math.max(1, Math.ceil(count / 100)) }, (_, i) => String(i + 1)));
    });
  }
});

test('retrying a failed later page keeps the first batch and never displays HTML', async t => {
  let failed = false;
  const h = harness(t, { override: ({ url }) => {
    if (url.pathname.endsWith('/movies') && url.searchParams.get('page') === '2' && !failed) {
      failed = true;
      return new Response('<html><body><h1>Bad gateway</h1></body></html>', {
        status: 502, headers: { 'Content-Type': 'text/html' }
      });
    }
  } });
  await until(() => !h.$('#retry').hidden);
  assert.equal(h.rows().length, 100);
  assert.match(h.$('#collectionStatus').textContent, /Incomplete/);
  assert.doesNotMatch(h.$('#collectionError').textContent, /<|Bad gateway/);
  h.$('#retry').click();
  await h.loaded('movie', 243);
  assert.equal(h.rows().length, 243);
  assert.equal(h.requests.filter(r => r.url.pathname.endsWith('/movies') && r.url.searchParams.get('page') === '1').length, 1);
});

test('tabs restore their own rows, rating sorts and collection-only metrics', async t => {
  const h = harness(t);
  await h.loaded('movie', 243);
  const movieTitles = h.rows().map(row => row.cells[0].textContent);
  assert.equal(h.$('#page-title').textContent, `${year}, watched.`);
  assert.equal(h.$('#listMeta').hidden, true);
  assert.equal(h.$('#collectionStatus').textContent, '');
  h.$('#showTab').click();
  await h.loaded('show', 101);
  assert.equal(h.rows().length, 101);
  assert.equal(h.$('#watchedCount').textContent, String(h.data.show.filter(item => item.watchedAt).length));
  assert.equal(h.$('#ratedCount').textContent, String(h.data.show.filter(item => item.ratedAt).length));
  h.$('#movieTab').click();
  assert.deepEqual(h.rows().map(row => row.cells[0].textContent), movieTitles);
  assert.equal(h.$('#watchedCount').textContent, String(h.data.movie.filter(item => item.watchedAt).length));
  for (const request of h.requests.filter(r => /\/(movies|shows)$/.test(r.url.pathname))) {
    assert.equal(request.url.searchParams.get('sort'), 'rating');
    assert.equal(request.url.searchParams.get('direction'), 'desc');
  }
});

test('shows display episode counts for rated and unrated titles without changing movie columns', async t => {
  const examples = [
    { personalRating: 8, ratedAt: generatedAt, episodesWatched: 12, watchedAt: generatedAt },
    { personalRating: null, ratedAt: null, episodesWatched: 3, watchedAt: generatedAt },
    { personalRating: 9, ratedAt: generatedAt, episodesWatched: 0, watchedAt: null },
    { personalRating: null, ratedAt: null, episodesWatched: null, watchedAt: null }
  ];
  const h = harness(t, { movieCount: 1, showCount: examples.length, override: ({ url, page }) => {
    if (!url.pathname.endsWith('/shows')) return;
    const result = page(url);
    result.items = result.items.map((item, index) => ({ ...item, ...examples[index] }));
    return json(result);
  } });
  const headers = () => [...h.window.document.querySelectorAll('#titleTable th')].map(cell => cell.textContent);
  await h.loaded('movie', 1);
  assert.deepEqual(headers(), ['Title', 'Rating', 'Watched']);
  assert.equal(h.rows()[0].cells.length, 3);

  h.$('#showTab').click();
  await h.loaded('show', examples.length);
  assert.deepEqual(headers(), ['Title', 'Rating', 'Episodes watched', 'Watched']);
  assert.deepEqual(h.rows().map(row => row.cells[1].textContent), ['8', '—', '9', '—']);
  assert.deepEqual(h.rows().map(row => row.cells[2].textContent), ['12', '3', '0', '—']);
  assert.equal(h.rows()[2].cells[3].textContent, '—');
  assert.equal(h.$('#watchedCount').textContent, String(h.rows().filter(row => row.cells[3].textContent !== '—').length));
  assert.equal(h.$('#ratedCount').textContent, String(h.rows().filter(row => row.cells[1].textContent !== '—').length));

  h.$('#movieTab').click();
  assert.deepEqual(headers(), ['Title', 'Rating', 'Watched']);
  h.$('#showTab').click();
  assert.deepEqual(h.rows().map(row => row.cells[2].textContent), ['12', '3', '0', '—']);
});

test('a snapshot change makes retry restart from page one', async t => {
  let restarted = false;
  const newTimestamp = `${year}-06-02T12:00:00Z`;
  const h = harness(t, { override: ({ url, page }) => {
    if (!url.pathname.endsWith('/movies')) return;
    if (url.searchParams.get('page') === '2') restarted = true;
    return json(page(url, restarted ? newTimestamp : generatedAt));
  } });
  await until(() => !h.$('#retry').hidden);
  assert.match(h.$('#collectionError').textContent, /changed/);
  h.$('#retry').click();
  await h.loaded('movie', 243);
  assert.equal(h.rows().length, 243);
  assert.equal(h.$('#dataLoaded').dateTime, newTimestamp);
  assert.equal(h.$('#dataLoaded').textContent, new h.window.Date(newTimestamp).toLocaleString());
  assert.equal(h.requests.filter(r => r.url.pathname.endsWith('/movies') && r.url.searchParams.get('page') === '1').length, 2);
});

test('an obsolete sort response cannot overwrite the new collection', async t => {
  let resolveOld, oldPage;
  const h = harness(t, { override: ({ url, page }) => {
    if (url.pathname.endsWith('/movies') && url.searchParams.get('sort') === 'rating' && !resolveOld) {
      oldPage = page(url);
      oldPage.items[0] = { ...oldPage.items[0], title: 'OBSOLETE RESULT' };
      return new Promise(resolve => { resolveOld = resolve; });
    }
  } });
  await until(() => resolveOld);
  h.$('#movieSort').value = 'title,asc';
  h.$('#movieSort').dispatchEvent(new h.window.Event('change'));
  await h.loaded('movie', 243);
  resolveOld(json(oldPage));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.rows().length, 243);
  assert.doesNotMatch(h.$('#tableContainer').textContent, /OBSOLETE RESULT/);
  h.$('#showTab').click();
  await h.loaded('show', 101);
  assert.equal(h.$('#showSort').value, 'rating,desc');
});

test('four downloads use fixed targets and the loaded year, including Simkl ZIP', async t => {
  const h = harness(t);
  await h.loaded('movie', 243);
  h.$('#showTab').click();
  await h.loaded('show', 101);
  h.$('#year').value = String(year - 1);
  const buttons = [...h.window.document.querySelectorAll('[data-export-format]')];
  for (const button of buttons) {
    const previous = h.downloads.length;
    button.click();
    await until(() => h.downloads.length > previous && !button.disabled);
  }
  assert.deepEqual(h.downloads, [
    `year-${year}-movie.csv`, `year-${year}-show.zip`,
    `year-${year}-movie.json`, `year-${year}-show.json`
  ]);
  for (const request of h.requests.filter(r => r.url.pathname.includes('/export.'))) {
    assert.match(request.url.pathname, new RegExp(`/year-reviews/${year}/`));
    if (request.url.pathname.endsWith('.csv')) assert.equal(request.url.searchParams.get('format'), 'simkl');
  }
});

test('HTML download responses are readable failures, never saved files', async t => {
  const h = harness(t, { override: ({ url }) => {
    if (url.pathname.endsWith('/export.json')) {
      return new Response('<html><body>Proxy error</body></html>', { status: 503, headers: { 'Content-Type': 'text/html' } });
    }
  } });
  await h.loaded('movie', 243);
  h.$('[data-export-format="rewind"]').click();
  await until(() => h.$('#downloadStatus').textContent.startsWith('Download failed:'));
  assert.equal(h.downloads.length, 0);
  assert.match(h.$('#downloadStatus').textContent, /503/);
  assert.doesNotMatch(h.$('#downloadStatus').textContent, /<|Proxy error/);
});

test('connection errors do not expose HTML, including HTML inside problem details', async t => {
  for (const response of [
    () => new Response('<html>Server trace</html>', { status: 404, headers: { 'Content-Type': 'text/html' } }),
    () => json({ detail: '<h1>Server trace</h1>' }, 502),
    () => new Response('<html>Server trace</html>', { status: 502, headers: { 'Content-Type': 'application/json' } })
  ]) {
    await t.test('readable connection error', async t => {
      const h = harness(t, { autoLoad: false, override: ({ url }) => url.pathname.endsWith('/auth/status') ? response() : undefined });
      await until(() => !h.$('#connect').hidden);
      assert.doesNotMatch(h.$('#connection').textContent, /<|Server trace/);
      assert.match(h.$('#connection').textContent, /server|endpoint/);
    });
  }
});

test('session expiry clears rows, top-list contents and downloads', async t => {
  let expired = false;
  const h = harness(t, { override: ({ url }) => expired && url.pathname.endsWith('/movies') ? json({ title: 'Authentication is required.' }, 401) : undefined });
  await h.loaded('movie', 243);
  h.$('#topTitles').click();
  await until(() => h.$('#topDialog').open);
  expired = true;
  h.$('#movieSort').value = 'title,asc';
  h.$('#movieSort').dispatchEvent(new h.window.Event('change'));
  await until(() => !h.$('#connect').hidden);
  assert.equal(h.rows().length, 0);
  assert.equal(h.$('#topContent').textContent, '');
  assert.equal(h.$('#topDialog').open, false);
  assert.equal(h.$('#watchedCount').textContent, '—');
  assert.equal(h.$('#loadYear').disabled, true);
  assert.ok([...h.window.document.querySelectorAll('[data-export-format]')].every(button => button.disabled));
});

test('failed refresh retains rows and marks them as previous data across tabs', async t => {
  const h = harness(t, { override: ({ url, options }) => {
    if (url.pathname.endsWith('/refresh')) {
      assert.equal(options.headers['X-CSRF-TOKEN'], 'synthetic-csrf');
      return json({ detail: 'Trakt is temporarily limiting requests.' }, 429);
    }
  } });
  await h.loaded('movie', 243);
  h.$('#showTab').click();
  await h.loaded('show', 101);
  h.$('#movieTab').click();
  h.$('#refresh').click();
  await until(() => h.$('#collectionStatus').textContent.includes('Refresh failed'));
  assert.equal(h.rows().length, 243);
  assert.match(h.$('#globalError').textContent, /temporarily limiting/);
  h.$('#showTab').click();
  assert.equal(h.rows().length, 101);
  assert.match(h.$('#collectionStatus').textContent, /previous data/);
});

test('duplicate titles within one page are rejected and a clean retry succeeds', async t => {
  let corrupt = true;
  const h = harness(t, { override: ({ url, page }) => {
    if (corrupt && url.pathname.endsWith('/movies')) {
      corrupt = false;
      const result = page(url);
      result.items[1] = { ...result.items[1], traktId: result.items[0].traktId };
      return json(result);
    }
  } });
  await until(() => !h.$('#retry').hidden);
  assert.equal(h.rows().length, 0);
  assert.match(h.$('#collectionError').textContent, /duplicate/);
  h.$('#retry').click();
  await h.loaded('movie', 243);
  assert.equal(h.rows().length, 243);
});

test('successful refresh replaces both cached collections and restores paging controls', async t => {
  const h = harness(t);
  await h.loaded('movie', 243);
  h.$('#showTab').click();
  await h.loaded('show', 101);
  h.$('#refresh').click();
  await until(() => h.requests.some(r => r.url.pathname.endsWith('/refresh')) && !h.$('#refresh').disabled);
  await h.loaded('show', 101);
  h.$('#movieTab').click();
  await h.loaded('movie', 243);
  assert.equal(h.rows().length, 243);
  assert.equal(h.requests.filter(r => r.url.pathname.endsWith('/movies') && r.url.searchParams.get('page') === '1').length, 2);
});

test('changing year during a download keeps the captured file scope and re-enables buttons', async t => {
  let finishDownload;
  const h = harness(t, { override: ({ url }) => {
    if (url.pathname.endsWith('/export.json')) {
      return new Promise(resolve => { finishDownload = resolve; });
    }
  } });
  await h.loaded('movie', 243);
  h.$('[data-export-format="rewind"]').click();
  await until(() => finishDownload);
  h.$('#year').value = String(year - 1);
  h.$('#yearForm').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
  await until(() => h.requests.some(r => r.url.pathname === `/api/v1/year-reviews/${year - 1}`));
  await h.loaded('movie', 243);
  assert.equal(h.$('#page-title').textContent, `${year - 1}, watched.`);
  finishDownload(new Response('[]', {
    headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="captured-${year}.json"` }
  }));
  await until(() => h.downloads.length === 1 && !h.$('[data-export-format="rewind"]').disabled);
  assert.equal(h.downloads[0], `captured-${year}.json`);
});

test('switching accounts discards cached rows from the previous account', async t => {
  const h = harness(t);
  await h.loaded('movie', 243);
  h.$('#showTab').click();
  await h.loaded('show', 101);
  h.setAccount('second-synthetic-account');
  for (const item of Object.values(h.data).flat()) item.title = `SECOND ${item.title}`;
  await h.window.checkConnection();
  await h.load();
  await h.loaded('show', 101);
  assert.ok(h.rows().every(row => row.cells[0].textContent.startsWith('SECOND')));
  h.$('#movieTab').click();
  await h.loaded('movie', 243);
  assert.ok(h.rows().every(row => row.cells[0].textContent.startsWith('SECOND')));
});

test('an old session response cannot expire a reconnected session for the same account', async t => {
  let finishOldRequest;
  const h = harness(t, { override: ({ url }) => {
    if (url.pathname.endsWith('/top')) return new Promise(resolve => { finishOldRequest = resolve; });
  } });
  await h.loaded('movie', 243);
  h.$('#topTitles').click();
  await until(() => finishOldRequest);
  h.window.clearPrivateData();
  await h.window.checkConnection();
  await h.load();
  await h.loaded('movie', 243);
  finishOldRequest(json({ title: 'Old session expired.' }, 401));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.$('#connect').hidden, true);
  assert.equal(h.rows().length, 243);
});

test('an invalid refresh response is an explicit failure and preserves the previous list', async t => {
  const h = harness(t, { override: ({ url }) => url.pathname.endsWith('/refresh') ? json({ year }) : undefined });
  await h.loaded('movie', 243);
  h.$('#refresh').click();
  await until(() => !h.$('#globalError').hidden);
  assert.match(h.$('#globalError').textContent, /invalid year overview/);
  assert.equal(h.rows().length, 243);
  assert.match(h.$('#collectionStatus').textContent, /previous data/);
});
