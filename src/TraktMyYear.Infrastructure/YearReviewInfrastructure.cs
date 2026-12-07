using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Logging;
using TraktMyYear.Application;
using TraktMyYear.Infrastructure.Authentication;

namespace TraktMyYear.Infrastructure;

public sealed class MemoryYearReviewStore(IMemoryCache cache) : IYearReviewStore
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Concurrent.ConcurrentDictionary<int, byte>> yearsByAccount = new(StringComparer.Ordinal);

    private static string Key(string accountId, int year, bool includeShowMetadata) => $"year-review:{accountId}:{year}:{includeShowMetadata}";

    public Task<YearReviewSnapshot?> GetAsync(string accountId, int year, CancellationToken cancellationToken = default, bool includeShowMetadata = true) =>
        Task.FromResult(cache.Get<YearReviewSnapshot>(Key(accountId, year, includeShowMetadata)));

    public Task SetAsync(string accountId, YearReviewSnapshot snapshot, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        yearsByAccount.GetOrAdd(accountId, static _ => new()).TryAdd(snapshot.Year, 0);
        cache.Set(Key(accountId, snapshot.Year, snapshot.IncludeShowMetadata), snapshot, new MemoryCacheEntryOptions
        {
            AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(30),
            SlidingExpiration = TimeSpan.FromMinutes(10),
            Size = 1
        });
        return Task.CompletedTask;
    }

    public Task RemoveAsync(string accountId, int year, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        cache.Remove(Key(accountId, year, true));
        cache.Remove(Key(accountId, year, false));
        if (yearsByAccount.TryGetValue(accountId, out var years))
        {
            years.TryRemove(year, out _);
        }
        return Task.CompletedTask;
    }

    public Task RemoveAccountAsync(string accountId, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (yearsByAccount.TryRemove(accountId, out var years))
        {
            foreach (var year in years.Keys)
            {
                cache.Remove(Key(accountId, year, true));
                cache.Remove(Key(accountId, year, false));
            }
        }

        return Task.CompletedTask;
    }
}

public sealed class TraktShowMetadataCache : IDisposable
{
    internal MemoryCache Entries { get; } = new(new MemoryCacheOptions { SizeLimit = 2000 });
    internal SemaphoreSlim Gate { get; } = new(1, 1);

    public void Dispose()
    {
        Entries.Dispose();
        Gate.Dispose();
    }
}

