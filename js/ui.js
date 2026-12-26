import { CONFIG, PLAYER_ORDER } from './config.js';
import {
  newGame, legalPlayerMoves, playerMove, passTurn, runEnemyTurn, previewEnemyMoves,
  currentPlayer, playerPiece, canPass, isDropping, boardFx, buildGrid, attackedSquares, isArmy, isColored,
  spawnRate, averageSpawnValue, spawnRound, cleanSpawnBonus, cloneGame, sqName,
} from './engine.js';
import { Table, COLORS, randomRoom, rosterMessage, frameFx } from './netplay.js';
import { Net } from './net.js';

const GLYPH = { K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞', P: '♟' };
const VS15 = '︎'; // ask for text (not emoji) presentation
const DUST_COLORS = {
  white: ['#fbf8ef', '#e2ddcf', '#cfc8b6'],
  black: ['#111', '#2b2b2b', '#444'],
  red: ['#d63a2f', '#a82a21', '#f0675d'],
  blue: ['#2f6fd6', '#1f4fa0', '#6b9bec'],
  yellow: ['#e8c21c', '#b8960f', '#f5da5c'],
  green: ['#2fa84f', '#1f7a38', '#64cf82'],
};
const SVGNS = 'http://www.w3.org/2000/svg';
const A = CONFIG.animation;

const $ = (id) => document.getElementById(id);
const boardEl = $('board');
const piecesEl = $('pieces');
const dustEl = $('dust');
const arrowsEl = $('arrows');
const fxEl = $('fx');
const linesEl = $('lines');

let game;            // what this screen shows (a copy; never the table's own object)
let table;           // solo and host: the authoritative game. Guests have none.
let busy = false;    // animations are playing
let enemyAnimating = false;
let armyMoving = 'white'; // which army's moves are playing, for the turn banner
let lastEnemySquares = new Set();
const pieceEls = new Map(); // piece id -> element
const dustEls = new Map(); // dust seed -> <g>

// Network play. role: 'solo' | 'host' | 'guest'.
let role = 'solo';
let net = null;
let room = '';
let roster = [];     // [{ id, name, host, colors: [...] }], the host's list, mirrored to guests
let waiting = false; // guest: a request is on its way to the host
let lost = '';       // guest: why the connection is gone, while this screen tries to get it back
let opening = false; // host: the room is still being reopened; the host can play meanwhile
const seats = new Map(); // host: player key -> the colors they last had, for when they come back
let undoInfo = { undo: 0, undoColor: null, undoAt: null, v: 0 };
let latest = null;   // the state at the end of the last message (what a solo game resumes from)

// Replay. record holds every state this screen has shown since the game began (or since it
// joined): [{ state, enemy }], each state carrying the events that led to it. Once the game is
// over the player can step through it; replay = { i, playing } is where they are.
let record = [];
let replay = null;
let hist = null;        // { start, moves }: the game's history as the table keeps it (see Table.history)
let newGameWaiting = false; // guest who was replaying when the host started a new game: offered a Join button
// Every state of the game from its history (a player joining mid-game gets the history so they
// can replay all of it). Falls back to just the current state if the history doesn't lead there.
function rebuildRecord(h, state) {
  if (!h) return [{ state }];
  try {
    const { frames } = Table.fromHistory(h.start, h.moves, h.spawnBonus);
    if (JSON.stringify(frames[frames.length - 1].state) === JSON.stringify(state)) return frames;
    console.warn('history does not match the game; replay starts here');
  } catch (e) { console.warn(e); }
  hist = null;
  return [{ state }];
}

const ended = () => record.length > 1 && record[record.length - 1].state.over;
const replayEnd = () => record.length - 1;
const inReplay = () => !!replay && replay.i < replayEnd();
// Each frame's effects, worked out once (record entries are replaced, never changed, so this stays right).
const fxCache = new WeakMap();
function replayFx(i) {
  const f = record[i];
  if (!fxCache.has(f)) fxCache.set(f, frameFx(record, i));
  return fxCache.get(f);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function seedFromUrl() {
  const s = new URLSearchParams(location.search).get('seed');
  return s !== null && s !== '' && !isNaN(+s) ? (+s | 0) : undefined;
}

// Jump straight to a state, no animation (new game, joining, restart).
function showState(state) {
  game = state;
  lastEnemySquares = new Set();
  for (const el of pieceEls.values()) el.remove();
  pieceEls.clear();
  for (const el of dustEls.values()) el.remove();
  dustEls.clear();
  removeFloater();
  const url = new URL(location.href);
  url.searchParams.set('seed', game.seed);
  url.searchParams.delete('join');
  history.replaceState(history.state, '', url);
  render();
}

// ---------- every change goes through here ----------
// Messages from a Table are played one after another, on every screen, in the order they were made.
// Replay steps go through the same queue, so they never overlap a message.
let queue = Promise.resolve(), queued = 0;
function enqueue(task) {
  queued++;
  busy = true;
  queue = queue.then(task).catch((e) => console.error(e)).then(() => {
    if (--queued === 0) { busy = false; render(); }
  });
  return queue;
}

function show(msg) {
  if (msg.t === 'spawnBonus') { showSpawnBonus(msg.spawnBonus); return; }
  latest = msg.frames ? msg.frames[msg.frames.length - 1].state : msg.state;
  enqueue(async () => {
    if (replay) {
      // Something arrived mid-replay (in practice a new game): leave the replay at the final board.
      replay = null;
      showState(record[replayEnd()].state);
    }
    if (msg.t === 'play') {
      record.push(...msg.frames);
      if (hist) hist.moves.push(msg.move);
      await playFrames(msg.frames);
    } else if (msg.t === 'undo') {
      // Undo only reaches back through player moves, and each one made exactly one frame.
      if (record.length > 1) record.pop(); else record = [{ state: msg.state }];
      if (hist) hist.moves.pop();
      await showUndo(msg.state);
    } else {
      newGameWaiting = false;
      hist = msg.history || (msg.t === 'reset' ? { start: msg.state, moves: [] } : null);
      record = rebuildRecord(hist, msg.state);
      showState(msg.state);
    }
    undoInfo = { undo: msg.undo, undoColor: msg.undoColor, undoAt: msg.undoAt || null, v: msg.v };
  });
}

// The difficulty changed: nothing moves, but the current position now carries the new setting.
function showSpawnBonus(spawnBonus) {
  latest = { ...latest, spawnBonus };
  enqueue(async () => {
    const last = record[replayEnd()];
    record[replayEnd()] = { ...last, state: { ...last.state, spawnBonus } };
    if (hist) hist.spawnBonus = spawnBonus;
    game = { ...game, spawnBonus };
  });
}

// The host (or a solo player) made a change: send it to the guests and play it here.
function publish(msg) {
  if (role === 'host') { net.broadcast(msg); saveRoom(); }
  show(msg);
}

// This screen's player tried to do something.
function act(action) {
  if (role === 'guest') {
    if (waiting || lost) return;
    waiting = true;
    net.send({ t: 'req', action: { ...action, v: undoInfo.v } });
    render();
    return;
  }
  const res = table.apply(action, role === 'host' ? colorsOf(myId()) : null);
  if (res.error) { toast(res.error); return; }
  publish(res);
}

function restart(seed) {
  if (role === 'guest') return;
  publish(table.reset(newGame(seed, spawnBonus)));
}

const myId = () => (role === 'guest' ? net && net.id : 'host');
const colorsOf = (id) => new Set((roster.find((p) => p.id === id) || { colors: [] }).colors);
const mayMove = (color) => role === 'solo' || (!lost && !!color && colorsOf(myId()).has(color));
const controllers = (color) => roster.filter((p) => p.colors.includes(color)).map((p) => (p.id === myId() ? 'you' : p.name));

// ---------- board squares (static) ----------
const squares = [];
for (let row = 0; row < 8; row++) {
  for (let x = 0; x < 8; x++) {
    const y = 7 - row;
    const el = document.createElement('div');
    el.className = 'sq ' + ((x + y) % 2 === 0 ? 'dark' : 'light');
    if (y === 0) el.insertAdjacentHTML('beforeend', `<span class="coord file">${'abcdefgh'[x]}</span>`);
    if (x === 0) el.insertAdjacentHTML('beforeend', `<span class="coord rank">${y + 1}</span>`);
    el.addEventListener('click', () => onSquare(x, y));
    squares.push(el);
    boardEl.appendChild(el);
  }
}
const sqEl = (x, y) => squares[(7 - y) * 8 + x];

// ---------- piece elements ----------
function place(el, x, y) {
  el.style.left = `${x * 12.5}%`;
  el.style.top = `${(7 - y) * 12.5}%`;
}

function setGlyph(el, p) {
  const cls = isColored(p.side) ? `colored ${p.side}` : p.side;
  el.innerHTML = `<span class="piece ${cls}" title="${p.side} ${p.type}">${GLYPH[p.type]}${VS15}</span>`;
  el.dataset.qturns = '';
  el.dataset.type = p.type;
  el.dataset.side = p.side;
}

function pieceEl(p) {
  let el = pieceEls.get(p.id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'pc';
    piecesEl.appendChild(el);
    pieceEls.set(p.id, el);
    place(el, p.x, p.y);
  }
  if (el.dataset.type !== p.type || el.dataset.side !== p.side) setGlyph(el, p);
  const turns = p.queenTurns || 0;
  if (el.dataset.qturns !== String(turns)) {
    el.dataset.qturns = turns;
    el.querySelector('.qturns')?.remove();
    if (turns) el.insertAdjacentHTML('beforeend', `<span class="qturns" title="Queen for ${turns} more turn${turns > 1 ? 's' : ''}">${turns}</span>`);
  }
  return el;
}

function dropPiece(id) {
  const el = pieceEls.get(id);
  if (el) { el.remove(); pieceEls.delete(id); }
}

// ---------- dust ----------
function dustParticles(mark) {
  let s = mark.seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const cx = mark.x + 0.5, cy = 7 - mark.y + 0.5;
  const colors = DUST_COLORS[mark.side] || DUST_COLORS.white;
  const out = [];
  for (let i = 0; i < A.dustParticles; i++) {
    const ang = rnd() * Math.PI * 2, r = 0.08 + rnd() * 0.4;
    out.push({
      x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r * 0.9,
      r: 0.018 + rnd() * 0.035, color: colors[Math.floor(rnd() * colors.length)], o: 0.55 + rnd() * 0.4,
      fx: cx, fy: cy,
    });
  }
  return out;
}

function dustGroup(mark, animate) {
  const g = document.createElementNS(SVGNS, 'g');
  for (const pt of dustParticles(mark)) {
    const c = document.createElementNS(SVGNS, 'circle');
    c.setAttribute('cx', pt.x); c.setAttribute('cy', pt.y); c.setAttribute('r', pt.r);
    c.setAttribute('fill', pt.color); c.setAttribute('opacity', pt.o);
    if (mark.side === 'white') { c.setAttribute('stroke', 'rgba(0,0,0,0.35)'); c.setAttribute('stroke-width', '0.006'); }
    g.appendChild(c);
    if (animate) {
      const dx = pt.fx - pt.x, dy = pt.fy - pt.y;
      c.animate([
        { transform: `translate(${dx}px, ${dy}px) scale(1.6)`, opacity: 1 },
        { transform: 'translate(0px, 0px) scale(1)', opacity: pt.o },
      ], { duration: 450 + Math.random() * 250, easing: 'cubic-bezier(.2,.8,.3,1)' });
    }
  }
  dustEl.appendChild(g);
  dustEls.set(mark.seed, g);
}

function burst(captured) {
  dropPiece(captured.id);
  const mark = { x: captured.x, y: captured.y, side: captured.side, seed: captured.id * 7919 };
  if (!dustEls.has(mark.seed)) dustGroup(mark, true);
}

function syncDust() {
  const keep = new Set(game.dust.map((d) => d.seed));
  for (const [seed, g] of dustEls) if (!keep.has(seed)) { g.remove(); dustEls.delete(seed); }
  for (const d of game.dust) if (!dustEls.has(d.seed)) dustGroup(d, false);
}

// ---------- floating drop-in pawn ----------
let floaterEl = null;
function removeFloater() { if (floaterEl) { floaterEl.remove(); floaterEl = null; } }
function showFloater(side) {
  const r = game.pendingRespawn.find((w) => w.side === side);
  const type = r && r.queenTurns ? 'Q' : 'P';
  if (floaterEl && floaterEl.dataset.side === side && floaterEl.dataset.type === type) return;
  removeFloater();
  floaterEl = document.createElement('div');
  floaterEl.className = 'floater';
  floaterEl.dataset.side = side;
  floaterEl.dataset.type = type;
  floaterEl.innerHTML = `<span class="piece colored ${side}">${GLYPH[type]}${VS15}</span>`;
  piecesEl.appendChild(floaterEl);
}

// ---------- animation ----------
function glide(el, from, to, ms) {
  const dx = (to.x - from.x) * 100, dy = -(to.y - from.y) * 100;
  place(el, from.x, from.y);
  el.style.zIndex = 5;
  const anim = el.animate([{ transform: 'translate(0, 0)' }, { transform: `translate(${dx}%, ${dy}%)` }],
    { duration: ms, easing: 'ease-in-out' });
  return anim.finished.then(() => {
    place(el, to.x, to.y);
    el.style.zIndex = '';
  });
}

function popIn(el) {
  return el.animate([{ transform: 'scale(0.2)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }],
    { duration: 300, easing: 'ease-out' }).finished;
}

// Play engine events one at a time. Spawns that come together appear together.
async function playEvents(events, moveMs) {
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.t === 'move') {
      const el = pieceEls.get(e.id);
      if (!el) continue;
      if (isArmy(e.side)) { setTint(e.side); showArmyTurn(e.side); }
      const final = e.captured && CONFIG.losingPieces.includes(e.captured.side);
      await glide(el, e.from, e.to, final ? A.finalCaptureMs : moveMs);
      if (e.captured) burst(e.captured);
      if (final) break; // the game is over: nothing after this capture plays
    } else if (e.t === 'promote') {
      const el = pieceEls.get(e.id);
      if (el) { setGlyph(el, e); await popIn(el); }
    } else if (e.t === 'wipe') {
      for (const p of e.pieces) burst(p);
      await sleep(700);
    } else if (e.t === 'vanish') {
      dropPiece(e.id);
    } else if (e.t === 'swap') {
      await Promise.all(e.moves.map((m) => { const el = pieceEls.get(m.id); return el ? glide(el, m.from, m.to, moveMs) : null; }));
    } else if (e.t === 'drop') {
      const from = floaterEl && floaterEl.getBoundingClientRect();
      removeFloater();
      const el = pieceEl(e.piece);
      const to = el.getBoundingClientRect();
      const dx = from ? from.left - to.left : 0;
      await el.animate([
        { transform: `translate(${dx}px, -45%)`, offset: 0 },
        { transform: 'translate(0, -45%)', offset: 0.35 },
        { transform: 'translate(0, 6%)', offset: 0.8 },
        { transform: 'translate(0, 0)', offset: 1 },
      ], { duration: A.moveMs * 1.2, easing: 'ease-in' }).finished;
    } else if (e.t === 'spawn') {
      const group = [e];
      while (events[i + 1] && events[i + 1].t === 'spawn') group.push(events[++i]);
      await Promise.all(group.map((s) => popIn(pieceEl(s.piece))));
    }
  }
}

// ---------- playback ----------
async function playFrames(frames) {
  for (const f of frames) await playFrame(f);
}

async function playFrame(f) {
  {
    game = f.state;
    if (f.enemy) {
      const moves = game.events.filter((e) => e.t === 'move').length;
      const per = Math.min(A.moveMs, moves ? A.enemyTurnMaxMs / moves : A.moveMs);
      enemyAnimating = true;
      armyMoving = 'white';
      render({ piecesToo: false, hideArrows: true });
      await playEvents(game.events, per);
      enemyAnimating = false;
      lastEnemySquares = new Set(game.events.filter((e) => e.t === 'move')
        .flatMap((e) => [e.from.x + ',' + e.from.y, e.to.x + ',' + e.to.y]));
    } else {
      render({ piecesToo: false });
      await playEvents(game.events, A.moveMs);
      render();
    }
  }
}

// ---------- replay controls ----------
// The squares of the last enemy turn at or before record[i].
function enemySquaresAt(i) {
  for (let j = i; j >= 0; j--) {
    if (!record[j].enemy) continue;
    return new Set(record[j].state.events.filter((e) => e.t === 'move')
      .flatMap((e) => [e.from.x + ',' + e.from.y, e.to.x + ',' + e.to.y]));
  }
  return new Set();
}

function replayStep(dir) {
  return enqueue(async () => {
    if (!replay) return;
    const to = replay.i + dir;
    if (to < 0 || to > replayEnd()) return;
    if (dir > 0) {
      replay.i = to;
      await playFrame(record[to]);
    } else {
      replay.i = to;
      await showUndo(record[to].state);
      lastEnemySquares = enemySquaresAt(to);
    }
  });
}

function replayJump(i) {
  return enqueue(async () => {
    if (!replay) return;
    replay.i = i;
    showState(record[i].state);
    lastEnemySquares = enemySquaresAt(i);
  });
}

const REPLAY_GAP_MS = 350; // pause between moves while playing
async function replayPlay() {
  if (!ended()) return;
  if (!replay) replay = { i: replayEnd(), playing: false };
  if (replay.playing) { replay.playing = false; render(); return; } // pause after the move under way
  replay.playing = true;
  render();
  if (replay.i >= replayEnd()) { await replayJump(0); await sleep(REPLAY_GAP_MS); }
  while (replay && replay.playing && replay.i < replayEnd()) {
    await replayStep(1);
    if (replay && replay.playing && replay.i < replayEnd()) await sleep(REPLAY_GAP_MS);
  }
  if (replay) { replay.playing = false; render(); } // stops by itself at the last move
}

function replayButton(dir) {
  if (busy || !ended() || (replay && replay.playing)) return;
  if (!replay) replay = { i: replayEnd(), playing: false };
  replayStep(dir);
}

async function showUndo(prev) {
  const before = new Map(game.pieces.map((p) => [p.id, p]));
  const anims = [];
  for (const p of prev.pieces) {
    const cur = before.get(p.id);
    if (cur && (cur.x !== p.x || cur.y !== p.y)) anims.push(glide(pieceEl(cur), cur, p, A.moveMs, false));
    else if (cur && cur.type !== p.type) setGlyph(pieceEl(cur), p);
  }
  game = prev;
  syncDust();
  for (const p of prev.pieces) if (!before.has(p.id)) anims.push(popIn(pieceEl(p)));
  await Promise.all(anims);
}

// ---------- input ----------
function onSquare(x, y) {
  if (busy || waiting || game.over || game.awaitingEnemy || replay) return;
  if (!mayMove(currentPlayer(game))) { if (isUndoTap(x, y)) act({ t: 'undo' }); return; }
  // A boxed-in player can tap their own piece to pass.
  const me = playerPiece(game, currentPlayer(game));
  if (me && me.x === x && me.y === y && !legalPlayerMoves(game).length && canPass(game)) { act({ t: 'pass' }); return; }
  if (legalPlayerMoves(game).some((m) => m.x === x && m.y === y)) { act({ t: 'move', x, y }); return; }
  // Tapping the piece that made the last move (or pass) takes it back.
  if (isUndoTap(x, y)) act({ t: 'undo' });
}

$('pass').addEventListener('click', () => { if (!busy && canPass(game)) act({ t: 'pass' }); });
$('undo').addEventListener('click', () => { if (!busy && undoInfo.undo) act({ t: 'undo' }); });
$('castle').addEventListener('click', () => {
  if (busy || waiting || replay || !mayMove(currentPlayer(game))) return;
  const sw = legalPlayerMoves(game).find((m) => m.swap);
  if (sw) act({ t: 'move', x: sw.x, y: sw.y });
});

// Browser Back = Undo. While there is something this screen may undo, one extra history
// entry sits on top; Back pops it and we undo instead of leaving. With nothing to undo,
// Back carries on as normal.
const canUndoHere = () => !!undoInfo.undo && mayMove(undoInfo.undoColor);
const isUndoTap = (x, y) => canUndoHere() && !!undoInfo.undoAt && undoInfo.undoAt.x === x && undoInfo.undoAt.y === y;
function syncBackGuard() {
  if (canUndoHere() && !(history.state && history.state.crossfireUndo)) {
    history.pushState({ crossfireUndo: true }, '', location.href);
  }
}
// Ask before leaving (closing, reloading or Back past the first move) while a game is under way.
window.addEventListener('beforeunload', (e) => {
  if (game && !ended() && !game.over && (game.round > 1 || game.turnIdx > 0)) { e.preventDefault(); e.returnValue = ''; }
});
window.addEventListener('popstate', () => {
  if (busy || waiting) { history.pushState({ crossfireUndo: true }, '', location.href); return; }
  if (canUndoHere()) act({ t: 'undo' });
  else history.back();
});
$('copylog').addEventListener('click', async () => {
  const g = ended() ? record[replayEnd()].state : game; // during a replay, still the whole game's log
  const text = [`Crossfire, seed ${g.seed}${g.spawnBonus ? `, spawns ${g.spawnBonus} rounds later` : ''}`, ...g.log].join('\n');
  try { await navigator.clipboard.writeText(text); toast('Log copied'); }
  catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.appendChild(ta); ta.select();
    toast(document.execCommand('copy') ? 'Log copied' : 'Could not copy the log');
    ta.remove();
  }
});
// New game is allowed while a replay plays: it stops the replay after the move under way.
function newGameClick(seed) {
  if (busy && !(replay && replay.playing)) return;
  if (replay) replay.playing = false;
  restart(seed);
}
$('newgame').addEventListener('click', () => { $('setdlg').close(); newGameClick(); });
$('intent').addEventListener('change', () => render());
$('threats').addEventListener('change', () => render());
// Dust on/off, remembered across visits.
const DUST_KEY = 'crossfire.showDust';
try { if (localStorage.getItem(DUST_KEY) === '0') $('showdust').checked = false; } catch (e) { /* storage blocked */ }
const applyDust = () => { dustEl.style.display = $('showdust').checked ? '' : 'none'; };
$('showdust').addEventListener('change', () => {
  try { localStorage.setItem(DUST_KEY, $('showdust').checked ? '1' : '0'); } catch (e) { /* storage blocked */ }
  applyDust();
});
applyDust();
$('defense').addEventListener('change', () => render());
// Background tint toward whoever's turn it is: off by default, remembered across visits.
const TINT_KEY = 'crossfire.turnTint';
try { if (localStorage.getItem(TINT_KEY) === '1') $('turntint').checked = true; } catch (e) { /* storage blocked */ }
const applyTint = () => document.body.classList.toggle('tint', $('turntint').checked);
$('turntint').addEventListener('change', () => {
  try { localStorage.setItem(TINT_KEY, $('turntint').checked ? '1' : '0'); } catch (e) { /* storage blocked */ }
  applyTint();
});
applyTint();
// Difficulty: rounds added to the spawner's round number, remembered across visits. It applies
// from the next spawn, or from the next game when this one is over. Guests see the host's.
const BONUS_KEY = 'crossfire.spawnBonus';
let spawnBonus = 0;
try { spawnBonus = cleanSpawnBonus(localStorage.getItem(BONUS_KEY)); } catch (e) { /* storage blocked */ }
$('spawnbonus').max = CONFIG.spawn.maxBonusRounds;
$('spawnbonus').addEventListener('input', () => {
  if (role === 'guest') return;
  const n = cleanSpawnBonus($('spawnbonus').value);
  if (n === spawnBonus) return;
  spawnBonus = n;
  try { localStorage.setItem(BONUS_KEY, n); } catch (e) { /* storage blocked */ }
  if (!table.game.over) publish(table.setSpawnBonus(n));
});
$('spawnbonus').addEventListener('change', () => renderSpawnBonus(true));
// Leaves the box alone while someone is typing in it, unless told to tidy it up.
function renderSpawnBonus(tidy = false) {
  const el = $('spawnbonus'), guest = role === 'guest';
  el.disabled = guest;
  $('spawnbonus-row').title = guest ? 'Only the host can change the difficulty' : '';
  if (tidy || guest || document.activeElement !== el) el.value = guest ? game.spawnBonus || 0 : spawnBonus;
}
const armyTurnText = (side) => (side === 'black' ? "Black's turn" : "White's turn");
// While an army's moves play, the banner names that army.
function showArmyTurn(side) {
  if (armyMoving === side) return;
  armyMoving = side;
  const el = $('turn');
  el.textContent = armyTurnText(side);
  el.className = 'turn ' + side + (el.classList.contains('hidden') ? ' hidden' : '');
}
function setTint(side) {
  if (side) document.body.dataset.turn = side; else delete document.body.dataset.turn;
}

// ---------- render ----------
function render({ piecesToo = true, hideArrows = false } = {}) {
  const moves = legalPlayerMoves(game);
  const me = playerPiece(game, currentPlayer(game));
  const grid = buildGrid(game.pieces);
  const viewing = !!replay; // looking back over a finished game: nothing can be played
  const idle = !busy && !viewing && !game.over && !game.awaitingEnemy;
  const mine = idle && !waiting && mayMove(currentPlayer(game));

  const threatened = new Set();
  if ($('threats').checked) {
    for (const p of game.pieces) if (isArmy(p.side)) for (const s of attackedSquares(p, grid)) threatened.add(s.x + ',' + s.y);
  }

  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
    const el = sqEl(x, y);
    const mv = mine && moves.find((m) => m.x === x && m.y === y);
    el.classList.toggle('target', !!mv);
    el.classList.toggle('capture', !!(mv && mv.capture));
    el.classList.toggle('swap', !!(mv && mv.swap));
    el.classList.toggle('active-piece', !!(idle && me && me.x === x && me.y === y));
    el.classList.toggle('undoable', !!(idle && !waiting && !mv && isUndoTap(x, y)));
    el.classList.toggle('threat', threatened.has(x + ',' + y));
    el.classList.toggle('lastmove', lastEnemySquares.has(x + ',' + y));
  }

  if (piecesToo) {
    const live = new Set(game.pieces.map((p) => p.id));
    for (const id of [...pieceEls.keys()]) if (!live.has(id)) dropPiece(id);
    for (const p of game.pieces) place(pieceEl(p), p.x, p.y);
    syncDust();
  }

  // Panic lines, sweat drops, defense lines and intent arrows (see boardFx). While playing they
  // follow the live board; once the game is over, each replay frame shows them as they were then.
  const fx = idle ? boardFx(game) : !busy && ended() && (viewing || game.over) ? replayFx(replay ? replay.i : replayEnd()) : null;

  fxEl.innerHTML = '';
  if (fx) {
    for (const t of fx.panic) {
      const cx = t.x + 0.5, cy = 7 - t.y + 0.5;
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'panic');
      // Top fifth of a circle around the piece: 72 degrees centred straight up.
      for (let i = 0; i < 5; i++) {
        const ang = (-126 + i * 18) * Math.PI / 180;
        const line = document.createElementNS(SVGNS, 'line');
        line.setAttribute('x1', cx + Math.cos(ang) * 0.44); line.setAttribute('y1', cy + Math.sin(ang) * 0.44);
        line.setAttribute('x2', cx + Math.cos(ang) * 0.64); line.setAttribute('y2', cy + Math.sin(ang) * 0.64);
        line.style.animationDelay = `${(i % 2) * 0.12 + i * 0.03}s`;
        g.appendChild(line);
      }
      fxEl.appendChild(g);
    }
    for (const t of fx.sweat) {
      const x = t.x + 0.2, y = 7 - t.y + 0.08, w = 0.13, h = 0.3;
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'sweat');
      g.innerHTML = `<path d="M${x},${y} C${x + w},${y + h * 0.55} ${x + w},${y + h} ${x},${y + h} C${x - w},${y + h} ${x - w},${y + h * 0.55} ${x},${y} Z" fill="#8fd3ff" stroke="#1f5f94" stroke-width="0.02"/>` +
        `<ellipse cx="${x - 0.035}" cy="${y + h * 0.68}" rx="0.022" ry="0.045" fill="#fff" opacity="0.9"/>`;
      fxEl.appendChild(g);
    }
  }

  arrowsEl.innerHTML = '';
  linesEl.innerHTML = '';
  // Defense lines: from each defender to the threatened teammate it protects, in the defender's
  // color, drawn under the pieces. When two pieces guard each other, each line shifts to its own
  // side so both stay visible.
  if (fx && $('defense').checked) {
    const key = (a, b) => a.id + '>' + b.id;
    const have = new Set(fx.defense.map((l) => key(l.from, l.to)));
    for (const { from: d, to: t, side } of fx.defense) {
      let x1 = d.x + 0.5, y1 = 7 - d.y + 0.5, x2 = t.x + 0.5, y2 = 7 - t.y + 0.5;
      const len = Math.hypot(x2 - x1, y2 - y1), k = 0.28 / len;
      if (have.has(key(t, d))) {
        const off = 0.045, nx = -(y2 - y1) / len * off, ny = (x2 - x1) / len * off;
        x1 += nx; y1 += ny; x2 += nx; y2 += ny;
      }
      const line = document.createElementNS(SVGNS, 'line');
      line.setAttribute('x1', x1 + (x2 - x1) * k); line.setAttribute('y1', y1 + (y2 - y1) * k);
      line.setAttribute('x2', x2 - (x2 - x1) * k); line.setAttribute('y2', y2 - (y2 - y1) * k);
      line.setAttribute('class', `defense ${side}`);
      linesEl.appendChild(line);
    }
  }

  // Enemy intent arrows: the moves white and then black would make if the board stayed as it is now.
  if (fx && $('intent').checked && !hideArrows) {
    for (const m of fx.intent) {
      const x1 = m.from.x + 0.5, y1 = 7 - m.from.y + 0.5, x2 = m.to.x + 0.5, y2 = 7 - m.to.y + 0.5;
      const len = Math.hypot(x2 - x1, y2 - y1), k = (len - 0.3) / len;
      const line = document.createElementNS(SVGNS, 'line');
      line.setAttribute('x1', x1); line.setAttribute('y1', y1);
      line.setAttribute('x2', x1 + (x2 - x1) * k); line.setAttribute('y2', y1 + (y2 - y1) * k);
      line.setAttribute('class', `${m.side}${m.capture ? ' capture' : ''}`);
      line.setAttribute('marker-end', `url(#head-${m.side})`);
      arrowsEl.appendChild(line);
    }
  }

  const cur = currentPlayer(game);
  const dropping = idle && cur !== undefined && isDropping(game, cur);
  if (dropping) showFloater(cur); else if (!busy) removeFloater();
  const turnEl = $('turn');
  turnEl.className = 'turn ' + (game.over ? '' : enemyAnimating ? armyMoving : game.awaitingEnemy ? 'white' : cur === undefined ? '' : cur);
  // During enemy playback the moving army sets the tint (see playEvents).
  if (game.over) setTint(null);
  else if (game.awaitingEnemy && !enemyAnimating) setTint('white');
  else if (!enemyAnimating && cur !== undefined) setTint(cur);
  const curName = cur === undefined ? '' : CONFIG.players.find((p) => p.id === cur).name;
  const others = cur === undefined ? [] : controllers(cur);
  turnEl.textContent = enemyAnimating ? armyTurnText(armyMoving) : game.awaitingEnemy ? armyTurnText('white')
    : game.over ? 'Game over'
    : busy || waiting ? '…'
    : !mayMove(cur) ? (others.length ? `${curName}'s turn: waiting for ${others.join(', ')}`
      : `${curName}'s turn: nobody has ${curName} yet${role === 'host' ? ' (tick it in 📡)' : ''}`)
    : dropping && moves.length ? `${CONFIG.players.find((p) => p.id === cur).name}: tap a bottom-row square to drop your pawn in`
    : dropping ? `${CONFIG.players.find((p) => p.id === cur).name} can't drop in yet (bottom row is full): Pass`
    : !moves.length ? `${CONFIG.players.find((p) => p.id === cur).name} is boxed in: tap the piece or Pass`
    : `${CONFIG.players.find((p) => p.id === cur).name}'s turn`;

  const stats = Object.values(game.stats);
  $('round').textContent = game.round;
  const total = (k) => stats.reduce((a, s) => a + s[k], 0);
  $('captures').textContent = total('captures');
  $('points').textContent = total('points');
  $('defends').textContent = total('defends');
  $('losses').textContent = total('lost');
  $('playerstats').innerHTML = CONFIG.players.map((pl) => {
    const s = game.stats[pl.id];
    const piece = playerPiece(game, pl.id);
    const what = !piece ? ' (dropping in)' : piece.queenTurns ? ` (queen, ${piece.queenTurns} left)` : piece.type === pl.type ? '' : ' (pawn)';
    const cls = [pl.id === cur && !game.over ? 'current' : '', piece ? '' : 'down'].join(' ');
    const who = role === 'solo' ? '' : `<span class="ctl">${controllers(pl.id).map(esc).join(', ') || 'nobody'}</span>`;
    return `<tr class="${cls}"><td><span class="dot ${pl.id}"></span>${pl.name}${what}${who}</td>` +
      `<td>${s.captures}</td><td>${s.points}</td><td>${s.defends}</td><td>${s.lost}</td></tr>`;
  }).join('');

  $('pass').disabled = busy || viewing || waiting || !canPass(game) || !mayMove(cur);
  $('pass').classList.toggle('attention', mine && !moves.length);
  $('pass').title = CONFIG.allowPass ? '' : 'Only available when your piece has no legal move';
  $('undo').disabled = busy || viewing || waiting || !undoInfo.undo || !mayMove(undoInfo.undoColor);
  $('undo').textContent = undoInfo.undo ? `Undo (${undoInfo.undo})` : 'Undo';
  $('newgame').disabled = (busy && !(replay && replay.playing)) || role === 'guest';
  $('newgame').title = role === 'guest' ? 'Only the host can start a new game' : '';
  renderCastle(moves, mine);
  syncBackGuard();
  renderNet();

  const enemies = game.pieces.filter((p) => isArmy(p.side)).length;
  $('enemies').textContent = enemies;
  $('spawncount').textContent = spawnRate(spawnRound(game)).toFixed(2);
  $('spawnvalue').textContent = averageSpawnValue(spawnRound(game)).toFixed(2);
  renderSpawnBonus();

  const over = $('gameover');
  const card = ended() && (!busy || viewing);
  over.classList.toggle('hidden', !card);
  turnEl.classList.toggle('hidden', card);
  if (card) {
    const fin = record[replayEnd()].state;
    const team = Object.values(fin.stats).reduce((a, s) => a + s.captures, 0);
    const html = `<strong>Game over</strong><span>${fin.overReason}</span>` +
      `<span>You survived ${fin.round - 1} round${fin.round === 2 ? '' : 's'} and captured ${team} pieces.</span>` +
      `<div class="replay"><span class="label">Replay</span>` +
      `<button id="replay-back" title="Step back" aria-label="Step back">⏮︎</button>` +
      `<button id="replay-play"></button>` +
      `<button id="replay-fwd" title="Step forward" aria-label="Step forward">⏭︎</button>` +
      `<span id="replay-pos" class="replay-pos"></span></div>` +
      (newGameWaiting ? `<div class="newprompt">The host started a new game. <button id="join-new">Join it</button></div>`
        : role === 'guest' ? `<small>The host can start a new game.</small>` : `<button id="gameover-new">New game</button>`);
    if (over.dataset.html !== html) {
      over.innerHTML = html;
      over.dataset.html = html;
      if ($('gameover-new')) $('gameover-new').onclick = () => newGameClick();
      if ($('join-new')) $('join-new').onclick = () => { if (net && role === 'guest') net.send({ t: 'resync' }); };
      $('replay-back').onclick = () => replayButton(-1);
      $('replay-fwd').onclick = () => replayButton(1);
      $('replay-play').onclick = () => replayPlay();
    }
    const at = replay ? replay.i : replayEnd(), playing = !!(replay && replay.playing);
    const play = $('replay-play');
    play.textContent = playing ? '⏸︎' : '▶︎';
    play.title = playing ? 'Pause' : at >= replayEnd() ? 'Play from the start' : 'Play';
    play.setAttribute('aria-label', play.title);
    play.classList.toggle('playing', playing);
    $('replay-back').disabled = busy || playing || at <= 0;
    $('replay-fwd').disabled = busy || playing || at >= replayEnd();
    $('replay-pos').textContent = `Move ${at} of ${replayEnd()} · Round ${game.round}`;
  }

  if ($('logdlg').open) renderLog();
}

