using TraktMyYear.Application;

namespace TraktMyYear.UnitTests;

public sealed class YearReviewServiceTests
{
    [Fact]
    public async Task OverviewDeduplicatesWatchedTitlesAndIncludesTitlesRatedInTheYear()
    {
        var gateway = new FakeGateway
        {
            Movies =
            [
                Watched(MediaType.Movie, 1, "Watched Twice", "2026-01-02T10:00:00Z"),
                Watched(MediaType.Movie, 1, "Watched Twice", "2026-02-02T10:00:00Z")
            ],
            RatedMovies =
            [
                Rated(MediaType.Movie, 1, "Watched Twice", "2026-03-02T10:00:00Z", 9),
                Rated(MediaType.Movie, 2, "Rated Only", "2026-04-02T10:00:00Z", 8)
            ]
        };
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        var overview = await service.GetOverviewAsync(2026);

        Assert.Equal(2, overview.MovieCount);
        Assert.Equal(2, overview.TotalTitleCount);
        Assert.Equal(1, overview.WatchedTitleCount);
        Assert.Equal(2, overview.RatedTitleCount);
        Assert.Equal(1, gateway.MovieWatchCalls);
    }

    [Fact]
    public async Task ShowEpisodeCountsAreKeptForWatchedAndRatedOnlySeries()
    {
        var gateway = new FakeGateway
        {
            Shows =
            [
                new TraktWatchedTitle(MediaType.Show, 1, "Watched Series", 2026,
                    DateTimeOffset.Parse("2026-01-02T10:00:00Z"), EpisodesWatched: 3)
            ],
            RatedShows =
            [
                Rated(MediaType.Show, 1, "Watched Series", "2026-02-02T10:00:00Z", 8),
                Rated(MediaType.Show, 2, "Rated Only", "2026-03-02T10:00:00Z", 9)
            ]
        };
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        var items = await service.GetAllTitlesAsync(2026, MediaType.Show, YearReviewSort.Title, SortDirection.Asc);

        Assert.Equal(3, Assert.Single(items, item => item.TraktId == 1).EpisodesWatched);
        Assert.Equal(0, Assert.Single(items, item => item.TraktId == 2).EpisodesWatched);

        var export = RewindExportFile.Create(
            new YearReviewSnapshot(2026, DateTimeOffset.UtcNow, items),
            MediaType.Show,
            "UTC",
            YearReviewSort.Title,
            SortDirection.Asc);
        var json = System.Text.Json.JsonSerializer.SerializeToElement(
            export,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
        Assert.Equal(0, json.GetProperty("titles")[0].GetProperty("episodesWatched").GetInt32());
        Assert.Equal(3, json.GetProperty("titles")[1].GetProperty("episodesWatched").GetInt32());
    }

    [Fact]
    public async Task TitlesSortByRatingAndPageDeterministically()
    {
        var gateway = new FakeGateway
        {
            Movies =
            [
                Watched(MediaType.Movie, 1, "Low", "2026-01-01T10:00:00Z"),
                Watched(MediaType.Movie, 2, "High", "2026-01-02T10:00:00Z"),
                Watched(MediaType.Movie, 3, "Medium", "2026-01-03T10:00:00Z")
            ],
            RatedMovies =
            [
                Rated(MediaType.Movie, 1, "Low", "2026-01-04T10:00:00Z", 3),
                Rated(MediaType.Movie, 2, "High", "2026-01-05T10:00:00Z", 9),
                Rated(MediaType.Movie, 3, "Medium", "2026-01-06T10:00:00Z", 6)
            ]
        };
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        var result = await service.GetTitlesAsync(2026, MediaType.Movie, YearReviewSort.Rating, SortDirection.Desc, 1, 2);

        Assert.Equal(3, result.TotalCount);
        Assert.Equal(["High", "Medium"], result.Items.Select(item => item.Title));
    }

    [Fact]
    public async Task ConcurrentRequestsShareOneSnapshotBuild()
    {
        var gateway = new FakeGateway();
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        await Task.WhenAll(
            service.GetOverviewAsync(2026),
            service.GetOverviewAsync(2026),
            service.GetOverviewAsync(2026));

        Assert.Equal(1, gateway.MovieWatchCalls);
        Assert.Equal(1, gateway.ShowWatchCalls);
        Assert.Equal(1, gateway.MovieRatingCalls);
        Assert.Equal(1, gateway.ShowRatingCalls);
    }

    [Fact]
    public async Task MetadataOptionsHaveSeparateCachesAndRefreshInvalidatesBoth()
    {
        var gateway = new FakeGateway();
        using var cache = new Microsoft.Extensions.Caching.Memory.MemoryCache(new Microsoft.Extensions.Caching.Memory.MemoryCacheOptions());
        var store = new TraktMyYear.Infrastructure.MemoryYearReviewStore(cache);
        var service = new YearReviewService(gateway, store, new UtcYearBoundaryProvider());

        var basic = await service.GetSnapshotAsync("account-a", 2026, includeShowMetadata: false);
        var full = await service.GetSnapshotAsync("account-a", 2026);
        Assert.False(basic.IncludeShowMetadata);
        Assert.True(full.IncludeShowMetadata);
        Assert.Same(basic, await service.GetSnapshotAsync("account-a", 2026, includeShowMetadata: false));
        Assert.Same(full, await service.GetSnapshotAsync("account-a", 2026));
        Assert.Equal(2, gateway.MovieWatchCalls);
        Assert.Equal(4, gateway.MetadataSelections.Count(value => !value));
        Assert.Equal(4, gateway.MetadataSelections.Count(value => value));

        await service.RefreshAsync("account-a", 2026, includeShowMetadata: false);
        Assert.NotSame(basic, await service.GetSnapshotAsync("account-a", 2026, includeShowMetadata: false));
        Assert.Null(await store.GetAsync("account-a", 2026));
        await store.RemoveAccountAsync("account-a");
        Assert.Null(await store.GetAsync("account-a", 2026, includeShowMetadata: false));
    }

    [Fact]
    public async Task TopTitlesApplyMinimumRatingAndDeterministicTieBreakers()
    {
        var gateway = new FakeGateway
        {
            Movies =
            [
                Watched(MediaType.Movie, 1, "Popular Tie", "2026-01-01T10:00:00Z"),
                Watched(MediaType.Movie, 2, "Frequent Tie", "2026-01-02T10:00:00Z"),
                Watched(MediaType.Movie, 3, "Too Low", "2026-01-03T10:00:00Z")
            ],
            RatedMovies =
            [
                Rated(MediaType.Movie, 1, "Popular Tie", "2026-01-04T10:00:00Z", 8),
                Rated(MediaType.Movie, 2, "Frequent Tie", "2026-01-05T10:00:00Z", 8),
                Rated(MediaType.Movie, 3, "Too Low", "2026-01-06T10:00:00Z", 7)
            ]
        };
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        var result = await service.GetTopTitlesAsync(2026, MediaType.Movie, 10, 8);

        Assert.Equal(["Frequent Tie", "Popular Tie"], result.Items.Select(item => item.Title));
    }

    [Fact]
    public async Task SameYearIsCachedSeparatelyForDifferentAccounts()
    {
        var gateway = new AccountScopedGateway();
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());

        var first = await service.GetSnapshotAsync("account-a", 2026);
        var second = await service.GetSnapshotAsync("account-b", 2026);

        Assert.Equal("account-a", Assert.Single(first.Items).Title);
        Assert.Equal("account-b", Assert.Single(second.Items).Title);
        Assert.Equal(2, gateway.RequestCount);
    }