public sealed class TraktGateway(
    HttpClient httpClient,
    ITokenStore tokenStore,
    ITraktOAuthClient oauthClient,
    IApplicationSessionStore sessionStore,
    AccountTokenRefreshCoordinator refreshCoordinator,
    TraktShowMetadataCache metadataCache,
    ILogger<TraktGateway> logger) : ITraktGateway, ISimklExportSource
{
    private const int PageSize = 100;
    private const int HistoryPageSize = 1000;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public async Task<IReadOnlyList<YearReviewItem>> GetExportTitlesAsync(
        string accountId,
        MediaType mediaType,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken = default)
    {
        var resource = mediaType == MediaType.Movie ? "movies" : "shows";
        var start = Uri.EscapeDataString(startAt.ToUniversalTime().ToString("O", System.Globalization.CultureInfo.InvariantCulture));
        var end = Uri.EscapeDataString(endAt.ToUniversalTime().ToString("O", System.Globalization.CultureInfo.InvariantCulture));
        var history = await GetPagesAsync<JsonElement>(
            accountId,
            $"/users/me/history/{resource}?extended=full,images&start_at={start}&end_at={end}",
            cancellationToken,
            requireComplete: true);
        var watched = new Dictionary<int, YearReviewItem>();
        foreach (var row in history)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (ParseString(row, "type") != (mediaType == MediaType.Movie ? "movie" : "episode"))
            {
                continue;
            }

            var title = ParseMovie(row, mediaType == MediaType.Movie ? "movie" : "show");
            var timestamp = ParseDate(row, "watched_at");
            if (title?.Ids?.Trakt is not int id || timestamp is null)
            {
                throw new InvalidOperationException("Trakt returned incomplete watch history.");
            }

            if (timestamp < startAt || timestamp >= endAt)
            {
                continue;
            }

            var item = new YearReviewItem(mediaType, id, title.Title, title.Year, timestamp, null, null,
                title.Images?.Poster?.FirstOrDefault(), BuildTraktUrl(mediaType, title.Ids.Slug, id), title.Overview,
                title.Ids.ExternalIds, mediaType == MediaType.Show ? ParseWatchedEpisode(row) : null);
            if (watched.TryGetValue(id, out var previous))
            {
                var ids = TitleExternalIds.Merge(previous.ExternalIds, item.ExternalIds);
                watched[id] = (previous.WatchedAt > timestamp ? previous : item) with { ExternalIds = ids };
            }
            else
            {
                watched.Add(id, item);
            }
        }

        var ratings = await (mediaType == MediaType.Movie
            ? GetRatedMoviesAsync(accountId, DateTimeOffset.MinValue, DateTimeOffset.MaxValue, cancellationToken, requireComplete: true)
            : GetRatedShowsAsync(accountId, DateTimeOffset.MinValue, DateTimeOffset.MaxValue, cancellationToken, requireComplete: true));
        foreach (var rating in ratings.GroupBy(item => item.TraktId).Select(group => group.MaxBy(item => item.RatedAt)!))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (watched.TryGetValue(rating.TraktId, out var item))
            {
                watched[rating.TraktId] = item with
                {
                    PersonalRating = rating.PersonalRating,
                    RatedAt = rating.RatedAt,
                    ExternalIds = TitleExternalIds.Merge(item.ExternalIds, rating.ExternalIds)
                };
            }
            else if (rating.RatedAt >= startAt && rating.RatedAt < endAt)
            {
                watched.Add(rating.TraktId, new YearReviewItem(mediaType, rating.TraktId, rating.Title, rating.Year,
                    null, rating.RatedAt, rating.PersonalRating, rating.PosterUrl, rating.TraktUrl, rating.Overview, rating.ExternalIds));
            }
        }

        return watched.Values.ToArray();
    }

    public async Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedAsync(
        string accountId,
        MediaType mediaType,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken = default,
        bool includeShowMetadata = true)
    {
        if (mediaType == MediaType.Movie)
        {
            return await GetWatchedMoviesAsync(accountId, startAt, endAt, cancellationToken);
        }

        var shows = await GetWatchedShowsAsync(accountId, startAt, endAt, cancellationToken);
        return includeShowMetadata
            ? await FillMissingShowMetadataAsync(accountId, shows, cancellationToken)
            : shows;
    }

    public async Task<IReadOnlyList<TraktRatedTitle>> GetRatedAsync(
        string accountId,
        MediaType mediaType,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken = default,
        bool includeShowMetadata = true)
    {
        if (mediaType == MediaType.Movie)
        {
            return await GetRatedMoviesAsync(accountId, startAt, endAt, cancellationToken);
        }

        var shows = await GetRatedShowsAsync(accountId, startAt, endAt, cancellationToken);
        return includeShowMetadata
            ? await FillMissingShowMetadataAsync(accountId, shows, cancellationToken)
            : shows;
    }

    private async Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedMoviesAsync(
        string accountId,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken)
    {
        var rows = await GetPagesAsync<WatchedMovieRow>(
            accountId,
            "/users/me/watched/movies?extended=full,images",
            cancellationToken);
        return rows.Where(row => row.Movie?.Ids?.Trakt is not null && row.LastWatchedAt is not null && row.LastWatchedAt >= startAt && row.LastWatchedAt < endAt)
            .Select(row => new TraktWatchedTitle(
                MediaType.Movie,
                row.Movie!.Ids!.Trakt!.Value,
                row.Movie.Title,
                row.Movie.Year,
                row.LastWatchedAt!.Value,
                row.Movie.Images?.Poster?.FirstOrDefault(),
                BuildTraktUrl(MediaType.Movie, row.Movie.Ids!.Slug, row.Movie.Ids.Trakt.Value),
                row.Movie.Overview,
                row.Movie.Ids.ExternalIds))
            .ToArray();
    }

    private async Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedShowsAsync(
        string accountId,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken)
    {
        var rows = await GetPagesAsync<WatchedShowRow>(
            accountId,
            "/users/me/watched/shows?extended=full,images",
            cancellationToken);
        var watchedRows = rows.Where(row => row.Show?.Ids?.Trakt is not null
            && row.LastWatchedAt is not null && row.LastWatchedAt >= startAt && row.LastWatchedAt < endAt).ToArray();
        if (watchedRows.Length == 0)
        {
            return [];
        }

        var episodeCounts = await GetShowEpisodeWatchCountsAsync(accountId, startAt, endAt, cancellationToken);
        return watchedRows
            .Select(row => new TraktWatchedTitle(
                MediaType.Show,
                row.Show!.Ids!.Trakt!.Value,
                row.Show.Title,
                row.Show.Year,
                row.LastWatchedAt!.Value,
                row.Show.Images?.Poster?.FirstOrDefault(),
                BuildTraktUrl(MediaType.Show, row.Show.Ids!.Slug, row.Show.Ids.Trakt.Value),
                row.Show.Overview,
                row.Show.Ids.ExternalIds,
                episodeCounts.TryGetValue(row.Show.Ids!.Trakt!.Value, out var count)
                    ? count
                    : throw new InvalidOperationException("Trakt returned no episode watch history for a watched show.")))
            .ToArray();
    }

    private async Task<IReadOnlyDictionary<int, int>> GetShowEpisodeWatchCountsAsync(
        string accountId,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken)
    {
        var start = Uri.EscapeDataString(startAt.ToUniversalTime().ToString("O", System.Globalization.CultureInfo.InvariantCulture));
        var end = Uri.EscapeDataString(endAt.ToUniversalTime().ToString("O", System.Globalization.CultureInfo.InvariantCulture));
        var history = await GetPagesAsync<JsonElement>(
            accountId,
            $"/users/me/history/shows?extended=full&start_at={start}&end_at={end}",
            cancellationToken,
            requireComplete: true,
            pageSize: HistoryPageSize);
        var counts = new Dictionary<int, int>();
        foreach (var row in history)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (ParseString(row, "type") != "episode")
            {
                continue;
            }

            var watchedAt = ParseDate(row, "watched_at");
            var showId = ParseMovie(row, "show")?.Ids?.Trakt;
            if (watchedAt is null || showId is null)
            {
                throw new InvalidOperationException("Trakt returned incomplete episode watch history.");
            }

            if (watchedAt >= startAt && watchedAt < endAt)
            {
                counts[showId.Value] = checked(counts.GetValueOrDefault(showId.Value) + 1);
            }
        }

        return counts;
    }

    private async Task<IReadOnlyList<TraktRatedTitle>> GetRatedMoviesAsync(
        string accountId,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken,
        bool requireComplete = false)
    {
        var rows = await GetPagesAsync<RatedMovieRow>(
            accountId,
            "/users/me/ratings/movies?extended=full,images",
            cancellationToken, requireComplete);
        if (requireComplete && rows.Any(row => row.Movie?.Ids?.Trakt is null || row.RatedAt is null))
        {
            throw new InvalidOperationException("Trakt returned incomplete movie ratings.");
        }

        return rows.Where(row => row.Movie?.Ids?.Trakt is not null && row.RatedAt >= startAt && row.RatedAt < endAt)
            .Select(row => new TraktRatedTitle(
                MediaType.Movie,
                row.Movie!.Ids!.Trakt!.Value,
                row.Movie.Title,
                row.Movie.Year,
                row.RatedAt!.Value,
                row.Rating,
                row.Movie.Images?.Poster?.FirstOrDefault(),
                BuildTraktUrl(MediaType.Movie, row.Movie.Ids!.Slug, row.Movie.Ids.Trakt.Value),
                row.Movie.Overview,
                row.Movie.Ids.ExternalIds))
            .ToArray();
    }

    private async Task<IReadOnlyList<TraktRatedTitle>> GetRatedShowsAsync(
        string accountId,
        DateTimeOffset startAt,
        DateTimeOffset endAt,
        CancellationToken cancellationToken,
        bool requireComplete = false)
    {
        var rows = await GetPagesAsync<RatedShowRow>(
            accountId,
            "/users/me/ratings/shows?extended=full,images",
            cancellationToken, requireComplete);
        if (requireComplete && rows.Any(row => row.Show?.Ids?.Trakt is null || row.RatedAt is null))
        {
            throw new InvalidOperationException("Trakt returned incomplete show ratings.");
        }

        return rows.Where(row => row.Show?.Ids?.Trakt is not null && row.RatedAt >= startAt && row.RatedAt < endAt)
            .Select(row => new TraktRatedTitle(
                MediaType.Show,
                row.Show!.Ids!.Trakt!.Value,
                row.Show.Title,
                row.Show.Year,
                row.RatedAt!.Value,
                row.Rating,
                row.Show.Images?.Poster?.FirstOrDefault(),
                BuildTraktUrl(MediaType.Show, row.Show.Ids!.Slug, row.Show.Ids.Trakt.Value),
                row.Show.Overview,
                row.Show.Ids.ExternalIds))
            .ToArray();
    }

    private async Task<IReadOnlyDictionary<int, MovieOrShow>> GetShowSummariesAsync(
        string accountId,
        IEnumerable<int> traktIds,
        CancellationToken cancellationToken)
    {
        var summaries = new Dictionary<int, MovieOrShow>();
        foreach (var id in traktIds.Distinct())
        {
            // Serialize cache misses so overlapping reviews do not repeat the same lookup.
            await metadataCache.Gate.WaitAsync(cancellationToken);
            try
            {
                var key = $"trakt-show-summary:{httpClient.BaseAddress}:{id}";
                if (metadataCache.Entries.TryGetValue<MovieOrShow>(key, out var cached) && cached is not null)
                {
                    summaries[id] = cached;
                    continue;
                }

                using var response = await SendAsync(accountId, $"/shows/{id}?extended=full,images", cancellationToken);
                await using var content = await response.Content.ReadAsStreamAsync(cancellationToken);
                using var document = await JsonDocument.ParseAsync(content, cancellationToken: cancellationToken);
                var wrapper = JsonSerializer.SerializeToElement(new Dictionary<string, JsonElement> { ["show"] = document.RootElement });
                if (ParseMovie(wrapper, "show") is { } show)
                {
                    summaries[id] = show;
                    metadataCache.Entries.Set(key, show, new MemoryCacheEntryOptions
                    {
                        AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(6),
                        Size = 1
                    });
                }
            }
            catch (HttpRequestException exception) when (exception.StatusCode == HttpStatusCode.NotFound)
            {
                logger.LogWarning(exception, "Trakt metadata was not found for show {TraktId}.", id);
            }
            finally
            {
                metadataCache.Gate.Release();
            }
        }
        return summaries;
    }

    private static bool NeedsMetadata(string? posterUrl, string? overview) =>
        string.IsNullOrWhiteSpace(posterUrl) || string.IsNullOrWhiteSpace(overview);

    private async Task<IReadOnlyList<TraktWatchedTitle>> FillMissingShowMetadataAsync(
        string accountId,
        IReadOnlyList<TraktWatchedTitle> titles,
        CancellationToken cancellationToken)
    {
        var missing = titles.Where(title => NeedsMetadata(title.PosterUrl, title.Overview)).Select(title => title.TraktId).ToArray();
        if (missing.Length == 0)
        {
            return titles;
        }

        var summaries = await GetShowSummariesAsync(accountId, missing, cancellationToken);
        return titles.Select(title => summaries.TryGetValue(title.TraktId, out var summary)
            ? title with
            {
                PosterUrl = string.IsNullOrWhiteSpace(title.PosterUrl) ? summary.Images?.Poster?.FirstOrDefault() : title.PosterUrl,
                Overview = string.IsNullOrWhiteSpace(title.Overview) ? summary.Overview : title.Overview
            }
            : title).ToArray();
    }

    private async Task<IReadOnlyList<TraktRatedTitle>> FillMissingShowMetadataAsync(
        string accountId,
        IReadOnlyList<TraktRatedTitle> titles,
        CancellationToken cancellationToken)
    {
        var missing = titles.Where(title => NeedsMetadata(title.PosterUrl, title.Overview)).Select(title => title.TraktId).ToArray();
        if (missing.Length == 0)
        {
            return titles;
        }

        var summaries = await GetShowSummariesAsync(accountId, missing, cancellationToken);
        return titles.Select(title => summaries.TryGetValue(title.TraktId, out var summary)
            ? title with
            {
                PosterUrl = string.IsNullOrWhiteSpace(title.PosterUrl) ? summary.Images?.Poster?.FirstOrDefault() : title.PosterUrl,
                Overview = string.IsNullOrWhiteSpace(title.Overview) ? summary.Overview : title.Overview
            }
            : title).ToArray();
    }

    private async Task<IReadOnlyList<T>> GetPagesAsync<T>(string accountId, string path, CancellationToken cancellationToken, bool requireComplete = false, int pageSize = PageSize)
    {
        var results = new List<T>();
        for (var page = 1; requireComplete || page <= 100; page++)
        {
            var separator = path.Contains('?') ? '&' : '?';
            using var response = await SendAsync(accountId, $"{path}{separator}page={page}&limit={pageSize}", cancellationToken);
            var rows = await ReadRowsAsync<T>(response, cancellationToken, requireComplete);
            results.AddRange(rows);
            var pageCount = response.Headers.TryGetValues("X-Pagination-Page-Count", out var values)
                && int.TryParse(values.FirstOrDefault(), out var count)
                ? count
                : rows.Count < pageSize ? page : page + 1;
            if (page >= pageCount || rows.Count == 0)
            {
                break;
            }
        }

        return results;
    }

    private static async Task<List<T>> ReadRowsAsync<T>(
        HttpResponseMessage response,
        CancellationToken cancellationToken,
        bool requireArray = false)
    {
        await using var content = await response.Content.ReadAsStreamAsync(cancellationToken);
        using var document = await JsonDocument.ParseAsync(content, cancellationToken: cancellationToken);
        var root = document.RootElement;
        if (requireArray && root.ValueKind != JsonValueKind.Array)
        {
            throw new JsonException("Trakt returned an unexpected export response shape.");
        }

        var elements = root.ValueKind == JsonValueKind.Array
            ? root.EnumerateArray().ToArray()
            : root.ValueKind == JsonValueKind.Object
                ? root.EnumerateObject().FirstOrDefault(property => property.Value.ValueKind == JsonValueKind.Array).Value
                    is { ValueKind: JsonValueKind.Array } rows
                    ? rows.EnumerateArray().ToArray()
                    : [root]
                : throw new JsonException($"Trakt returned an unexpected JSON root value: {root.ValueKind}.");

        if (typeof(T) == typeof(WatchedMovieRow))
        {
            return elements.Select(ParseWatchedMovieRow).Cast<T>().ToList();
        }

        if (typeof(T) == typeof(WatchedShowRow))
        {
            return elements.Select(ParseWatchedShowRow).Cast<T>().ToList();
        }

        if (typeof(T) == typeof(RatedMovieRow))
        {
            return elements.Select(ParseRatedMovieRow).Cast<T>().ToList();
        }

        if (typeof(T) == typeof(RatedShowRow))
        {
            return elements.Select(ParseRatedShowRow).Cast<T>().ToList();
        }

        return elements
            .Select(element => element.Deserialize<T>(JsonOptions))
            .Where(row => row is not null)
            .Cast<T>()
            .ToList();
    }

    private static WatchedMovieRow ParseWatchedMovieRow(JsonElement element) =>
        new(ParseDate(element, "last_watched_at"), ParseInt(element, "play_count") ?? ParseInt(element, "plays"), ParseMovie(element, "movie"));

    private static WatchedShowRow ParseWatchedShowRow(JsonElement element) =>
        new(ParseDate(element, "last_watched_at"), ParseInt(element, "play_count") ?? ParseInt(element, "plays"), ParseMovie(element, "show"));

    private static RatedMovieRow ParseRatedMovieRow(JsonElement element) =>
        new(ParseDecimal(element, "rating"), ParseDate(element, "rated_at"), ParseMovie(element, "movie"));

    private static RatedShowRow ParseRatedShowRow(JsonElement element) =>
        new(ParseDecimal(element, "rating"), ParseDate(element, "rated_at"), ParseMovie(element, "show"));

    private static string BuildTraktUrl(MediaType mediaType, string? slug, int traktId) =>
        $"https://trakt.tv/{(mediaType == MediaType.Movie ? "movies" : "shows")}/{Uri.EscapeDataString(slug ?? traktId.ToString())}";

    private static WatchedEpisode? ParseWatchedEpisode(JsonElement row)
    {
        if (row.TryGetProperty("episode", out var episode)
            && ParseInt(episode, "season") is int season && season >= 0
            && ParseInt(episode, "number") is int number && number > 0)
        {
            return new WatchedEpisode(season, number);
        }

        return null;
    }

    private static MovieOrShow? ParseMovie(JsonElement row, string propertyName)
    {
        if (row.ValueKind != JsonValueKind.Object
            || !row.TryGetProperty(propertyName, out var movie)
            || movie.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        Ids? ids = null;
        if (movie.TryGetProperty("ids", out var idsElement) && idsElement.ValueKind == JsonValueKind.Object)
        {
            ids = new Ids(ParseInt(idsElement, "trakt"), ParseString(idsElement, "slug"),
                new TitleExternalIds(ParseString(idsElement, "imdb"), ParseInt(idsElement, "tmdb"), ParseInt(idsElement, "tvdb")));
        }

        Images? images = null;
        if (movie.TryGetProperty("images", out var imagesElement) && imagesElement.ValueKind == JsonValueKind.Object
            && imagesElement.TryGetProperty("poster", out var poster))
        {
            var posters = poster.ValueKind == JsonValueKind.Array
                ? poster.EnumerateArray().Where(item => item.ValueKind == JsonValueKind.String).Select(item => item.GetString()!).ToList()
                : poster.ValueKind == JsonValueKind.String && poster.GetString() is string singlePoster
                    ? [singlePoster]
                    : [];
            images = new Images(posters);
        }

        return new MovieOrShow(
            ParseString(movie, "title") ?? string.Empty,
            ParseInt(movie, "year"),
            ids,
            images,
            ParseString(movie, "overview"));
    }

    private static string? ParseString(JsonElement element, string propertyName) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static int? ParseInt(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(propertyName, out var value))
        {
            return null;
        }

        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number))
        {
            return number;
        }

        return value.ValueKind == JsonValueKind.String && int.TryParse(value.GetString(), out number) ? number : null;
    }

    private static decimal? ParseDecimal(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(propertyName, out var value))
        {
            return null;
        }

        if (value.ValueKind == JsonValueKind.Number && value.TryGetDecimal(out var number))
        {
            return number;
        }

        return value.ValueKind == JsonValueKind.String && decimal.TryParse(value.GetString(), out number) ? number : null;
    }

    private static DateTimeOffset? ParseDate(JsonElement element, string propertyName) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(propertyName, out var value)
        && value.ValueKind == JsonValueKind.String
        && DateTimeOffset.TryParse(value.GetString(), out var date)
            ? date
            : null;

    private async Task<HttpResponseMessage> SendAsync(string accountId, string path, CancellationToken cancellationToken)
    {
        using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            sessionStore.GetAccountLifetimeToken(accountId));
        var requestToken = linkedCancellation.Token;
        var token = await tokenStore.GetAsync(accountId, requestToken);
        if (token is null)
        {
            throw new TraktAccountNotConnectedException();
        }

        using var response = await SendWithTokenAsync(path, token.AccessToken, requestToken);
        if (response.StatusCode != HttpStatusCode.Unauthorized)
        {
            if (!response.IsSuccessStatusCode)
            {
                throw new HttpRequestException(
                    $"Trakt request failed with status {(int)response.StatusCode}.",
                    null,
                    response.StatusCode);
            }

            return await CloneResponseAsync(response, requestToken);
        }

        await using var refreshLock = await refreshCoordinator.AcquireAsync(accountId, requestToken);
        TraktToken refreshed;
        var current = await tokenStore.GetAsync(accountId, requestToken)
            ?? throw new TraktAccountNotConnectedException();
        if (current.AccessToken != token.AccessToken)
        {
            refreshed = current;
        }
        else
        {
            refreshed = await oauthClient.RefreshTokenAsync(current.RefreshToken, requestToken);
            if (!await tokenStore.TryReplaceAsync(accountId, current.AccessToken, refreshed, requestToken))
            {
                refreshed = await tokenStore.GetAsync(accountId, requestToken)
                    ?? throw new TraktAccountNotConnectedException();
            }
        }

        using var retry = await SendWithTokenAsync(path, refreshed.AccessToken, requestToken);
        if (!retry.IsSuccessStatusCode)
        {
            throw new HttpRequestException(
                $"Trakt request failed after token refresh with status {(int)retry.StatusCode}.",
                null,
                retry.StatusCode);
        }

        return await CloneResponseAsync(retry, requestToken);
    }

    private static async Task<HttpResponseMessage> CloneResponseAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken)
    {
        var clone = new HttpResponseMessage(response.StatusCode)
        {
            Content = new StringContent(await response.Content.ReadAsStringAsync(cancellationToken))
        };
        foreach (var header in response.Headers)
        {
            clone.Headers.TryAddWithoutValidation(header.Key, header.Value);
        }

        return clone;
    }

    private async Task<HttpResponseMessage> SendWithTokenAsync(
        string path,
        string accessToken,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        return await httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
    }

    private sealed record Ids(
        [property: JsonPropertyName("trakt")] int? Trakt,
        [property: JsonPropertyName("slug")] string? Slug,
        TitleExternalIds ExternalIds);
    private sealed record Images([property: JsonPropertyName("poster")] List<string>? Poster);
    private sealed record MovieOrShow(
        string Title,
        int? Year,
        Ids? Ids,
        Images? Images,
        string? Overview);
    private sealed record WatchedMovieRow(
        [property: JsonPropertyName("last_watched_at")] DateTimeOffset? LastWatchedAt,
        [property: JsonPropertyName("play_count")] int? PlayCount,
        MovieOrShow? Movie);
    private sealed record WatchedShowRow(
        [property: JsonPropertyName("last_watched_at")] DateTimeOffset? LastWatchedAt,
        [property: JsonPropertyName("play_count")] int? PlayCount,
        MovieOrShow? Show);
    private sealed record RatedMovieRow(
        decimal? Rating,
        [property: JsonPropertyName("rated_at")] DateTimeOffset? RatedAt,
        MovieOrShow? Movie);
    private sealed record RatedShowRow(
        decimal? Rating,
        [property: JsonPropertyName("rated_at")] DateTimeOffset? RatedAt,
        MovieOrShow? Show);
}
