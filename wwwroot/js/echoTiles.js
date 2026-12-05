const tiles = [...document.querySelectorAll('.tiles button')];
const start = document.querySelector('#start');
const statusLine = document.querySelector('#status');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let sequence = [];
let position = 0;
function lock(value) {
  tiles.forEach(tile => tile.disabled = value);
}
async function round() {
  lock(true);
  position = 0;
  sequence.push(Math.floor(Math.random() * tiles.length));
  statusLine.textContent = 'レベル ' + sequence.length + ' · 順番を覚えよう';
  await pause(650);
  for (const index of sequence) {
    tiles[index].classList.add('lit');
    await pause(500);
    tiles[index].classList.remove('lit');
    await pause(200);
  }
  statusLine.textContent = '同じ順番で押してください';
  lock(false);
}
start.onclick = () => {
  sequence = [];
  start.disabled = true;
  round();
};
tiles.forEach((tile, index) => tile.onclick = () => {
  if (index !== sequence[position]) {
    lock(true);
    statusLine.textContent = 'ゲーム終了 · ' + (sequence.length - 1) + ' レベルクリア';
    start.disabled = false;
    start.textContent = 'もう一度';
    return;
  }
  position++;
  if (position === sequence.length) round();
});