// The whole game's log, newest first. Only drawn while the log dialog is open.
function renderLog() {
  const html = game.log.slice().reverse().map((l) => `<li>${l}</li>`).join('');
  const el = $('log');
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
}

// The once-per-game king/rook swap, shown as a button:
//   available:   red king ⇄ blue rook (clickable on Red's turn)
//   used:        blue rook ✕ red king
//   unavailable: red king ✕ what Blue is now (pawn, queen, or ? while waiting to drop in)
// Used wins over unavailable.
function renderCastle(moves, mine) {
  const sw = CONFIG.kingRookSwap, btn = $('castle');
  btn.hidden = !sw;
  if (!sw) return;
  const blue = playerPiece(game, sw.rook);
  const king = `<span class="piece colored ${sw.king}">${GLYPH.K}${VS15}</span>`;
  const glyph = (t) => `<span class="piece colored ${sw.rook}">${GLYPH[t]}${VS15}</span>`;
  const mark = (t) => `<span class="castle-mark">${t}</span>`;
  let state, html, title;
  if (game.swapUsed) {
    state = 'used'; html = glyph('R') + mark('✕') + king;
    title = 'The red king and blue rook have already swapped this game';
  } else if (blue && blue.type === 'R') {
    state = 'available'; html = king + mark('⇄') + glyph('R');
    title = 'Swap the red king and the blue rook (once per game, uses Red\'s turn)';
  } else {
    state = 'unavailable';
    html = king + mark('✕') + (blue ? glyph(blue.type) : `<span class="piece colored ${sw.rook} unknown">?</span>`);
    title = blue ? `Blue is a ${blue.type === 'Q' ? 'queen' : 'pawn'} right now, so it can't swap with the red king`
      : 'Blue is waiting to drop back in, so it can\'t swap with the red king';
  }
  if (btn.dataset.html !== html) { btn.innerHTML = html; btn.dataset.html = html; }
  btn.dataset.state = state;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.disabled = !(state === 'available' && mine && moves.some((m) => m.swap));
}

