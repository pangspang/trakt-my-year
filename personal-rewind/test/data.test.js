const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Data = require('../js/data.js');

const dataDir = path.join(__dirname, '..', 'data');
const load = name => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));
const valid = (overrides = {}) => ({
  format: 'personal-rewind', schemaVersion: 1, year: 2026, mediaType: 'film', timeZone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z', titles: [{ traktId: 1, title: 'A', rating: 8 }], ...overrides
});

test('accepts every bundled mock file', () => {
  for (const name of fs.readdirSync(dataDir)) {
    const result = Data.validateFile(load(name), name);
    assert.equal(result.ok, true, name);
    assert.equal(result.skipped, 0, name);
  }
});

test('rejects malformed structure with clear errors', () => {
  assert.match(Data.validateFile([], 'x.json').error, /not a Personal Rewind export/);
  assert.match(Data.validateFile(valid({ format: 'other' }), 'x.json').error, /unknown format/);
  assert.match(Data.validateFile(valid({ schemaVersion: 2 }), 'x.json').error, /unsupported schema version 2/);
  assert.match(Data.validateFile(valid({ year: 'abc' }), 'x.json').error, /invalid year/);
  assert.match(Data.validateFile(valid({ mediaType: 'movie' }), 'x.json').error, /mediaType/);
  assert.match(Data.validateFile(valid({ titles: {} }), 'x.json').error, /titles/);
});

test('handles nulls, skips invalid entries and sanitizes urls', () => {
  const result = Data.validateFile(valid({
    timeZone: 'Not/AZone',
    titles: [
      { traktId: 1, title: 'Plain', year: null, watchedAt: null, ratedAt: null, rating: null, posterUrl: null, traktUrl: null, overview: null },
      { traktId: 2, title: 'Unsafe', posterUrl: 'javascript:alert(1)', traktUrl: 'data:text/html,x', rating: 99, watchedAt: 'garbage' },
      { traktId: 3, title: '   ' },
      'nonsense'
    ]
  }), 'x.json');
  assert.equal(result.ok, true);
  assert.equal(result.skipped, 2);
  assert.equal(result.file.timeZone, 'UTC');
  const [plain, unsafe] = result.file.titles;
  assert.equal(plain.rating, null);
  assert.equal(unsafe.posterUrl, null);
  assert.equal(unsafe.traktUrl, null);
  assert.equal(unsafe.rating, null);
  assert.equal(unsafe.watchedAt, null);
});

test('preserves nonnegative episode watch counts only for series', () => {
  const series = Data.validateFile(valid({
    mediaType: 'series',
    titles: [
      { traktId: 1, title: 'Rewatched', episodesWatched: 4 },
      { traktId: 2, title: 'Rated only', episodesWatched: 0 },
      { traktId: 3, title: 'Invalid count', episodesWatched: -1 }
    ]
  }), 'series.json').file.titles;
  assert.deepEqual(series.map(title => title.episodesWatched), [4, 0, null]);
  const film = Data.validateFile(valid({
    titles: [{ traktId: 4, title: 'Film', episodesWatched: 3 }]
  }), 'film.json').file.titles[0];
  assert.equal(film.episodesWatched, null);
});

test('2025 series sample shows episode counts for both rated and unrated titles', () => {
  const file = Data.validateFile(load('2025-series.json'), '2025-series.json').file;
  const rated = file.titles.find(title => title.rating !== null);
  const unrated = file.titles.find(title => title.rating === null);

  assert.ok(rated.episodesWatched > 0);
  assert.ok(unrated.episodesWatched > 0);
});

test('groups multiple years and reports duplicates instead of double counting', () => {
  const files = [
    Data.validateFile(load('2026-films.json'), 'a').file,
    Data.validateFile(load('2026-series.json'), 'b').file,
    Data.validateFile(load('2025-films.json'), 'c').file,
    Data.validateFile(load('2026-films.json'), 'copy').file
  ];
  const library = Data.buildLibrary(files);
  assert.deepEqual(library.years.map(y => y.year), [2026, 2025]);
  assert.equal(library.years[0].titles.length, files[0].titles.length + files[1].titles.length);
  assert.equal(library.conflicts.length, 1);
  assert.equal(library.conflicts[0].ignored, 'copy');
  assert.equal(library.conflicts[0].kept, 'a');
});

