// Please see documentation at https://learn.microsoft.com/aspnet/core/client-side/bundling-and-minification
// for details on configuring this project to bundle and minify static web assets.

// Write your JavaScript code.

$(document).ready(function () {

    const listMusic = [
        { title: "スポットレイト", artist: "稲葉曇", link: "https://youtu.be/STBoCK69vVQ" },
        { title: "1000年生きてる", artist: "いよわ", link: "https://youtu.be/3em-J9yYPAo" },
        { title: "個々々々々々人", artist: "Sohbana", link: "https://youtu.be/MJL9LuyX-Bk" },
        { title: "Penguin's Detour", artist: "林田匠", link: "https://youtu.be/Ka2IlKMNJzs" },
        { title: "散り散り ", artist: "読谷あかね", link: "https://youtu.be/Xn-JobZlsQo" },
        { title: "Ex-Otogibanashi", artist: "ryo(supercell)", link: "https://youtu.be/qbT7bBYz5YA" },
        { title: "ウルトラトレーラー", artist: "マサラダ", link: "https://youtu.be/Fhg3KsDkMJM" },
        { title: "KANPIECE", artist: "しらん", link: "https://youtu.be/wjTfXdRfHVQ" }
    ]

    let count = 0;
    var rnd = 0;
    setInterval(function () {
        count++; // 1秒ごとに数値を増やす
        document.getElementById("my-value").textContent = count;

        rnd = Math.floor(Math.random() * listMusic.length)

        let url = listMusic[rnd].link

        let randomMusic = document.getElementById('randomMusic');
        randomMusic.setAttribute('href', url)

    }, 1000); // 1000ミリ秒（1秒）ごとに実行

    /*
    setTimeout(function () {
        window.location.href = 'http://localhost';
    }, 5 * 1000);
	
    */

    addMusic(listMusic);

});



function addMusic(listMusic) {
    //表のエレメント取得
    const tbl = document.getElementById("tblMusic");
    listMusic.forEach(function (music) {
        //動画ID抽出
        splt = music.link.split("/");

        const row = document.createElement("tr");
        row.innerHTML = `<td class="tdMusic"><a style="align-item:right" class="linkYoutube" href="${music.link}" style="text-align:right">${music.title}/${music.artist} <img
					src="https://img.youtube.com/vi/${splt[3]}/maxresdefault.jpg" width="320" height="200"/></a></td>`

        //行追加
        tbl.appendChild(row);
    })


}