// ---------- network play ----------
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = (n) => (String(n || '').trim().slice(0, 20) || 'Player');
const dlg = $('netdlg');
let netStatus = '';

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

function setStatus(text) { netStatus = text; renderNet(); }

function inviteLink() {
  const url = new URL(location.href);
  url.searchParams.delete('seed');
  url.searchParams.set('join', room);
  return url.href;
}

function renderNet() {
  const live = role !== 'solo';
  $('netbtn').classList.toggle('live', live && !lost && !opening);
  $('netlost').hidden = !lost && !opening;
  $('netlost-text').textContent = lost || (opening ? netStatus : '');
  $('netlost-solo').hidden = !lost;
  $('netsaved').hidden = live || !!net || !savedOffer;
  $('netsaved-room').textContent = $('net-mycode').textContent = myRoom().code;
  $('net-reopen').hidden = !savedOffer;
  $('net-host').textContent = savedOffer ? 'Host this board instead' : 'Host this game';
  $('net-idle').hidden = live || !!net;
  $('net-live').hidden = !live;
  $('netname').disabled = live || !!net;
  $('net-status').textContent = netStatus;
  if (!live) return;
  $('net-room').textContent = room;
  $('net-leave').textContent = role === 'host' ? 'Stop hosting' : 'Leave';
  $('net-copy').hidden = $('net-link').hidden = $('net-newcode').hidden = role !== 'host';
  if (role === 'host') $('net-link').value = inviteLink();
  $('net-rosterhint').textContent = role === 'host'
    ? 'Tick the colors each player may move. Several players can share a color.'
    : 'The host chooses who moves which color.';
  const body = $('net-roster');
  const html = roster.map((p) => `<tr><td>${esc(p.name)}${p.host ? ' <small>(host)</small>' : ''}${p.id === myId() ? ' <small>(you)</small>' : ''}</td>` +
    COLORS.map((c) => `<td><input type="checkbox" data-id="${esc(p.id)}" data-color="${c}" aria-label="${esc(p.name)} moves ${c}"` +
      `${p.colors.includes(c) ? ' checked' : ''}${role === 'host' ? '' : ' disabled'}></td>`).join('') + '</tr>').join('');
  if (body.dataset.html !== html) { body.innerHTML = html; body.dataset.html = html; }
}