    [Fact]
    public async Task RequestWaitingOnPreRefreshImportUsesTheRefreshedSnapshot()
    {
        var gateway = new RefreshRaceGateway();
        var service = new YearReviewService(gateway, new MemoryStore(), new UtcYearBoundaryProvider());
        var initialRequest = service.GetSnapshotAsync("account-a", 2026);
        await gateway.FirstImportStarted.Task;

        await service.RefreshAsync("account-a", 2026);
        gateway.ReleaseFirstImport.TrySetResult(
            [new TraktWatchedTitle(MediaType.Movie, 1, "stale", 2026, DateTimeOffset.UtcNow)]);

        var result = await initialRequest;

        Assert.Equal("refreshed", Assert.Single(result.Items).Title);
        Assert.Equal("refreshed", Assert.Single((await service.GetSnapshotAsync("account-a", 2026)).Items).Title);
    }

    [Fact]
    public async Task DisconnectDuringSnapshotCommitRemovesLateCacheWrite()
    {
        var accounts = new TraktMyYear.Infrastructure.Authentication.InMemoryAccountStore();
        accounts.CreateSession(
            new TraktAccount("account-a", "account-a"),
            new TraktToken("access", "refresh", DateTimeOffset.UtcNow.AddHours(1)));
        var store = new BlockingYearReviewStore();
        var service = new YearReviewService(new AccountScopedGateway(), store, new UtcYearBoundaryProvider(), accounts);
        var request = service.GetSnapshotAsync("account-a", 2026);
        await store.WriteStarted.Task;

        accounts.DisconnectAccount("account-a");
        await store.RemoveAccountAsync("account-a");
        store.AllowWrite.TrySetResult(true);

        await Assert.ThrowsAsync<TraktAccountNotConnectedException>(() => request);
        Assert.Null(await store.GetAsync("account-a", 2026));
    }

