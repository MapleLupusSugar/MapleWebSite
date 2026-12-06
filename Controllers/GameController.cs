using System.Diagnostics;
using Microsoft.AspNetCore.Mvc;
using MapleWebApp.Models;

namespace MapleWebApp.Controllers;

public class GameController : Controller
{
    public IActionResult Game()
    {
        return View();
    }

    public IActionResult EchoTiles()
    {
        return View();
    }

    public IActionResult OrbitTap()
    {
        return View();
    }
    public IActionResult MeijoWars()
    {
        return View();
    }

    [ResponseCache(Duration = 0, Location = ResponseCacheLocation.None, NoStore = true)]
    public IActionResult Error()
    {
        return View(new ErrorViewModel { RequestId = Activity.Current?.Id ?? HttpContext.TraceIdentifier });
    }
}