$('net-roster').addEventListener('change', (e) => {
  const box = e.target;
  if (role !== 'host' || !box.dataset.color) return;
  const p = roster.find((q) => q.id === box.dataset.id);
  if (!p) return;
  p.colors = COLORS.filter((c) => (c === box.dataset.color ? box.checked : p.colors.includes(c)));
  if (p.key) seats.set(p.key, p.colors);
  sendRoster();
});

function sendRoster() {
  if (role === 'host') { net.broadcast(rosterMessage(roster)); saveRoom(); }
  render();
}

function goSolo(text) {
  if (net && role === 'host') { net.endRoom({ t: 'bye' }); forgetSaved(); }
  else if (net) net.close();
  net = null;
  unlockRoom();
  stopRetrying();
  lost = '';
  opening = false;
  rememberRoom(null);
  if (role === 'guest') {
    // Keeps the history (for undo and replay) when it still leads to this position.
    table = Table.restore({ state: latest || game, history: newGameWaiting ? null : hist });
    newGameWaiting = false;
    undoInfo = { ...table.info() };
    spawnBonus = table.game.spawnBonus || 0; // carry on at the host's difficulty
  }
  role = 'solo';
  roster = [];
  room = '';
  waiting = false;
  setStatus(text || '');
  render();
}

// ---------- this browser's own room ----------
// Each browser keeps one room code for every game it hosts, until the player asks for a new one.
// token is a secret that lets this browser have the code back after a crash (see Net.host).
const MY_ROOM_KEY = 'crossfire.myRoom';
let mine = null; // { code, token, used }: used = a room has been open under this code
const randomHex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const freshRoom = () => ({ code: randomRoom(), token: randomHex(), used: false });
function myRoom() {
  try {
    const r = JSON.parse(localStorage.getItem(MY_ROOM_KEY)); // another tab may have changed it
    if (r && r.code && r.token) mine = r;
  } catch (e) { /* storage blocked */ }
  if (!mine) keepMyRoom(freshRoom());
  return mine;
}
function keepMyRoom(r) {
  mine = r;
  try { localStorage.setItem(MY_ROOM_KEY, JSON.stringify(r)); } catch (e) { /* storage blocked */ }
}

