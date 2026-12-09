(() => {
    const video = document.getElementById('maple-movie');
    const rate = document.getElementById('movie-rate');
    document.getElementById('movie-rewind').addEventListener('click', () => {
        if (video.seekable.length) video.currentTime = Math.max(video.seekable.start(0), video.currentTime - 10);
    });
    rate.addEventListener('change', () => { video.playbackRate = Number(rate.value); });
    video.addEventListener('ratechange', () => { rate.value = String(video.playbackRate); });
    document.getElementById('movie-tools').hidden = false;
})();