test('filters by media type and search text', () => {
  const films = Data.validateFile(load('2026-films.json'), 'f').file.titles;
  const series = Data.validateFile(load('2026-series.json'), 's').file.titles;
  const all = films.concat(series);
  assert.equal(Data.filterTitles(all, 'film', '').length, films.length);
  assert.equal(Data.filterTitles(all, 'series', '').length, series.length);
  assert.equal(Data.filterTitles(all, 'all', 'neon').length, 1);
  assert.equal(Data.filterTitles(all, 'series', 'neon').length, 0);
});

test('sorts deterministically with missing values last', () => {
  const titles = Data.validateFile(valid({ titles: [
    { traktId: 1, title: 'B', rating: 7, watchedAt: '2026-03-01T00:00:00Z' },
    { traktId: 2, title: 'A', rating: 7, watchedAt: '2026-05-01T00:00:00Z' },
    { traktId: 3, title: 'C', rating: null, watchedAt: null },
    { traktId: 4, title: 'D', rating: 9, watchedAt: '2026-01-01T00:00:00Z' }
  ] }), 'x').file.titles;
  assert.deepEqual(Data.sortTitles(titles, 'rating').map(t => t.title), ['D', 'A', 'B', 'C']);
  assert.deepEqual(Data.sortTitles(titles, 'watchedAt').map(t => t.title), ['A', 'B', 'D', 'C']);
  assert.deepEqual(Data.sortTitles(titles, 'title').map(t => t.title), ['A', 'B', 'C', 'D']);
  assert.deepEqual(Data.sortTitles(titles, 'ratedAt').map(t => t.title), ['A', 'B', 'C', 'D']);
});

test('computes stats using the file time zone for months', () => {
  const titles = Data.validateFile(valid({ titles: [
    { traktId: 1, title: 'Edge', rating: 8, watchedAt: '2026-01-31T23:30:00Z' },
    { traktId: 2, title: 'Two', rating: 6, watchedAt: '2026-02-10T12:00:00Z' },
    { traktId: 3, title: 'Unrated' }
  ] }), 'x').file.titles;
  const utc = Data.computeStats(titles, 'UTC');
  assert.equal(utc.total, 3);
  assert.equal(utc.rated, 2);
  assert.equal(utc.averageRating, 7);
  assert.equal(utc.months[0], 1);
  const amsterdam = Data.computeStats(titles, 'Europe/Amsterdam');
  assert.equal(amsterdam.months[1], 2);
  assert.equal(amsterdam.busiestMonth, 1);
  assert.equal(utc.byType.film.count + utc.byType.series.count, 3);
  assert.equal(utc.byType.film.averageRating, 7);
  assert.equal(utc.byType.series.averageRating, null);
  assert.equal(Data.computeStats([], 'UTC').averageRating, null);
  assert.equal(Data.computeStats([], 'UTC').busiestMonth, null);
});

test('series stats sum episodes across rated and unrated series', () => {
  const titles = Data.validateFile(valid({ mediaType: 'series', titles: [
    { traktId: 1, title: 'Rated', rating: 9, episodesWatched: 8 },
    { traktId: 2, title: 'Unrated', episodesWatched: 5 },
    { traktId: 3, title: 'Legacy' }
  ] }), 'x').file.titles;
  const series = Data.computeStats(titles, 'UTC').byType.series;
  assert.equal(series.count, 3);
  assert.equal(series.rated, 1);
  assert.equal(series.episodes, 13);
});