// The game being hosted, saved at every change, so the room survives its page. It goes away only
// when the host ends the room.
const SAVED_KEY = 'crossfire.savedRoom';
let savedOffer = false; // there is a saved room that no tab has open, so offer to reopen it
function saveRoom() {
  const { state, history } = table.sync();
  const save = { state, history, colors: roster.find((p) => p.host).colors, seats: [...seats] };
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(save)); } catch (e) { console.warn('could not save the room:', e); }
}
function savedRoom() {
  try {
    const r = JSON.parse(localStorage.getItem(SAVED_KEY));
    return r && r.state && Array.isArray(r.colors) && Array.isArray(r.seats) ? r : null;
  } catch (e) { return null; }
}
function forgetSaved() {
  savedOffer = false;
  try { localStorage.removeItem(SAVED_KEY); } catch (e) { /* storage blocked */ }
}
async function refreshOffer() {
  savedOffer = !!savedRoom() && !await hostedElsewhere();
  renderNet();
}

// Only one tab at a time may host, and it holds this lock while it does. The browser lets go of it
// when the tab closes or crashes.
const HOST_LOCK = 'crossfire-host';
let unlock = null;
function lockRoom() {
  if (unlock || !navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    // Wait a moment: after a reload the old page may still be letting go.
    navigator.locks.request(HOST_LOCK, { signal: AbortSignal.timeout(1000) }, () => new Promise((release) => { unlock = release; resolve(true); }))
      .catch(() => resolve(false));
  });
}
function unlockRoom() { if (unlock) unlock(); unlock = null; }
async function hostedElsewhere() {
  if (unlock || !navigator.locks) return false;
  return (await navigator.locks.query()).held.some((l) => l.name === HOST_LOCK);
}
const HOSTED_ELSEWHERE = 'You are already hosting in another tab.';