    private static TraktWatchedTitle Watched(MediaType mediaType, int id, string title, string watchedAt) =>
        new(mediaType, id, title, 2026, DateTimeOffset.Parse(watchedAt));

    private static TraktRatedTitle Rated(MediaType mediaType, int id, string title, string ratedAt, decimal rating) =>
        new(mediaType, id, title, 2026, DateTimeOffset.Parse(ratedAt), rating);

    private sealed class MemoryStore : IYearReviewStore
    {
        private readonly Dictionary<(string AccountId, int Year, bool IncludeShowMetadata), YearReviewSnapshot> snapshots = [];

        public Task<YearReviewSnapshot?> GetAsync(string accountId, int year, CancellationToken cancellationToken = default, bool includeShowMetadata = true) =>
            Task.FromResult(snapshots.GetValueOrDefault((accountId, year, includeShowMetadata)));

        public Task SetAsync(string accountId, YearReviewSnapshot value, CancellationToken cancellationToken = default)
        {
            snapshots[(accountId, value.Year, value.IncludeShowMetadata)] = value;
            return Task.CompletedTask;
        }

        public Task RemoveAsync(string accountId, int year, CancellationToken cancellationToken = default)
        {
            snapshots.Remove((accountId, year, true));
            snapshots.Remove((accountId, year, false));
            return Task.CompletedTask;
        }

        public Task RemoveAccountAsync(string accountId, CancellationToken cancellationToken = default)
        {
            foreach (var key in snapshots.Keys.Where(key => key.AccountId == accountId).ToArray())
            {
                snapshots.Remove(key);
            }
            return Task.CompletedTask;
        }
    }

    private sealed class FakeGateway : ITraktGateway
    {
        public IReadOnlyList<TraktWatchedTitle> Movies { get; init; } = [];
        public IReadOnlyList<TraktWatchedTitle> Shows { get; init; } = [];
        public IReadOnlyList<TraktRatedTitle> RatedMovies { get; init; } = [];
        public IReadOnlyList<TraktRatedTitle> RatedShows { get; init; } = [];
        public int MovieWatchCalls { get; private set; }
        public int ShowWatchCalls { get; private set; }
        public int MovieRatingCalls { get; private set; }
        public int ShowRatingCalls { get; private set; }
        public List<bool> MetadataSelections { get; } = [];

