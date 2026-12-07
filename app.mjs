/**
 * One screen: a choice of board, your rank on it, a game with a bot of that rank, then the result and territory.
 * Each board — 9 × 9, 13 × 13, 19 × 19 — keeps its own rank, its own game going and its own played games.
 */
import { play, replay, startPosition, isLegal } from './rules.mjs';
import { boards, chooseBotMove, evenKomi, finalOwnership, gtpOf, rankText, sizes, startKyu } from './bot.mjs';
import { countGame } from './score.mjs';
import { createBackend } from './backend.mjs';
import { listenForSound, playStone, setSoundOn, soundOn } from './sound.mjs';
import { gameFileName, gameSgf, saveFile, zipFiles } from './games.mjs';

const historyLimit = 5000;
/** The build of the page-only version, to tell whether the phone runs the latest. */
const version = document.querySelector('meta[name="ladder-version"]')?.content ?? '';
const botPause = 400;

const backend = createBackend();
const { engine } = backend;
const root = document.getElementById('app');
// With no saved games every board starts at 30 kyu, and the first screen is 9 × 9.
const firstBoard = () => ({ kyu: startKyu, game: null, history: [] });
const firstState = () => ({ version: 2, size: sizes[0], boards: Object.fromEntries(sizes.map((size) => [size, firstBoard()])) });
let state = firstState();
/** The board on screen: its saved rank, game and history, and its scale. */
const here = () => state.boards[state.size];
const scale = () => boards[state.size];
/** Grows when the screen moves to another board or another screen's state: an answer for the old one is dropped. */
let epoch = 0;
/** What runs now: 'bot' while the bot picks a move, 'count' while KataGo counts the end. */
let busy = '';
/** KataGo failed; the game waits for «Повторить». */
let problem = '';
/** A one-line remark: an illegal move or a failed save. */
let note = '';
let ghost = null;
/** A finger is down on the board: its ghost stone gets guide lines. */
let aiming = false;
/** The bot's net downloading in the page-only build: `{ loaded, total }`, or null. */
let download = null;
let resignAsked = false;
/** 'game' — the board; 'games' — the list of played games. */
let screen = 'game';
/** The game whose «Удалить» was pressed once (its date), or 'all'; the second press deletes. */
let deleteAsked = '';

/** One board's saved part, or null when it does not hold up. */
function validBoard(value, size) {
  const { strongestKyu, lowestKyu } = boards[size];
  if (!value || typeof value !== 'object') return null;
  if (!Number.isInteger(value.kyu) || value.kyu < strongestKyu || value.kyu > lowestKyu) return null;
  const game = value.game ?? null;
  if (game !== null) {
    if (typeof game !== 'object' || ![1, 2].includes(game.color) || !Array.isArray(game.moves)) return null;
    if (!['playing', 'over'].includes(game.status) || !Number.isInteger(game.kyu)) return null;
    game.size = size;
    game.stones ??= [];
    game.komi ??= evenKomi;
    if (!Array.isArray(game.stones) || typeof game.komi !== 'number') return null;
    try { replay(size, game.moves, game.stones); } catch { return null; }
  }
  return { kyu: value.kyu, game, history: Array.isArray(value.history) ? value.history : [] };
}
function validState(value) {
  if (!value || typeof value !== 'object' || value.version !== 2 || !sizes.includes(value.size)) return null;
  const saved = {};
  for (const size of sizes) {
    saved[size] = value.boards?.[size] === undefined ? firstBoard() : validBoard(value.boards[size], size);
    if (!saved[size]) return null;
  }
  return { version: 2, size: value.size, boards: saved };
}

/* The game */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gamePosition = () => replay(state.size, here().game.moves, here().game.stones);
const yourTurn = () => here().game?.status === 'playing' && !busy && !problem && gamePosition().toPlay === here().game.color;
/** The answer is still for the game on screen. */
const current = (game, since) => here().game === game && epoch === since;
const save = () => backend.save(state);