function hostNet() {
  const n = new Net();
  n.onJoin = (key, c) => {
    const name = cleanName(c.meta && c.meta.name);
    const id = typeof c.meta?.key === 'string' ? c.meta.key : '';
    // A returning player gets their colors back. Their old connection may not have timed out yet.
    const back = !!id && seats.has(id);
    const old = id && roster.find((p) => p.key === id);
    if (old) { roster = roster.filter((p) => p !== old); n.kick(old.id); }
    const colors = back ? seats.get(id) : [];
    if (id) seats.set(id, colors);
    roster.push({ id: key, key: id, name, host: false, colors });
    n.sendTo(key, table.sync());
    sendRoster();
    toast(`${name} ${back ? 'is back' : 'joined'}`);
  };
  n.onLeave = (key) => {
    const p = roster.find((q) => q.id === key);
    roster = roster.filter((q) => q.id !== key);
    sendRoster();
    if (p) toast(`${p.name} left`);
  };
  n.onClientData = (key, c, m) => {
    if (m && m.t === 'resync') { n.sendTo(key, table.sync()); return; }
    if (!m || m.t !== 'req') return;
    const res = table.apply(m.action, colorsOf(key));
    if (res.error) n.sendTo(key, { t: 'nack', reason: res.error });
    else publish(res);
  };
  return n;
}

