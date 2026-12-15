(() => {
    const video = document.getElementById('maple-movie');
    const rate = document.getElementById('movie-rate');
    const tools = document.getElementById('movie-tools');
    const notice = document.getElementById('movie-notice');
    const message = document.getElementById('movie-message');

    function skip(seconds) {
        const ranges = video.seekable;
        if (!ranges.length) return;
        const target = video.currentTime + seconds;
        for (let i = 0; i < ranges.length; i++) {
            if (target < ranges.start(i)) {
                video.currentTime = seconds < 0 && i > 0 ? ranges.end(i - 1) : ranges.start(i);
                return;
            }
            if (target <= ranges.end(i)) {
                video.currentTime = target;
                return;
            }
        }
        video.currentTime = ranges.end(ranges.length - 1);
    }

    function refresh() {
        const error = video.error;
        tools.hidden = Boolean(error);
        notice.hidden = !error;
        if (!error) {
            message.textContent = '';
            return;
        }
        const reasons = {
            1: '動画の読み込みが中断されました。',
            2: '通信エラーが発生しました。接続状況を確認してください。',
            3: '動画データを正しく読み取れませんでした。',
            4: '動画を取得できないか、このブラウザーが動画形式に対応していません。'
        };
        message.textContent = '動画を再生できません。' + (reasons[error.code] || 'もう一度読み込んでください。');
    }

    document.getElementById('movie-rewind').addEventListener('click', () => skip(-10));
    document.getElementById('movie-forward').addEventListener('click', () => skip(10));
    document.getElementById('movie-retry').addEventListener('click', () => {
        video.load();
        refresh();
        video.focus();
    });
    rate.addEventListener('change', () => { video.playbackRate = Number(rate.value); });
    video.addEventListener('ratechange', () => { rate.value = String(video.playbackRate); });
    video.addEventListener('error', refresh);
    video.addEventListener('loadedmetadata', refresh);
    refresh();
})();
