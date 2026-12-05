const pad = document.querySelector('#pad');
const statusLine = document.querySelector('#status');
let state = 'idle';
let timer;
let start;
pad.onclick = () => {
  if (state === 'idle') {
    state = 'waiting';
    pad.textContent = '色が変わるまで待って…';
    statusLine.textContent = '';
    timer = setTimeout(() => {
      state = 'ready';
      pad.classList.add('ready');
      pad.textContent = '今！';
      start = performance.now();
    }, 1200 + Math.random() * 2200);
    return;
  }
  clearTimeout(timer);
  statusLine.textContent = state === 'ready'
    ? '反応時間 ' + Math.round(performance.now() - start) + ' ms'
    : 'フライング！ 色が変わってからタップしよう。';
  state = 'idle';
  pad.classList.remove('ready');
  pad.textContent = 'もう一度';
};