        public Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true)
        {
            MetadataSelections.Add(includeShowMetadata);
            if (mediaType == MediaType.Movie)
            {
                MovieWatchCalls++;
                return Task.FromResult(Movies);
            }

            ShowWatchCalls++;
            return Task.FromResult(Shows);
        }

        public Task<IReadOnlyList<TraktRatedTitle>> GetRatedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true)
        {
            MetadataSelections.Add(includeShowMetadata);
            if (mediaType == MediaType.Movie)
            {
                MovieRatingCalls++;
                return Task.FromResult(RatedMovies);
            }

            ShowRatingCalls++;
            return Task.FromResult(RatedShows);
        }

    }

    private sealed class AccountScopedGateway : ITraktGateway
    {
        public int RequestCount { get; private set; }

        public Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true)
        {
            if (mediaType == MediaType.Movie)
            {
                RequestCount++;
                return Task.FromResult<IReadOnlyList<TraktWatchedTitle>>(
                    [new TraktWatchedTitle(MediaType.Movie, 1, accountId, 2026, startAt)]);
            }

            return Task.FromResult<IReadOnlyList<TraktWatchedTitle>>([]);
        }

        public Task<IReadOnlyList<TraktRatedTitle>> GetRatedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true) =>
            Task.FromResult<IReadOnlyList<TraktRatedTitle>>([]);
    }

    private sealed class RefreshRaceGateway : ITraktGateway
    {
        private int movieWatchCalls;

        public TaskCompletionSource<bool> FirstImportStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<IReadOnlyList<TraktWatchedTitle>> ReleaseFirstImport { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<IReadOnlyList<TraktWatchedTitle>> GetWatchedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true)
        {
            if (mediaType != MediaType.Movie)
            {
                return Task.FromResult<IReadOnlyList<TraktWatchedTitle>>([]);
            }

            if (Interlocked.Increment(ref movieWatchCalls) == 1)
            {
                FirstImportStarted.TrySetResult(true);
                return ReleaseFirstImport.Task;
            }

            return Task.FromResult<IReadOnlyList<TraktWatchedTitle>>(
                [new TraktWatchedTitle(MediaType.Movie, 1, "refreshed", 2026, startAt)]);
        }

        public Task<IReadOnlyList<TraktRatedTitle>> GetRatedAsync(
            string accountId,
            MediaType mediaType,
            DateTimeOffset startAt,
            DateTimeOffset endAt,
            CancellationToken cancellationToken = default,
            bool includeShowMetadata = true) =>
            Task.FromResult<IReadOnlyList<TraktRatedTitle>>([]);
    }

    private sealed class BlockingYearReviewStore : IYearReviewStore
    {
        private readonly Dictionary<(string AccountId, int Year), YearReviewSnapshot> snapshots = [];

        public TaskCompletionSource<bool> WriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> AllowWrite { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<YearReviewSnapshot?> GetAsync(string accountId, int year, CancellationToken cancellationToken = default, bool includeShowMetadata = true) =>
            Task.FromResult(snapshots.GetValueOrDefault((accountId, year)));

        public async Task SetAsync(string accountId, YearReviewSnapshot value, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            WriteStarted.TrySetResult(true);
            await AllowWrite.Task;
            snapshots[(accountId, value.Year)] = value;
        }

        public Task RemoveAsync(string accountId, int year, CancellationToken cancellationToken = default)
        {
            snapshots.Remove((accountId, year));
            return Task.CompletedTask;
        }

        public Task RemoveAccountAsync(string accountId, CancellationToken cancellationToken = default)
        {
            foreach (var key in snapshots.Keys.Where(key => key.AccountId == accountId).ToArray())
            {
                snapshots.Remove(key);
            }

            return Task.CompletedTask;
        }
    }
}