/** Even games alternate colors; with a handicap you are black. */
function startGame() {
  const board = here();
  const last = board.game;
  const { stones, komi } = scale().handicapFor(board.kyu);
  const handicap = stones > 0 || komi !== evenKomi;
  const color = handicap || !last ? 1 : 3 - last.color;
  board.game = { size: state.size, kyu: board.kyu, color, stones: scale().handicapStones(stones), komi, moves: [], status: 'playing', end: null };
  note = '';
  problem = '';
  save();
  render();
  continueGame();
}
/** The bot moves when it is its turn; two passes end the game. */
function continueGame() {
  const { game } = here();
  if (game?.status !== 'playing') return;
  const current = gamePosition();
  if (current.passes >= 2) finishGame('count');
  else if (current.toPlay !== game.color) botTurn();
}
function addMove(point) {
  here().game.moves.push(point);
  if (point !== null) playStone();
  save();
}
function userMove(point) {
  if (!yourTurn()) return;
  if (point !== null) {
    try { play(gamePosition(), point); } catch (error) {
      note = error.message;
      render();
      return;
    }
  }
  note = '';
  ghost = null;
  resignAsked = false;
  addMove(point);
  render();
  continueGame();
}
async function botTurn() {
  const { game } = here();
  const since = epoch;
  busy = 'bot';
  render();
  try {
    const [point] = await Promise.all([chooseBotMove(engine, game, gamePosition(), scale().botFor(game.kyu)), pause(botPause)]);
    if (!current(game, since)) return;
    busy = '';
    addMove(point);
  } catch (error) {
    if (!current(game, since)) return;
    busy = '';
    problem = error.message;
    render();
    return;
  }
  render();
  continueGame();
}
async function finishGame(how) {
  const board = here();
  const { game } = board;
  const since = epoch;
  let end = { how, winner: 3 - game.color };
  if (how === 'count') {
    busy = 'count';
    render();
    try {
      const ownership = await finalOwnership(engine, game);
      if (!current(game, since)) return;
      end = { how, ...countGame(ownership, gamePosition(), game.komi) };
    } catch (error) {
      if (!current(game, since)) return;
      busy = '';
      problem = error.message;
      render();
      return;
    }
    busy = '';
  }
  end.kyuAfter = scale().nextKyu(game.kyu, end.winner === game.color);
  board.kyu = end.kyuAfter;
  game.status = 'over';
  game.end = end;
  board.history.push({
    date: new Date().toISOString(),
    kyu: game.kyu,
    color: game.color,
    handicap: game.stones.length,
    komi: game.komi,
    moves: game.moves.map((point) => gtpOf(point, game.size)).join(' '),
    winner: end.winner,
    margin: end.margin ?? null,
    how,
  });
  if (board.history.length > historyLimit) board.history.splice(0, board.history.length - historyLimit);
  resignAsked = false;
  save();
  render();
}
/** Moves are black's and white's in turn from the first; with handicap stones white moves first. */
const moverOf = (game, index) => ((index + (game.stones.length ? 1 : 0)) % 2 ? 2 : 1);
/** Where an undo cuts the game: before your last move, so it takes back the bot's answer too; -1 when you have not moved. */
const undoCut = (game) => game.moves.findLastIndex((_, index) => moverOf(game, index) === game.color);
/** Takes back your last move and the bot's answer; again and again, back to the start of the game. */
function undo() {
  if (!yourTurn()) return;
  const cut = undoCut(here().game);
  if (cut < 0) return;
  here().game.moves.length = cut;
  note = '';
  ghost = null;
  resignAsked = false;
  save();
  render();
}
function resign() {
  if (!yourTurn()) return;
  if (!resignAsked) {
    resignAsked = true;
    render();
    return;
  }
  finishGame('resign');
}
function retry() {
  problem = '';
  render();
  continueGame();
}
/** Another board: its own rank and its own game, which goes on where it was left. */
function chooseBoard(size) {
  if (size === state.size) return;
  state.size = size;
  epoch++;
  busy = '';
  problem = '';
  note = '';
  ghost = null;
  resignAsked = false;
  save();
  render();
  continueGame();
}

/* The board */
const svgSpace = 'http://www.w3.org/2000/svg';
const cell = 64;
const stoneRadius = cell * 0.47;
/**
 * Each board as it is drawn. 9 × 9 has coordinates around it. 13 × 13 and 19 × 19 have none: the margin holds only
 * the edge stones, so the points are as big as the screen allows; a phone's points there are small, so a finger
 * carrying a stone also lights its row and column and aims at least 40 screen pixels above itself.
 */
