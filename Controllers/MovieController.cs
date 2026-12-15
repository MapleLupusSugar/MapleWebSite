using System.Diagnostics;
using Microsoft.AspNetCore.Mvc;
using MapleWebApp.Models;
using Microsoft.AspNetCore.Authorization;

namespace MapleWebApp.Controllers;

public class MovieController : Controller
{
    public IActionResult Play()
    {
        return View();
    }

    public IActionResult StreamVideo() =>
        PhysicalFile(@"sample.mp4",
                     "video/mp4", enableRangeProcessing: true);

    [ResponseCache(Duration = 0, Location = ResponseCacheLocation.None, NoStore = true)]
    public IActionResult Error()
    {
        return View(new ErrorViewModel { RequestId = Activity.Current?.Id ?? HttpContext.TraceIdentifier });
    }
}
