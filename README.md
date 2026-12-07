# Trakt My Year

A web app for exploring a Trakt account's yearly movie and show history. Includes CSV, Simkl CSV,
and [Personal Rewind JSON](personal-rewind/README.md) exports.

## Requirements

- .NET 11 SDK, or Docker
- A Trakt account and a [Trakt API application](https://trakt.tv/oauth/applications)

Set the Trakt application's redirect URI to the same value as `TRAKT_CALLBACK_URL`.

## Configuration

Create a `.env` file in the repository root:

```dotenv
TRAKT_CLIENT_ID=your-trakt-client-id
TRAKT_CALLBACK_URL=http://localhost:5000/api/v1/auth/trakt/callback
TRAKT_TIMEZONE=UTC
```

`TRAKT_CLIENT_ID` and `TRAKT_CALLBACK_URL` are required. The OAuth flow uses PKCE; no client secret
is needed. Optional settings:

- `TRAKT_TIMEZONE` — calendar time zone; defaults to `UTC`.
- `TRAKT_API_BASE_URL` — Trakt API URL; defaults to `https://api.trakt.tv`.
- `PUBLIC_BASE_URL` — public address used in link previews; defaults to the origin of
  `TRAKT_CALLBACK_URL`.
- `TRAKT_ALLOW_INSECURE_LOOPBACK=true` — allows HTTP cookies for localhost testing only. Do not use
  for public access.

Do not commit `.env` files, credentials, or personal exports.

## Run locally

```powershell
dotnet restore TraktMyYear.slnx
dotnet run --project src/TraktMyYear.Api
```

Open <http://localhost:5000/api/v1/auth/trakt/login> to connect Trakt, then visit
<http://localhost:5000/>.

## Run with Docker

The image is available on [Docker Hub](https://hub.docker.com/r/pangspang/trakt-my-year) for `linux/amd64`:

```powershell
docker pull pangspang/trakt-my-year:latest
docker run --detach --name trakt-my-year --publish 127.0.0.1:5000:8080 --env-file .env pangspang/trakt-my-year:latest
```

For plain HTTP localhost use, set `TRAKT_ALLOW_INSECURE_LOOPBACK=true` in `.env`. For HTTPS behind a
TLS-terminating reverse proxy:

- Set `TRAKT_CALLBACK_URL` to the public HTTPS callback URL and register the same URL with Trakt.
- Configure the proxy to send `X-Forwarded-Proto: https`.
- Set `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` in the container environment.
- Restrict direct access to the application port so only the trusted proxy can reach it.

Recreate the container after changing environment variables. No image rebuild is needed.
To build the image from source, run `docker build --tag trakt-my-year:local .`.

## Link previews

The dashboard includes Open Graph and Twitter large-image metadata, with a bundled
1200 x 630 PNG share card styled like the dashboard. The preview is generic and does not
include account details or viewing history; it is available without signing in.

The server fills in the absolute `og:url`, `og:image`, and `twitter:image` URLs when it serves
the page, so the same Docker image works on any domain. The base URL is `PUBLIC_BASE_URL` when
set (for example `https://trakt.example.com/` or one with a path prefix), otherwise the origin
of `TRAKT_CALLBACK_URL`. Set `PUBLIC_BASE_URL` only if the public address differs from the callback
origin. Metadata must be in the served HTML, not set by JavaScript. Social platforms control card
layout and may cache old previews.

The editable artwork is [`social-preview.svg`](src/TraktMyYear.Api/wwwroot/social-preview.svg);
after editing it, render it to the matching PNG at 1200 x 630. PNG is used for broad social-platform
compatibility. Personal Rewind has its own [share card](personal-rewind/README.md#link-previews).

## Data and API

The app supports multiple independent accounts, but sessions, tokens, and cached reviews are held in
memory. Restarting the app disconnects all accounts and clears cached data.

For HTTP examples, see [TraktMyYear.Api.http](src/TraktMyYear.Api/TraktMyYear.Api.http).

The dashboard's Shows table includes **Episodes watched** for the selected year, including
rewatches, for both rated and unrated series. These counts are also included in Personal Rewind
JSON exports.

## Tests

```powershell
dotnet test TraktMyYear.slnx
```

Dashboard behavior tests require Node.js 18 or newer:

```powershell
npm ci --prefix tests\TraktMyYear.FrontendTests
npm test --prefix tests\TraktMyYear.FrontendTests
```

## License

[MIT](LICENSE). 

## Trakt notice

Trakt My Year uses Trakt but is not endorsed or certified by Trakt.
