# Personal Rewind

**Your year, replayed.** A festive, stand-alone year-in-review viewer for the JSON exports of
[Trakt My Year](../README.md). It is plain HTML, CSS, and JavaScript: no build step, no framework,
no backend, and no Trakt login. Copy this folder to any static webserver and it works.

Personal Rewind is a supported companion project, **not part of the Trakt My Year application**
or its .NET solution. The only integration point is the versioned JSON file format below.

## Quick start

1. In Trakt My Year, load a year in the dashboard and choose **Rewind JSON** under Movies and Shows
   (or call `GET /api/v1/year-reviews/{year}/{movie|show}/export.json`). You get files such as
   `2026-films.json` and `2026-series.json`.
2. Put the files in `data/` and list them in `manifest.json`:

   ```json
   { "name": "Alex", "files": ["data/2026-films.json", "data/2026-series.json"] }
   ```

   `name` is optional. With it, the heading reads "Alex's year in review" instead of "Personal Rewind".

3. Host the folder, or preview it locally:

   ```powershell
   cd personal-rewind
   python -m http.server 8080   # then open http://localhost:8080/
   ```

The repository ships synthetic mock data in `data/` so you can see it working immediately. Replace
those files (and the manifest) with your own exports.

**Without a server:** browsers block reading files from disk, so opening `index.html` directly shows
a small fallback with **Choose JSON files** (dropping files on the page also works). Files you
choose are processed locally and never uploaded. When hosted, nothing needs to be chosen: the data
is picked up automatically.

If `manifest.json` is missing or empty, the viewer looks for `data/<year>-films.json` and
`data/<year>-series.json` for the last five years.

## Features

- Prominent GitHub project link above the year heading.
- Year selector across all loaded years.
- Headline numbers in two rows. Films: watched, longest consecutive-day streak, busiest month,
  average rating. Series: new series (rated ones, since only a first season is rated), all series,
  episodes watched (sum of exported counts), average rating.
- Films-only activity chart with a **Per month / Per week** switch. In weekly view, use the
  **1 / 2 / 3 / 4** buttons to select a calendar quarter (starting with quarter 1).
  Weeks run Monday-Sunday and are clipped to the selected quarter, so boundary weeks count
  only films watched within that quarter. Scroll horizontally on smaller screens.
- Two side-by-side lists, **Films** and **Series**, showing every title (hundreds are fine),
  sorted by your rating (highest first, ties alphabetical). Search and re-sort (title, recently
  watched, recently rated) from the toolbar. Series rows show episode watch counts (`6 eps`),
  including for unrated titles; missing counts show a dash. Click a row for the poster, synopsis, and Trakt link.
  Unreachable posters show a placeholder and "Poster unavailable".
- Keyboard accessible, responsive (lists stack on small screens), and respects
  `prefers-reduced-motion` (no confetti or motion).
- Clear messages for malformed, unsupported, or unreachable files; valid files still load.
  Healthy files show no status UI.
- If two files cover the same year and media type, the first is used and the duplicate is reported,
  so titles are never counted twice.

Series remain in totals, ratings, and lists but are excluded from the film activity chart. Their
details show episode watch events in the selected year, counting repeat watches separately.
Activity counts exported film titles, not individual plays or rewatches. Streaks use distinct local
dates and cover the whole year, regardless of the selected quarter. Missing or out-of-year watch
dates are excluded from activity. Busiest-month ties use the earliest month.

## JSON format (schema version 1)

```json
{
  "format": "personal-rewind",
  "schemaVersion": 1,
  "year": 2026,
  "mediaType": "film",
  "timeZone": "Europe/Amsterdam",
  "generatedAt": "2026-12-21T09:00:00+00:00",
  "totalCount": 1,
  "titles": [
    {
      "traktId": 1000,
      "title": "Neon Harbor",
      "year": 2018,
      "watchedAt": "2026-01-25T10:15:00+00:00",
      "ratedAt": "2026-01-25T11:15:00+00:00",
      "rating": 8,
      "episodesWatched": null,
      "posterUrl": null,
      "traktUrl": "https://trakt.tv/movies/neon-harbor",
      "overview": "Synopsis text, or null.",
      "ids": { "imdb": "tt0000001", "tmdb": 52, "tvdb": null }
    }
  ]
}
```

- `mediaType` is `film` or `series`. Year and media type are read from the contents, not the filename.
- `timeZone` decides the local watch date used for months, weeks, quarters, and streaks.
  Film activity uses the film export's time zone. Unknown values fall back to UTC.
- Every title field except `title` may be `null`. Ratings are 0-10; invalid values are ignored.
- `episodesWatched` is the number of episode watch events in the selected year for a series;
  repeat watches count separately. It is `0` for a series rated in that year but not watched then,
  and `null` for films.
- Only `http(s)` links are used for posters and Trakt links. Scheme-less poster URLs such as
  `media.trakt.tv/movies/1006226/medium/poster.webp` are loaded over HTTPS.
  Entries without a title are skipped and reported.
- Unsupported `schemaVersion` values are rejected with a clear message.

The export reflects the Trakt My Year dashboard dataset. A title rewatched in a later year may not
appear in the earlier year's file; see the main README for details.

## Privacy and hosting

- The viewer sends nothing anywhere: no analytics, no credentials, no uploads. A Content Security
  Policy restricts the page to its own scripts and styles.
- **Hosted JSON files are public to anyone with the link** unless your webserver restricts access.
  They contain your viewing history, so host them only where that is acceptable.
- Poster images (when present) load from their original servers, so viewers need internet access
  and those servers can see the request.
- Do not commit real exports to a public repository.

## Link previews

The HTML includes Open Graph and Twitter large-image metadata and a bundled 1200 x 630
[`social-preview.png`](social-preview.png). Its purple background, gradient heading, gold highlights,
and cinematic filmstrip capture the viewer's look and feel without statistics or dashboard controls.
The original illustration moves from a moonlit city to a sunset adventure and a cozy movie night:
the stories you watched and the moments you kept. It contains no viewing data.
The [`favicon.svg`](favicon.svg) reuses the preview's gradient rewind icon for browser tabs.

When publishing, change `og:image` and `twitter:image` in [`index.html`](index.html) to the
absolute public HTTPS URL of the PNG, including the hosting subfolder if applicable.
For example: `https://your-domain.example/personal-rewind/social-preview.png`.
The bundled document-relative path supports local and subfolder hosting, but some social
crawlers require absolute image URLs. Add `og:url` with the public page URL if desired.
Keep the metadata in the HTML: crawlers generally do not run the dashboard's JavaScript.
Platforms choose their own card layout and may cache previews.

To change the artwork, edit [`social-preview.svg`](social-preview.svg) and render it to the
matching PNG at 1200 x 630. The PNG, rather than SVG, is used for social-platform compatibility.

## Tests

Requires Node.js 20 or later; there are no dependencies to install.

```powershell
cd personal-rewind
npm test
```

The tests cover validation, null handling, URL safety, multi-year grouping, duplicate detection,
filtering, sorting, month/week statistics, quarter boundaries, local-date streaks, poster URL normalization, and manifest
path safety, using the bundled mock data.