test('owner heading is a trimmed possessive and optional', () => {
  assert.equal(Data.ownerHeading('  Alex '), 'Alex\u2019s year in review');
  assert.equal(Data.ownerHeading('Chris'), 'Chris\u2019 year in review');
  assert.equal(Data.ownerHeading(''), null);
  assert.equal(Data.ownerHeading(42), null);
});

test('normalizes scheme-less Trakt posters without accepting unsafe URLs', () => {
  const urls = [
    'media.trakt.tv/movies/1006226/medium/poster.webp',
    '//media.trakt.tv/shows/42/medium/poster.webp',
    'https://images.example/poster.jpg',
    'javascript:alert(1)', 'data:image/png,x', '/poster.jpg', null
  ];
  const titles = Data.validateFile(valid({ titles: urls.map((posterUrl, i) => ({ title: String(i), posterUrl })) })).file.titles;
  assert.deepEqual(titles.map(t => t.posterUrl), [
    'https://media.trakt.tv/movies/1006226/medium/poster.webp',
    'https://media.trakt.tv/shows/42/medium/poster.webp',
    'https://images.example/poster.jpg', null, null, null, null
  ]);
  assert.equal(Data.safeUrl(urls[0]), null);
});

test('film activity excludes series and undated/out-of-year films, and clips Monday weeks', () => {
  const films = Data.validateFile(valid({ titles: [
    { title: 'Jan 1', watchedAt: '2026-01-01T12:00:00Z' },
    { title: 'Sunday', watchedAt: '2026-01-04T12:00:00Z' },
    { title: 'Monday', watchedAt: '2026-01-05T12:00:00Z' },
    { title: 'Also Monday', watchedAt: '2026-01-05T13:00:00Z' },
    { title: 'Dec 31', watchedAt: '2026-12-31T12:00:00Z' },
    { title: 'Unknown' },
    { title: 'Outside', watchedAt: '2025-12-31T12:00:00Z' }
  ] })).file.titles;
  const series = Data.validateFile(valid({ mediaType: 'series', titles: [{ title: 'Series', watchedAt: '2026-01-06T12:00:00Z' }] })).file.titles;
  const activity = Data.computeFilmActivity(films.concat(series), 'UTC', 2026);
  assert.equal(activity.months[0].count, 4);
  assert.equal(activity.months[11].count, 1);
  assert.equal(activity.weeks.length, 53);
  assert.equal(activity.weeks[0].start.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(activity.weeks[0].end.toISOString(), '2026-01-04T00:00:00.000Z');
  assert.equal(activity.weeks[0].count, 2);
  assert.equal(activity.weeks[1].count, 2);
  assert.equal(activity.weeks.at(-1).end.toISOString(), '2026-12-31T00:00:00.000Z');
  assert.equal(activity.weeks.reduce((sum, p) => sum + p.count, 0), 5);
  assert.equal(activity.watchingDays, 4);
  assert.equal(activity.longestStreak, 2);
  assert.equal(activity.excluded, 2);
});

test('film days and streaks use local dates across months, DST, and year boundaries', () => {
  const titles = Data.validateFile(valid({ titles: [
    { title: 'Local new year', watchedAt: '2025-12-31T23:30:00Z' },
    { title: 'Saturday', watchedAt: '2026-03-28T12:00:00Z' },
    { title: 'DST Sunday', watchedAt: '2026-03-29T12:00:00Z' },
    { title: 'Monday', watchedAt: '2026-03-30T12:00:00Z' },
    { title: 'Tuesday', watchedAt: '2026-03-31T12:00:00Z' },
    { title: 'April locally', watchedAt: '2026-03-31T22:30:00Z' },
    { title: 'Next local year', watchedAt: '2026-12-31T23:30:00Z' }
  ] })).file.titles;
  const activity = Data.computeFilmActivity(titles, 'Europe/Amsterdam', 2026);
  assert.equal(activity.months[0].count, 1);
  assert.equal(activity.months[2].count, 4);
  assert.equal(activity.months[3].count, 1);
  assert.equal(activity.watchingDays, 6);
  assert.equal(activity.longestStreak, 5);
  assert.equal(activity.excluded, 1);
  const empty = Data.computeFilmActivity([], 'UTC', 2026);
  assert.equal(empty.watchingDays, 0);
  assert.equal(empty.longestStreak, 0);
  assert.ok(empty.weeks.every(p => p.count === 0));
  assert.equal(Data.computeFilmActivity([], 'UTC', 2012).weeks.length, 54);
});

test('quarter weeks split boundary weeks by local date without changing annual statistics', () => {
  const titles = Data.validateFile(valid({ titles: [
    { title: 'January', watchedAt: '2026-01-01T12:00:00Z' },
    { title: 'March locally', watchedAt: '2026-03-31T21:30:00Z' },
    { title: 'April locally', watchedAt: '2026-03-31T22:30:00Z' },
    { title: 'June locally', watchedAt: '2026-06-30T21:30:00Z' },
    { title: 'July locally', watchedAt: '2026-06-30T22:30:00Z' },
    { title: 'September locally', watchedAt: '2026-09-30T21:30:00Z' },
    { title: 'October locally', watchedAt: '2026-09-30T22:30:00Z' },
    { title: 'December', watchedAt: '2026-12-31T12:00:00Z' }
  ] })).file.titles;
  const annual = Data.computeFilmActivity(titles, 'Europe/Amsterdam', 2026);
  let quarterlyTotal = 0;
  for (let quarter = 1; quarter <= 4; quarter++) {
    const activity = Data.computeFilmActivity(titles, 'Europe/Amsterdam', 2026, quarter);
    const weeks = activity.weeks;
    assert.equal(weeks[0].start.getTime(), Date.UTC(2026, (quarter - 1) * 3, 1));
    assert.equal(weeks.at(-1).end.getTime(), Date.UTC(2026, quarter * 3, 0));
    assert.equal(weeks[0].count, 1);
    assert.equal(weeks.at(-1).count, 1);
    assert.equal(weeks.reduce((sum, p) => sum + p.count, 0), 2);
    for (let i = 1; i < weeks.length; i++) {
      assert.equal(weeks[i].start.getUTCDay(), 1);
      assert.equal(weeks[i].start.getTime() - weeks[i - 1].end.getTime(), 86400000);
    }
    assert.deepEqual(activity.months, annual.months);
    assert.equal(activity.longestStreak, 2);
    assert.equal(activity.excluded, 0);
    quarterlyTotal += weeks.reduce((sum, p) => sum + p.count, 0);
  }
  assert.equal(quarterlyTotal, annual.weeks.reduce((sum, p) => sum + p.count, 0));
});

test('empty leap-year quarters still cover each day with zero-count weeks', () => {
  const firstQuarter = Data.computeFilmActivity([], 'UTC', 2012, 1);
  assert.equal(firstQuarter.weeks[0].start.toISOString(), '2012-01-01T00:00:00.000Z');
  assert.equal(firstQuarter.weeks[0].end.toISOString(), '2012-01-01T00:00:00.000Z');
  assert.equal(firstQuarter.weeks.at(-1).end.toISOString(), '2012-03-31T00:00:00.000Z');
  assert.equal(firstQuarter.weeks.reduce((days, p) => days + (p.end - p.start) / 86400000 + 1, 0), 91);
  assert.ok(firstQuarter.weeks.every(p => p.count === 0));
  assert.equal(firstQuarter.longestStreak, 0);
});

test('manifest entries must be same-origin relative json paths', () => {
  const base = 'https://example.com/rewind/';
  assert.equal(Data.resolveManifestEntry('data/2026-films.json', base), 'https://example.com/rewind/data/2026-films.json');
  assert.equal(Data.resolveManifestEntry('https://evil.example/x.json', base), null);
  assert.equal(Data.resolveManifestEntry('//evil.example/x.json', base), null);
  assert.equal(Data.resolveManifestEntry('data/readme.txt', base), null);
  assert.equal(Data.resolveManifestEntry('', base), null);
});