function nowHosting(name, colors) {
  role = 'host';
  room = myRoom().code;
  roster = [{ id: 'host', name, host: true, colors }];
  savedOffer = false;
  rememberRoom({ room, name, host: true });
}

// Host the game on this screen.
async function host() {
  const name = cleanName($('netname').value);
  localStorage.setItem('crossfire-name', name);
  const n = net = hostNet();
  setStatus('Opening a room…');
  let error = HOSTED_ELSEWHERE;
  if (await lockRoom()) {
    for (let tries = 0; tries < 3; tries++) {
      const r = myRoom();
      try {
        await n.host(r.code, r.token, tries ? 20000 : 8000);
        keepMyRoom({ ...r, used: true });
        seats.clear();
        nowHosting(name, [...COLORS]);
        saveRoom();
        setStatus('');
        render();
        return;
      } catch (e) {
        error = 'Could not open a room: ' + ((e && (e.type || e.message)) || e);
        if (e && e.type === 'timeout') continue;
        if (!e || e.type !== 'unavailable-id') break;
        error = `The code ${r.code} is taken right now. Try again in a minute, or get a new code.`;
        if (r.used) break;
        keepMyRoom(freshRoom()); // nobody has this code from us yet, so just pick another
      }
    }
    unlockRoom();
  }
  n.close();
  net = null;
  setStatus(error);
}

// Host the saved game again, under the same code: after a reload or a crash, or when the player
// joins their own room. If another tab has the room open, join it there as a guest instead.
async function reopenRoom() {
  const n = net = hostNet();
  setStatus('Reopening your room…');
  const locked = await lockRoom();
  const saved = savedRoom();
  let restored = null;
  if (locked && saved) try { restored = Table.restore(saved); } catch (e) { console.warn(e); }
  if (!restored) {
    n.close();
    net = null;
    if (!locked) { joinRoom(myRoom().code); return; }
    unlockRoom();
    forgetSaved();
    rememberRoom(null);
    setStatus('There is no saved game to reopen.');
    return;
  }
  table = restored;
  spawnBonus = table.game.spawnBonus || 0;
  seats.clear();
  for (const [key, colors] of saved.seats) seats.set(key, colors);
  nowHosting(cleanName($('netname').value), saved.colors);
  opening = true;
  retries = 0;
  if (dlg.open) dlg.close();
  show(table.sync());
  openRoom();
}
// Keeps trying until the room is open.
async function openRoom() {
  const n = net, r = myRoom();
  try {
    await n.host(r.code, r.token, Math.min(20000, 5000 + retries * 5000));
    if (net !== n || room !== r.code) return;
    keepMyRoom({ ...r, used: true });
    opening = false;
    setStatus('');
    toast(`Room ${room} is open again`);
    render();
  } catch (e) {
    if (net !== n || room !== r.code) return;
    setStatus(e && e.type === 'unavailable-id' ? `The code ${room} is still taken. Trying again. After a crash this can take a minute.`
      : 'Could not reopen the room yet. Trying again…');
    retryLater(openRoom);
  }
}

// Swap this browser's code for a new one. Players in the room stay; old links stop working.
async function newCode() {
  if (role === 'guest' || (net && role === 'solo')) return;
  if (await hostedElsewhere()) { setStatus(HOSTED_ELSEWHERE); return; }
  const r = freshRoom();
  if (role === 'solo') { keepMyRoom(r); setStatus(''); return; }
  if (opening) {
    keepMyRoom(r);
    stopRetrying();
    retries = 0;
  } else {
    const n = net, old = room;
    setStatus('Getting a new code…');
    try {
      await n.host(r.code, r.token);
    } catch (e) {
      if (net !== n) return;
      n.room = old;
      setStatus('Could not get a new code: ' + ((e && (e.type || e.message)) || e));
      return;
    }
    if (net !== n) return;
    keepMyRoom({ ...r, used: true });
    setStatus('');
  }
  room = r.code;
  rememberRoom({ room, name: roster.find((p) => p.host).name, host: true });
  net.broadcast({ t: 'room', room });
  if (opening) openRoom();
  render();
}
// Old links can't be brought back, so the button asks for a second click.
for (const btn of document.querySelectorAll('.newcode')) {
  let timer = 0;
  const calm = () => { clearTimeout(timer); timer = 0; btn.textContent = 'New code'; };
  btn.title = 'Replace your room code. Links with the old one stop working.';
  btn.addEventListener('click', () => {
    if (timer) { calm(); newCode(); return; }
    btn.textContent = 'Old links will stop working. Sure?';
    timer = setTimeout(calm, 4000);
  });
}

const cleanCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// The room this tab is in, as a guest or as its host, so a reload goes back to it.
const ROOM_KEY = 'crossfire.room';
function rememberRoom(r) {
  try { if (r) sessionStorage.setItem(ROOM_KEY, JSON.stringify(r)); else sessionStorage.removeItem(ROOM_KEY); } catch (e) { /* storage blocked */ }
}
function rememberedRoom() {
  try {
    const r = JSON.parse(sessionStorage.getItem(ROOM_KEY));
    return r && r.room ? { room: cleanCode(r.room), name: cleanName(r.name), host: !!r.host } : null;
  } catch (e) { return null; }
}

// A random key the host recognizes a returning player by. It outlives the tab, but two tabs open
// at once are two players: each holds a lock on its key for as long as it is open.
const PLAYER_KEY = 'crossfire.playerKey';
let keyPromise = null;
function holdKey(key) {
  if (!navigator.locks) return Promise.resolve(false);
  return new Promise((resolve) => {
    // Wait a moment: after a reload the old page may still be letting go.
    navigator.locks.request(`crossfire-player-${key}`, { signal: AbortSignal.timeout(400) }, () => { resolve(true); return new Promise(() => {}); })
      .catch(() => resolve(false));
  });
}
function playerKey() {
  keyPromise ||= (async () => {
    const saved = (store) => { try { return store().getItem(PLAYER_KEY); } catch (e) { return null; } };
    const mine = saved(() => sessionStorage), shared = saved(() => localStorage);
    let key = null;
    for (const k of new Set([mine, shared])) if (k && !key && await holdKey(k)) key = k;
    if (!key) {
      key = randomHex();
      holdKey(key);
    }
    try {
      sessionStorage.setItem(PLAYER_KEY, key);
      if (!shared) localStorage.setItem(PLAYER_KEY, key);
    } catch (e) { /* storage blocked */ }
    return key;
  })();
  return keyPromise;
}

