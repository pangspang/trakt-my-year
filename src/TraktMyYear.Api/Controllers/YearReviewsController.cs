using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Antiforgery;
using TraktMyYear.Application;
using TraktMyYear.Infrastructure;

namespace TraktMyYear.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/v1/year-reviews")]
public sealed class YearReviewsController(
    IYearReviewService yearReviewService,
    SimklExportService simklExportService,
    IOptions<TraktOptions> traktOptions,
    IAntiforgery antiforgery) : ControllerBase
{
    private static bool IsTraktRateLimit(HttpRequestException exception) =>
        (int?)exception.StatusCode is 420 or StatusCodes.Status429TooManyRequests;
    private static readonly JsonSerializerOptions RewindJson = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private string AccountId => User.FindFirstValue("account_id")
        ?? throw new TraktAccountNotConnectedException();

    /// <summary>Returns the title counts for a calendar year.</summary>
    [HttpGet("{year:int}")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    public async Task<ActionResult<YearReviewOverview>> GetOverview(
        int year,
        CancellationToken cancellationToken,
        [FromQuery] bool includeShowMetadata = true)
    {
        try
        {
            return Ok(await yearReviewService.GetOverviewAsync(AccountId, year, cancellationToken, includeShowMetadata));
        }
        catch (ArgumentOutOfRangeException exception)
        {
            return Problem(title: "The year is invalid.", detail: exception.Message, statusCode: StatusCodes.Status400BadRequest);
        }
        catch (TraktAccountNotConnectedException)
        {
            return Problem(title: "Application session expired.", detail: "Reconnect your Trakt account.", statusCode: StatusCodes.Status401Unauthorized);
        }
        catch (InvalidOperationException exception)
        {
            return Problem(title: "Trakt returned an invalid response.", detail: exception.Message, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (HttpRequestException exception)
        {
            return TraktRequestProblem(exception);
        }
    }

    /// <summary>Returns sorted and paginated movie titles for a calendar year.</summary>
    [HttpGet("{year:int}/movies")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    public Task<ActionResult<PagedYearReview>> GetMovies(
        int year,
        [FromQuery] YearReviewSort sort = YearReviewSort.Title,
        [FromQuery] SortDirection direction = SortDirection.Asc,
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 25,
        CancellationToken cancellationToken = default,
        [FromQuery] bool includeShowMetadata = true) =>
        GetTitles(year, MediaType.Movie, sort, direction, page, pageSize, cancellationToken, includeShowMetadata);

    /// <summary>Returns sorted and paginated show titles for a calendar year.</summary>
    [HttpGet("{year:int}/shows")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    public Task<ActionResult<PagedYearReview>> GetShows(
        int year,
        [FromQuery] YearReviewSort sort = YearReviewSort.Title,
        [FromQuery] SortDirection direction = SortDirection.Asc,
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 25,
        CancellationToken cancellationToken = default,
        [FromQuery] bool includeShowMetadata = true) =>
        GetTitles(year, MediaType.Show, sort, direction, page, pageSize, cancellationToken, includeShowMetadata);

    /// <summary>Exports all titles as spreadsheet CSV (default) or Simkl import CSV.</summary>
    /// <remarks>
    /// Use format=csv for the unchanged cached review, or format=simkl for year-selected watch
    /// history enriched with current personal ratings. LastEpWatched uses the episode from the
    /// latest watch in the selected year (S04E08). Unknown episodes, show status, notes, and
    /// unsupported IDs stay blank. Simkl files use UTC dates. Large Simkl downloads are ZIP
    /// archives containing independently importable CSV parts below 5 MB each.
    /// </remarks>
    [HttpGet("{year:int}/{mediaType}/export.csv")]
    [ProducesResponseType(typeof(void), StatusCodes.Status200OK, "text/csv", "application/zip")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> Export(
        int year,
        MediaType mediaType,
        [FromQuery] YearReviewSort sort = YearReviewSort.Title,
        [FromQuery] SortDirection direction = SortDirection.Asc,
        [FromQuery] string format = "csv",
        CancellationToken cancellationToken = default,
        [FromQuery] bool includeShowMetadata = true)
    {
        try
        {
            if (!Enum.IsDefined(mediaType) || !Enum.IsDefined(sort) || !Enum.IsDefined(direction)
                || !string.Equals(format, "csv", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(format, "simkl", StringComparison.OrdinalIgnoreCase))
            {
                return Problem(title: "Invalid export parameters.", detail: "Use a valid media type, sort, direction, and format (csv or simkl).", statusCode: StatusCodes.Status400BadRequest);
            }

            if (string.Equals(format, "simkl", StringComparison.OrdinalIgnoreCase))
            {
                Response.Headers.CacheControl = "no-store";
                var files = await simklExportService.ExportAsync(AccountId, year, mediaType, sort, direction, cancellationToken);
                var name = $"trakt-my-year-{year}-{mediaType.ToString().ToLowerInvariant()}-simkl";
                if (files.Count == 1)
                {
                    return File(files[0], "text/csv; charset=utf-8", $"{name}.csv");
                }

                using var buffer = new MemoryStream();
                using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
                {
                    for (var index = 0; index < files.Count; index++)
                    {
                        await using var entry = archive.CreateEntry($"{name}-part-{index + 1:D3}.csv").Open();
                        await entry.WriteAsync(files[index], cancellationToken);
                    }
                }

                return File(buffer.ToArray(), "application/zip", $"{name}.zip");
            }

            var items = await yearReviewService.GetAllTitlesAsync(AccountId, year, mediaType, sort, direction, cancellationToken, includeShowMetadata);
            var csv = new StringBuilder("mediaType,traktId,title,year,watchedAt,ratedAt,personalRating,posterUrl,traktUrl\r\n");
            foreach (var item in items)
            {
                csv.AppendJoin(',', Csv(item.MediaType.ToString()), item.TraktId.ToString(CultureInfo.InvariantCulture), Csv(item.Title),
                    item.Year?.ToString(CultureInfo.InvariantCulture) ?? string.Empty, Csv(item.WatchedAt?.ToString("O")),
                    Csv(item.RatedAt?.ToString("O")), item.PersonalRating?.ToString(CultureInfo.InvariantCulture) ?? string.Empty,
                    Csv(item.PosterUrl), Csv(item.TraktUrl));
                csv.Append("\r\n");
            }

            return File(Encoding.UTF8.GetBytes(csv.ToString()), "text/csv", $"trakt-my-year-{year}-{mediaType.ToString().ToLowerInvariant()}.csv");
        }
        catch (Exception exception) when (exception is ArgumentOutOfRangeException or TraktAccountNotConnectedException or InvalidOperationException or HttpRequestException or JsonException)
        {
            if (exception is HttpRequestException requestException
                && IsTraktRateLimit(requestException))
            {
                return TraktRateLimitProblem();
            }

            var status = exception switch
            {
                ArgumentOutOfRangeException => StatusCodes.Status400BadRequest,
                TraktAccountNotConnectedException => StatusCodes.Status401Unauthorized,
                _ => StatusCodes.Status502BadGateway
            };
            return Problem(title: "The year review could not be exported.",
                detail: status == StatusCodes.Status400BadRequest ? exception.Message : "The upstream data could not be exported safely. Reconnect or try again later.",
                statusCode: status);
        }
    }

    /// <summary>Exports all titles of one media type as a Personal Rewind JSON file.</summary>
    /// <remarks>
    /// Uses the cached year review (same data as the dashboard). The file is the only
    /// integration boundary with the stand-alone Personal Rewind viewer and contains personal
    /// viewing data: host it only where you are comfortable sharing it.
    /// </remarks>
    [HttpGet("{year:int}/{mediaType}/export.json")]
    [ProducesResponseType<RewindExportFile>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> ExportRewind(
        int year,
        MediaType mediaType,
        [FromQuery] YearReviewSort sort = YearReviewSort.Title,
        [FromQuery] SortDirection direction = SortDirection.Asc,
        CancellationToken cancellationToken = default,
        [FromQuery] bool includeShowMetadata = true)
    {
        try
        {
            if (!Enum.IsDefined(mediaType) || !Enum.IsDefined(sort) || !Enum.IsDefined(direction))
            {
                return Problem(title: "Invalid export parameters.", detail: "Use a valid media type, sort, and direction.", statusCode: StatusCodes.Status400BadRequest);
            }

            var snapshot = await yearReviewService.GetSnapshotAsync(AccountId, year, cancellationToken, includeShowMetadata);
            var export = RewindExportFile.Create(snapshot, mediaType, traktOptions.Value.Timezone, sort, direction);
            Response.Headers.CacheControl = "no-store";
            var bytes = JsonSerializer.SerializeToUtf8Bytes(export, RewindJson);
            return File(bytes, "application/json", RewindExportFile.FileName(year, mediaType));
        }
        catch (Exception exception) when (exception is ArgumentOutOfRangeException or TraktAccountNotConnectedException or InvalidOperationException or HttpRequestException or JsonException)
        {
            if (exception is HttpRequestException requestException
                && IsTraktRateLimit(requestException))
            {
                return TraktRateLimitProblem();
            }

            var status = exception switch
            {
                ArgumentOutOfRangeException => StatusCodes.Status400BadRequest,
                TraktAccountNotConnectedException => StatusCodes.Status401Unauthorized,
                _ => StatusCodes.Status502BadGateway
            };
            return Problem(title: "The year review could not be exported.",
                detail: status == StatusCodes.Status400BadRequest ? exception.Message : "The upstream data could not be exported safely. Reconnect or try again later.",
                statusCode: status);
        }
    }

    /// <summary>Returns a configurable ranked list using personal rating, title, and ID as tie-breakers.</summary>
    [HttpGet("{year:int}/{mediaType}/top")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    public async Task<ActionResult<TopYearReview>> GetTop(
        int year,
        MediaType mediaType,
        [FromQuery] int limit = 10,
        [FromQuery] decimal? minimumRating = null,
        CancellationToken cancellationToken = default,
        [FromQuery] bool includeShowMetadata = true)
    {
        try
        {
            return Ok(await yearReviewService.GetTopTitlesAsync(AccountId, year, mediaType, limit, minimumRating, cancellationToken, includeShowMetadata));
        }
        catch (ArgumentOutOfRangeException exception)
        {
            return Problem(title: "The top-list parameters are invalid.", detail: exception.Message, statusCode: 400);
        }
        catch (TraktAccountNotConnectedException)
        {
            return Problem(title: "Application session expired.", detail: "Reconnect your Trakt account.", statusCode: 401);
        }
        catch (InvalidOperationException exception)
        {
            return Problem(title: "Trakt returned an invalid response.", detail: exception.Message, statusCode: 502);
        }
        catch (HttpRequestException exception)
        {
            return TraktRequestProblem(exception);
        }
    }

    /// <summary>Invalidates and rebuilds the cached year review.</summary>
    [HttpPost("{year:int}/refresh")]
    [ProducesResponseType(typeof(YearReviewOverview), StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status502BadGateway)]
    public async Task<ActionResult<YearReviewOverview>> Refresh(
        int year,
        CancellationToken cancellationToken,
        [FromQuery] bool includeShowMetadata = true)
    {
        if (!await antiforgery.IsRequestValidAsync(HttpContext))
        {
            return Problem(title: "The anti-forgery token is missing or invalid.", statusCode: 400);
        }

        try
        {
            await yearReviewService.RefreshAsync(AccountId, year, cancellationToken, includeShowMetadata);
            return Ok(await yearReviewService.GetOverviewAsync(AccountId, year, cancellationToken, includeShowMetadata));
        }
        catch (ArgumentOutOfRangeException exception)
        {
            return Problem(title: "The year is invalid.", detail: exception.Message, statusCode: StatusCodes.Status400BadRequest);
        }
        catch (TraktAccountNotConnectedException)
        {
            return Problem(title: "Application session expired.", detail: "Reconnect your Trakt account.", statusCode: StatusCodes.Status401Unauthorized);
        }
        catch (InvalidOperationException exception)
        {
            return Problem(title: "Trakt returned an invalid response.", detail: exception.Message, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (HttpRequestException exception)
        {
            return TraktRequestProblem(exception);
        }
    }

    private async Task<ActionResult<PagedYearReview>> GetTitles(
        int year,
        MediaType mediaType,
        YearReviewSort sort,
        SortDirection direction,
        int page,
        int pageSize,
        CancellationToken cancellationToken,
        bool includeShowMetadata)
    {
        try
        {
            return Ok(await yearReviewService.GetTitlesAsync(
                AccountId,
                year,
                mediaType,
                sort,
                direction,
                page,
                pageSize,
                cancellationToken,
                includeShowMetadata));
        }
        catch (ArgumentOutOfRangeException exception)
        {
            return Problem(title: "The year or paging parameters are invalid.", detail: exception.Message, statusCode: StatusCodes.Status400BadRequest);
        }
        catch (TraktAccountNotConnectedException)
        {
            return Problem(title: "Application session expired.", detail: "Reconnect your Trakt account.", statusCode: StatusCodes.Status401Unauthorized);
        }
        catch (InvalidOperationException exception)
        {
            return Problem(title: "Trakt returned an invalid response.", detail: exception.Message, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (HttpRequestException exception)
        {
            return TraktRequestProblem(exception);
        }
    }

    private ObjectResult TraktRequestProblem(HttpRequestException exception) =>
        IsTraktRateLimit(exception)
            ? TraktRateLimitProblem()
            : Problem(title: "Trakt data could not be retrieved.",
                detail: "Trakt or the connection is temporarily unavailable. Wait a few minutes and try again. If the problem persists, reconnect your Trakt account.",
                statusCode: StatusCodes.Status502BadGateway);

    private ObjectResult TraktRateLimitProblem() =>
        Problem(
            title: "Trakt rate limit exceeded.",
            detail: "Trakt is temporarily limiting requests. Wait a little (a few minutes), then try again. Uncheck Extra show posters and synopses before loading to reduce API requests.",
            statusCode: StatusCodes.Status429TooManyRequests);

    private static string Csv(string? value) => value is null ? string.Empty : $"\"{value.Replace("\"", "\"\"")}\"";
}