const looks = {
  9: { edge: cell * 0.95, line: 1.4, star: 4.5, stars: [20, 24, 56, 60, 40], letters: 'ABCDEFGHJ', guides: false, liftPixels: 0 },
  13: { edge: cell * 0.6, line: 2, star: 5.5, stars: [42, 48, 120, 126, 84], letters: '', guides: true, liftPixels: 40 },
  19: { edge: cell * 0.6, line: 2, star: 5.5, stars: [60, 66, 72, 174, 180, 186, 288, 294, 300], letters: '', guides: true, liftPixels: 40 },
};
let boardSize = sizes[0];
let look = looks[boardSize];
let edge = look.edge;
let boardSide = 0;
/** The drawing follows the board on screen. */
function drawFor(size) {
  boardSize = size;
  look = looks[size];
  edge = look.edge;
  boardSide = edge * 2 + cell * (size - 1);
}
const center = (index) => edge + index * cell;
const inks = { 1: '#0e0f11', 2: '#f7f6f1' };

function svgNode(tag, attributes = {}, text = null) {
  const node = document.createElementNS(svgSpace, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== null) node.textContent = text;
  return node;
}
function stoneNode(point, color, opacity = 1) {
  const x = center(point % boardSize);
  const y = center(Math.floor(point / boardSize));
  const group = svgNode('g', { opacity });
  group.append(svgNode('circle', { cx: x + 1, cy: y + 2.5, r: stoneRadius, fill: '#28190a', opacity: 0.35 }));
  group.append(svgNode('circle', { cx: x, cy: y, r: stoneRadius, fill: `url(#stone-${color})` }));
  return group;
}
function drawBoard(svg, shown, owners) {
  svg.replaceChildren();
  const defs = svgNode('defs');
  for (const [color, stops] of [[1, [['0%', '#5b5e63'], ['55%', '#1c1d20'], ['100%', '#0e0f11']]], [2, [['0%', '#ffffff'], ['60%', '#efede6'], ['100%', '#c8c5ba']]]]) {
    const gradient = svgNode('radialGradient', { id: `stone-${color}`, cx: '36%', cy: '30%', r: '75%' });
    for (const [offset, ink] of stops) gradient.append(svgNode('stop', { offset, 'stop-color': ink }));
    defs.append(gradient);
  }
  svg.append(defs, svgNode('rect', { width: boardSide, height: boardSide, rx: 10, fill: '#ddb56c' }));
  const first = center(0);
  const last = center(boardSize - 1);
  let lines = '';
  for (let i = 0; i < boardSize; i++) lines += `M${first} ${center(i)}H${last}M${center(i)} ${first}V${last}`;
  svg.append(svgNode('path', { d: lines, stroke: '#6e5228', 'stroke-width': look.line, fill: 'none' }));
  for (const point of look.stars) svg.append(svgNode('circle', { cx: center(point % boardSize), cy: center(Math.floor(point / boardSize)), r: look.star, fill: '#5a4320' }));
  if (look.letters) {
    const labels = svgNode('g', { fill: '#5a4320', 'font-size': 17, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-family': 'ui-monospace, Menlo, monospace' });
    for (let i = 0; i < boardSize; i++) {
      for (const at of [edge * 0.36, boardSide - edge * 0.36]) {
        labels.append(svgNode('text', { x: center(i), y: at }, look.letters[i]), svgNode('text', { x: at, y: center(i) }, boardSize - i));
      }
    }
    svg.append(labels);
  }
  if (ghost !== null && aiming && look.guides) {
    const x = center(ghost % boardSize);
    const y = center(Math.floor(ghost / boardSize));
    svg.append(svgNode('path', { d: `M${first} ${y}H${last}M${x} ${first}V${last}`, stroke: '#fff4d6', 'stroke-width': 5, 'stroke-opacity': 0.75, fill: 'none' }));
  }
  shown.board.forEach((color, point) => {
    if (color) svg.append(stoneNode(point, color, owners?.[point] ? 0.45 : 1));
  });
  if (ghost !== null) svg.append(stoneNode(ghost, here().game.color, 0.5));
  if (owners) {
    owners.forEach((owner, point) => {
      if (!owner) return;
      const side = cell * (shown.board[point] ? 0.3 : 0.36);
      svg.append(svgNode('rect', { x: center(point % boardSize) - side / 2, y: center(Math.floor(point / boardSize)) - side / 2, width: side, height: side, fill: inks[owner], stroke: inks[3 - owner], 'stroke-opacity': 0.5, 'stroke-width': 1.2 }));
    });
  }
  if (shown.last !== null && !owners) {
    const point = shown.last;
    svg.append(svgNode('circle', { cx: center(point % boardSize), cy: center(Math.floor(point / boardSize)), r: stoneRadius * 0.55, fill: 'none', stroke: inks[3 - shown.board[point]], 'stroke-width': 3 }));
  }
}
/**
 * A finger aims this far above itself, so it does not cover the stone it carries: three quarters of a point, and on
 * the boards with small points at least 40 screen pixels, about a fingertip.
 */
const fingerLift = 0.75;
function pointAt(svg, event) {
  const matrix = svg.getScreenCTM();
  if (!matrix) return null;
  const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  const lift = event.pointerType === 'touch' ? Math.max(cell * fingerLift, look.liftPixels / Math.abs(matrix.a)) : 0;
  const x = Math.round((local.x - edge) / cell);
  const y = Math.round((local.y - lift - edge) / cell);
  return x >= 0 && y >= 0 && x < boardSize && y < boardSize ? y * boardSize + x : null;
}
function boardView(shown) {
  const { game } = here();
  const owners = game?.status === 'over' ? game.end.owners ?? null : null;
  const svg = svgNode('svg', { id: 'board', viewBox: `0 0 ${boardSide} ${boardSide}`, role: 'img', 'aria-label': `Доска ${boardSize} × ${boardSize}` });
  const active = yourTurn();
  svg.classList.toggle('active', active);
  drawBoard(svg, shown, owners);
  if (active) {
    // A mouse shows the ghost stone on hover. A finger shows it while pressed, three quarters of a point above
    // itself, and drags it about; the stone lands where the ghost is when the finger lifts, and a ghost
    // off the board puts nothing.
    let pressed = false;
    const showGhost = (event) => {
      const point = pointAt(svg, event);
      const next = point !== null && isLegal(shown, point) ? point : null;
      if (next === ghost) return;
      ghost = next;
      drawBoard(svg, shown, owners);
    };
    svg.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      pressed = true;
      aiming = event.pointerType !== 'mouse';
      try { svg.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
      showGhost(event);
    });
    svg.addEventListener('pointermove', (event) => {
      if (pressed || event.pointerType === 'mouse') showGhost(event);
    });
    svg.addEventListener('pointerup', (event) => {
      if (!pressed) return;
      pressed = false;
      aiming = false;
      const point = pointAt(svg, event);
      if (point !== null) userMove(point);
      else if (ghost !== null) {
        ghost = null;
        drawBoard(svg, shown, owners);
      }
    });
    const drop = () => {
      pressed = false;
      aiming = false;
      if (ghost === null) return;
      ghost = null;
      drawBoard(svg, shown, owners);
    };
    svg.addEventListener('pointercancel', drop);
    svg.addEventListener('pointerleave', (event) => {
      if (!pressed && event.pointerType === 'mouse') drop();
    });
  }
  const area = el('div', 'board-area');
  area.append(svg);
  return area;
}

/* The panel */
const numberText = (value) => value.toLocaleString('ru-RU').replace('-', '−');
const sideName = { 1: 'Чёрные', 2: 'Белые' };
function el(tag, className = '', text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}
function button(label, className, action, disabled = false) {
  const node = el('button', className, label);
  node.type = 'button';
  node.disabled = disabled;
  node.addEventListener('click', action);
  return node;
}
const stoneWord = (count) => (count < 5 ? 'камня' : 'камней');
/** The handicap of a game in words, empty for an even game. */
function handicapText({ stones, komi }) {
  if (!stones.length && komi === evenKomi) return '';
  const parts = stones.length ? [`${stones.length} ${stoneWord(stones.length)}`] : [];
  parts.push(`коми ${numberText(komi)}`);
  return `Фора: ${parts.join(', ')}`;
}
function playerRow(color, name, prisoners) {
  const row = el('div', 'player');
  row.append(el('span', `stone-mark ${color === 1 ? 'black' : 'white'}`), el('span', 'name', name), el('span', 'prisoners', `пленные ${prisoners}`));
  return row;
}
const megabytes = (bytes) => Math.round(bytes / 1e6);
/** The first start of the page-only build downloads the bot's net once. */
function downloadText() {
  if (!download) return '';
  if (download.preparing) return 'Готовлю бота…';
  const total = download.total ? ` из ${megabytes(download.total)}` : '';
  return `Загружаю бота: ${megabytes(download.loaded)}${total} МБ, только в первый раз`;
}
function statusText(shown) {
  if (busy && download) return downloadText();
  if (busy === 'bot') return 'Бот думает…';
  if (busy === 'count') return 'Считаем территорию…';
  if (shown.passes === 1) return 'Бот спасовал. Твой пас в ответ закончит партию.';
  return 'Твой ход';
}
function countTable({ sides }) {
  const table = el('table', 'count');
  const rows = [
    ['', sideName[1], sideName[2]],
    ['Территория', sides[1].territory, sides[2].territory],
    ['Пленные', sides[1].prisoners, sides[2].prisoners],
    ['Коми', '', numberText(sides[2].komi)],
    ['Итого', numberText(sides[1].total), numberText(sides[2].total)],
  ];
  rows.forEach((cells, index) => {
    const row = el('tr', index === rows.length - 1 ? 'total' : '');
    cells.forEach((value, column) => row.append(el(index === 0 || column === 0 ? 'th' : 'td', '', String(value))));
    table.append(row);
  });
  return table;
}
function resultBlock(game) {
  const { end } = game;
  const won = end.winner === game.color;
  const block = el('section', 'result');
  const head = el('div', 'verdict-line');
  head.append(el('p', `verdict ${won ? 'won' : 'lost'}`, won ? 'Победа' : 'Поражение'),
    el('p', 'margin', end.how === 'resign' ? 'Ты сдался' : `${sideName[end.winner]} +${numberText(end.margin)}`));
  block.append(head);
  if (end.how !== 'resign') block.append(countTable(end));
  const moved = end.kyuAfter !== game.kyu;
  block.append(el('p', 'rank-change', moved ? `Ранг: ${rankText(game.kyu)} → ${rankText(end.kyuAfter)}` : `Ранг остался ${rankText(game.kyu)}`));
  return block;
}
const sizeName = (size) => `${size} × ${size}`;
/** The three boards in a row; the one on screen is marked. */
function boardChoice() {
  const row = el('div', 'sizes');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Доска');
  for (const size of sizes) {
    const chosen = size === state.size;
    const node = button(sizeName(size), chosen ? 'size chosen' : 'size', () => chooseBoard(size));
    node.setAttribute('aria-pressed', String(chosen));
    row.append(node);
  }
  return row;
}
function sidePanel(shown) {
  const board = here();
  const { game } = board;
  const { botFloorKyu } = scale();
  const side = el('aside', 'side');
  const rank = el('div', 'rank');
  rank.append(el('span', 'rank-label', 'Твой ранг'), el('span', 'rank-value', rankText(board.kyu)),
    button(`Партии · ${board.history.length}`, 'link games-link', openGames));
  // Two parts: the board, rank and players with the button that starts a game, then the game's state and actions.
  // Side by side on a wide upright screen, so the panel is short and the board keeps the whole width; elsewhere one
  // column, as if the parts were not there, with the start button moved back under the game's state (style.css).
  const head = el('div', 'side-part');
  const body = el('div', 'side-part');
  side.append(head, body);
  head.append(boardChoice(), rank);
  if (!game) {
    body.append(el('p', 'muted', `Партия ${sizeName(state.size)} с ботом твоего ранга. Победа поднимает ранг на ступень, поражение опускает. Слабее ${rankText(botFloorKyu)} бот играет как ${rankText(botFloorKyu)} и даёт фору. У каждой доски свой ранг.`));
    head.append(button('Начать партию', 'primary start', startGame));
  } else {
    const players = el('div', 'players');
    players.append(playerRow(game.color, 'Ты', shown.captured[game.color]), playerRow(3 - game.color, `Бот · ${rankText(Math.min(game.kyu, botFloorKyu))}`, shown.captured[3 - game.color]));
    head.append(players);
    const handicap = handicapText(game);
    if (handicap) head.append(el('p', 'handicap', handicap));
    if (game.status === 'over') {
      body.append(resultBlock(game));
      head.append(button('Новая партия', 'primary start', startGame));
    } else if (problem) {
      body.append(el('p', 'status error', `KataGo не ответил: ${problem}`), button('Повторить', 'primary', retry));
    } else {
      const actions = el('div', 'actions');
      const open = yourTurn();
      actions.append(button('Ход назад', 'outline', undo, !open || undoCut(game) < 0),
        button('Пас', 'outline', () => userMove(null), !open),
        button(resignAsked ? 'Точно сдаться?' : 'Сдаться', resignAsked ? 'outline danger' : 'outline', resign, !open));
      const status = el('p', 'status', statusText(shown));
      if (busy && download) status.id = 'download';
      body.append(status, actions);
    }
  }
  if (download && !busy) body.append(Object.assign(el('p', 'muted', downloadText()), { id: 'download' }));
  if (note) body.append(el('p', 'note', note));
  const rules = el('p', 'rules muted', `${sizeName(state.size)} · японские правила · коми ${numberText(game?.komi ?? evenKomi)}${version ? ` · версия ${version}` : ''}`);
  rules.append(' · ', button(soundOn() ? 'выключить звук' : 'включить звук', 'link', toggleSound));
  body.append(rules);
  return side;
}
function toggleSound() {
  setSoundOn(!soundOn());
  render();
}

/* The played games: a list to save as SGF files or delete. */
/** Files keep the board in their names: `g9-…`, `g13-…`, `g19-…`. */
const filePrefix = () => `g${state.size}`;
const appName = 'G Ladder';
const monthDate = { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' };
function plural(count, one, few, many) {
  const tens = count % 100;
  const ones = count % 10;
  if (tens >= 11 && tens <= 14) return many;
  return ones === 1 ? one : ones >= 2 && ones <= 4 ? few : many;
}
const sgfOf = (entry) => {
  const { size, handicapStones, botFloorKyu } = scale();
  return gameSgf(entry, { size, stones: handicapStones(entry.handicap).map((point) => gtpOf(point, size)), botKyu: Math.min(entry.kyu, botFloorKyu), app: appName });
};
function saveGame(entry) {
  saveFile(gameFileName(entry, filePrefix()), sgfOf(entry), 'application/x-go-sgf');
}
function saveAllGames() {
  const files = here().history.map((entry) => ({ name: gameFileName(entry, filePrefix()), text: sgfOf(entry), date: new Date(entry.date) }));
  const today = new Date();
  const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  saveFile(`${filePrefix()}-games-${day}.zip`, zipFiles(files), 'application/zip');
}
function deleteGames(key) {
  if (deleteAsked !== key) {
    deleteAsked = key;
    render();
    return;
  }
  deleteAsked = '';
  here().history = key === 'all' ? [] : here().history.filter((entry) => entry.date !== key);
  save();
  render();
}
function openGames() {
  screen = 'games';
  deleteAsked = '';
  render();
}
function closeGames() {
  screen = 'game';
  deleteAsked = '';
  render();
}
function gameRow(entry) {
  const won = entry.winner === entry.color;
  const row = el('li', 'game-row');
  const text = el('div', 'game-text');
  const head = el('p', 'game-head');
  head.append(el('span', `game-verdict ${won ? 'won' : 'lost'}`, won ? 'Победа' : 'Поражение'),
    el('span', '', entry.how === 'resign' ? 'ты сдался' : entry.margin === 0 ? 'ничья' : `${sideName[entry.winner]} +${numberText(entry.margin)}`));
  const moves = entry.moves ? entry.moves.split(' ').filter((move) => move !== 'pass').length : 0;
  const handicap = handicapText({ stones: scale().handicapStones(entry.handicap), komi: entry.komi });
  const details = [
    new Date(entry.date).toLocaleString('ru-RU', monthDate),
    `ты ${entry.color === 1 ? 'чёрными' : 'белыми'}`,
    rankText(entry.kyu),
    `${moves} ${plural(moves, 'ход', 'хода', 'ходов')}`,
  ];
  if (handicap) details.push(handicap.toLowerCase());
  text.append(head, el('p', 'game-details muted', details.join(' · ')));
  const asked = deleteAsked === entry.date;
  const actions = el('div', 'game-actions');
  actions.append(button('SGF', 'outline small', () => saveGame(entry)),
    button(asked ? 'Точно удалить?' : 'Удалить', asked ? 'outline small danger' : 'outline small', () => deleteGames(entry.date)));
  row.append(text, actions);
  return row;
}
function gamesView() {
  const view = el('section', 'games');
  const head = el('div', 'games-head');
  const count = here().history.length;
  head.append(el('h1', '', `Партии ${sizeName(state.size)}`), button('К игре', 'outline', closeGames));
  view.append(head);
  if (!count) {
    view.append(el('p', 'muted', 'Сыгранных партий пока нет.'));
    return view;
  }
  const allAsked = deleteAsked === 'all';
  const actions = el('div', 'games-actions');
  actions.append(button(`Сохранить все (${count})`, 'primary', saveAllGames),
    button(allAsked ? 'Точно удалить все?' : 'Удалить все', allAsked ? 'outline danger' : 'outline', () => deleteGames('all')));
  view.append(actions, el('p', 'muted small-note', 'Файлы SGF открывает любая программа для го. Ранг от удаления не меняется.'));
  const list = el('ol', 'game-list');
  for (const entry of [...here().history].reverse()) list.append(gameRow(entry));
  view.append(list);
  return view;
}

function render() {
  root.classList.toggle('games-screen', screen === 'games');
  if (screen === 'games') {
    root.classList.remove('over');
    root.replaceChildren(gamesView());
    return;
  }
  drawFor(state.size);
  const shown = here().game ? gamePosition() : startPosition(state.size);
  root.classList.toggle('over', here().game?.status === 'over');
  root.replaceChildren(boardView(shown), sidePanel(shown));
}

/** Another screen moved on: this one shows its state and goes on from there. */
function adopt(fresh) {
  const next = validState(fresh);
  if (!next) return;
  state = next;
  epoch++;
  busy = '';
  problem = '';
  note = '';
  ghost = null;
  resignAsked = false;
  deleteAsked = '';
  render();
  continueGame();
}
function offlineView(message) {
  const box = el('section', 'offline');
  box.append(el('p', 'status', 'Нет связи с Mac'),
    el('p', 'muted', `Сервис ladder на Mac не ответил: ${message}. Mac должен быть включён и не спать.`),
    button('Повторить', 'primary', () => location.reload()));
  root.replaceChildren(box);
}

async function start() {
  let loaded;
  try {
    loaded = await backend.load();
  } catch (error) {
    offlineView(error instanceof TypeError ? 'нет ответа' : error.message);
    return;
  }
  const saved = validState(loaded.state);
  state = saved ?? firstState();
  note = loaded.error || (loaded.state && !saved ? 'Сохранение не прочитано, начато заново.' : '');
  backend.onSave((detail) => {
    if (detail.ok) return;
    note = `Не сохранено: ${detail.error}`;
    render();
  });
  backend.onConflict(adopt);
  // A phone keeps the page asleep in the background: on return it catches up with the other screens.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const fresh = await backend.refresh().catch(() => null);
    if (fresh) adopt(fresh);
  });
  listenForSound();
  // Progress changes only its own line: a full redraw would break a stone being dragged.
  backend.onEngineProgress?.((progress) => {
    const started = !download !== !progress;
    download = progress;
    if (started) render();
    else document.getElementById('download')?.replaceChildren(downloadText());
  });
  backend.warmUp?.().catch(() => { /* the first move shows the error */ });
  render();
  continueGame();
}
start();