// Connect to the host of `room`. Resolves false if the player left in the meantime.
async function connect(name) {
  const n = net = new Net();
  n.onHostData = (m) => { if (net === n && m) fromHost(m); };
  n.onLost = () => { if (net === n) connectionLost(); };
  try {
    const key = await playerKey();
    if (net !== n) return false;
    await n.join(room, { name, key });
    if (net !== n) return false;
  } catch (e) {
    n.close();
    if (net !== n) return false;
    net = null;
    throw e;
  }
  rememberRoom({ room, name });
  return true;
}

function fromHost(m) {
  if (m.t === 'bye') {
    const text = 'The host left. You are playing on your own from here.';
    goSolo(text);
    toast(text);
    return;
  }
  // The host's page is closing (or reloading). The room comes back when the host does.
  if (m.t === 'away') { connectionLost('The host is away. Waiting for them to come back…'); return; }
  if (m.t === 'room') { room = cleanCode(m.room); rememberRoom({ room, name: cleanName($('netname').value) }); render(); return; }
  if (m.t === 'roster') { roster = m.players; render(); return; }
  if (m.t === 'nack') { waiting = false; toast(m.reason); render(); return; }
  if (!['play', 'undo', 'reset', 'sync', 'spawnBonus'].includes(m.t)) return;
  if (rejoined && m.t === 'sync') {
    rejoined = false;
    // Back while watching the replay: carry on with it, unless the host has moved on to a new game.
    if (replay) {
      if (!newGameWaiting && JSON.stringify(m.state) !== JSON.stringify(latest)) offerNewGame();
      return;
    }
  }
  // The host started a new game while this player was replaying the last one: let them finish
  // and offer a Join button (it asks the host for the game as it stands). Others just join.
  if (m.t === 'reset' && replay && !newGameWaiting) { offerNewGame(); return; }
  if (newGameWaiting && m.t !== 'sync') return;
  if (m.t !== 'spawnBonus') waiting = false; // a setting change doesn't answer a request
  show(m);
}

function offerNewGame() {
  newGameWaiting = true;
  toast('The host started a new game');
  render();
}

async function join(code) {
  code = cleanCode(code);
  if (code.length < 3) { setStatus("Enter the host's room code"); return; }
  if (code === myRoom().code) { // the player's own room: go back to hosting it
    if (savedRoom()) await reopenRoom(); else await host();
    return;
  }
  await joinRoom(code);
}
async function joinRoom(code) {
  const name = cleanName($('netname').value);
  localStorage.setItem('crossfire-name', name);
  room = code;
  role = 'guest'; // messages may arrive as soon as the connection opens
  setStatus(`Connecting to ${code}…`);
  try {
    if (!await connect(name)) return;
    setStatus('');
    if (dlg.open) dlg.close();
    toast(`Joined room ${room}`);
    render();
  } catch (e) {
    role = 'solo';
    room = '';
    setStatus('Could not join: ' + (e && e.type === 'peer-unavailable' ? 'no room with that code' : ((e && (e.type || e.message)) || e)));
  }
}

// A guest whose connection drops keeps trying to get back until it works, the host ends the room,
// or the player chooses to play on alone.
const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
let retries = 0, retryTimer = 0, retryTask = null; // a host reopening its room waits the same way
let rejoined = false; // just reconnected: the host's next sync is the game as it stands
function connectionLost(why = 'Connection lost. Reconnecting…') {
  net.close();
  net = null;
  lost = why;
  waiting = false;
  retries = 0;
  setStatus(why);
  retryLater(reconnect);
  render();
}
function retryLater(task) {
  retryTask = () => { stopRetrying(); task(); };
  retryTimer = setTimeout(retryTask, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
}
function stopRetrying() { clearTimeout(retryTimer); retryTimer = 0; }
async function reconnect() {
  try {
    if (!await connect(cleanName($('netname').value))) return;
    lost = '';
    rejoined = true;
    setStatus('');
    toast('Reconnected');
    render();
  } catch (e) { retryLater(reconnect); }
}
// Back online, or back to this tab: don't sit out the rest of the wait.
const retryNow = () => { if (retryTimer && !document.hidden) retryTask(); };
window.addEventListener('online', retryNow);
document.addEventListener('visibilitychange', retryNow);
// The room closes with the host's page, but it is saved: tell guests to wait for it, so they don't
// have to find out from a dead connection.
window.addEventListener('pagehide', () => { if (role === 'host') net.broadcast({ t: 'away' }); });
$('netlost-solo').addEventListener('click', () => goSolo('Left the room.'));

$('netbtn').addEventListener('click', () => { $('net-hostbox').hidden = false; renderNet(); refreshOffer(); dlg.showModal(); });
for (const id of ['net-reopen', 'netsaved-open']) $(id).addEventListener('click', () => { if (!net) reopenRoom(); });
$('netsaved-end').addEventListener('click', async () => {
  if (!await hostedElsewhere()) forgetSaved();
  refreshOffer();
});
$('setbtn').addEventListener('click', () => $('setdlg').showModal());
$('helpbtn').addEventListener('click', () => $('helpdlg').showModal());
$('logbtn').addEventListener('click', () => { $('logdlg').showModal(); renderLog(); $('log').scrollTop = 0; });
$('net-host').addEventListener('click', () => { if (!net) host(); });
$('net-join').addEventListener('click', () => { if (!net) join($('net-code').value); });
$('net-code').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !net) join($('net-code').value); });
$('net-leave').addEventListener('click', () => goSolo(role === 'host' ? 'Stopped hosting.' : 'Left the room.'));
// Share: copy a link that opens the game with this dialog open and the room code filled in.
let shareTimer = 0;
$('net-copy').addEventListener('click', async () => {
  const btn = $('net-copy'), link = $('net-link');
  link.value = inviteLink();
  let ok = false;
  try { await navigator.clipboard.writeText(link.value); ok = true; } catch {
    link.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
  }
  btn.textContent = ok ? '✓ Link copied' : 'Copy the link above';
  clearTimeout(shareTimer);
  shareTimer = setTimeout(() => { btn.textContent = '🔗 Share'; }, 2500);
});
$('netname').value = localStorage.getItem('crossfire-name') || '';

// ---------- start ----------
table = new Table(newGame(seedFromUrl(), spawnBonus));
show(table.sync());
const joinCode = new URLSearchParams(location.search).get('join');
const lastRoom = rememberedRoom();
const ownRoom = (code) => cleanCode(code) === myRoom().code;
if (savedRoom() && (joinCode ? ownRoom(joinCode) : lastRoom && (lastRoom.host || ownRoom(lastRoom.room)))) {
  // The host's own page was reloaded, or the host opened their own invite link.
  if (lastRoom) $('netname').value = lastRoom.name;
  reopenRoom();
} else if (lastRoom && !lastRoom.host && (!joinCode || cleanCode(joinCode) === lastRoom.room)) {
  // The page was reloaded (or the phone dropped the tab) while in a room: go back to it.
  $('netname').value = lastRoom.name;
  room = lastRoom.room;
  role = 'guest';
  lost = 'Reconnecting…';
  setStatus(lost);
  reconnect();
} else if (joinCode) {
  // Invited: only joining makes sense, so no host button until they open the dialog themselves.
  $('net-code').value = joinCode.toUpperCase();
  $('net-hostbox').hidden = !ownRoom(joinCode);
  renderNet();
  dlg.showModal();
} else {
  refreshOffer(); // hosted here before and never ended it: offer to reopen
}

// Console/testing hook: crossfire.game to inspect, crossfire.load(state) to set up a position (solo or host).
window.crossfire = {
  get game() { return game; },
  get role() { return role; },
  get busy() { return busy; },
  get replayFrames() { return record.length; },
  load(state) {
    if (role === 'guest') return;
    const g = newGame(game.seed, spawnBonus);
    Object.assign(g, state);
    publish(table.reset(g));
  },
};
