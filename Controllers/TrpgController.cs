using System.Text;
using Microsoft.AspNetCore.Mvc;

namespace MapleWebApp.Controllers;

/// <summary>
/// TRPGバフ管理ツール（ブラウザ画面）と、BackEnd APIへの中継を担当する。
/// BackEndは直接外部公開せず、WebAppが通信窓口になる（TRPG_REQUIREMENTS_v0.2 / TRPG_API_DESIGN）。
/// </summary>
public class TrpgController : Controller
{
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IConfiguration _configuration;
    private readonly ILogger<TrpgController> _logger;

    public TrpgController(
        IHttpClientFactory httpClientFactory,
        IConfiguration configuration,
        ILogger<TrpgController> logger)
    {
        _httpClientFactory = httpClientFactory;
        _configuration = configuration;
        _logger = logger;
    }

    /// <summary>
    /// 戦闘一覧（ロビー）画面。/Trpg（ナビの Buff）と /Trpg/Lobby。
    /// 戦闘一覧APIがまだ無いため、カードは戦闘ID 1〜3 のサンプル固定で、
    /// 各戦闘IDのバフ管理画面へリンクする。
    /// TODO: 戦闘一覧APIができたら、ここで一覧を取得してViewへ渡すか、
    ///       画面側JSから /Trpg/Api/battles 等を叩く形に接続し、実データのカードに差し替える。
    /// </summary>
    public IActionResult Index()
    {
        return View("Lobby");
    }

    /// <summary>戦闘一覧（ロビー）画面。/Trpg/Lobby（Indexと同じ画面）。</summary>
    public IActionResult Lobby()
    {
        return View("Lobby");
    }

    /// <summary>
    /// バフ管理画面。/Trpg/Battle/{id}
    /// 戦闘IDはルートから受け取る。省略時は設定 Trpg:BattleId（既定1）。
    /// </summary>
    [Route("Trpg/Battle/{id:int?}")]
    public IActionResult Battle(int? id)
    {
        ViewData["BattleId"] = id ?? _configuration.GetValue<int?>("Trpg:BattleId") ?? 1;
        // ポーリング間隔（秒）。appsettings の Trpg:PollingIntervalSeconds で変更できる。
        var pollingSeconds = _configuration.GetValue<double?>("Trpg:PollingIntervalSeconds") ?? 2;
        ViewData["PollingIntervalSeconds"] =
            (pollingSeconds > 0 ? pollingSeconds : 2)
                .ToString(System.Globalization.CultureInfo.InvariantCulture);
        return View("Index");
    }

    /// <summary>
    /// /Trpg/Api/{path} を BackEnd の /api/trpg/{path} へそのまま中継する。
    /// 例: PUT /Trpg/Api/battles/1/effects -> PUT {Trpg:ApiBaseUrl}/api/trpg/battles/1/effects
    /// APIルートは戦闘ID配下に統一されている（battles/{battleId}/...）。
    /// </summary>
    [AcceptVerbs("GET", "PUT", "POST", "PATCH", "DELETE")]
    [Route("Trpg/Api/{**path}")]
    public async Task<IActionResult> ApiProxy(string? path, CancellationToken cancellationToken)
    {
        //設定値から、API送り先を取得　無いならエラ―出しとけ
        var baseUrl = _configuration["Trpg:ApiBaseUrl"];
        if (string.IsNullOrWhiteSpace(baseUrl))
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable,
                new { errorCode = "TRPG_API_NOT_CONFIGURED", errorMessage = "Trpg:ApiBaseUrl が設定されていません。" });
        }

        var target = $"{baseUrl.TrimEnd('/')}/api/trpg/{path}{Request.QueryString}";
        using var request = new HttpRequestMessage(new HttpMethod(Request.Method), target);

        if (Request.ContentLength is > 0)
        {
            using var reader = new StreamReader(Request.Body, Encoding.UTF8);
            var body = await reader.ReadToEndAsync(cancellationToken);
            request.Content = new StringContent(body, Encoding.UTF8, "application/json");
        }

        try
        {
            var client = _httpClientFactory.CreateClient("TrpgApi");
            using var response = await client.SendAsync(request, cancellationToken);
            var responseBody = await response.Content.ReadAsStringAsync(cancellationToken);
            var contentType = response.Content.Headers.ContentType?.ToString() ?? "application/json";
            return new ContentResult
            {
                StatusCode = (int)response.StatusCode,
                Content = responseBody,
                ContentType = contentType
            };
        }
        catch (HttpRequestException ex)
        {
            _logger.LogWarning(ex, "TRPG APIへの中継に失敗: {Target}", target);
            return StatusCode(StatusCodes.Status502BadGateway,
                new { errorCode = "TRPG_API_UNREACHABLE", errorMessage = "BackEnd APIに接続できませんでした。" });
        }
    }
}
