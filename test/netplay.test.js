import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame, legalPlayerMoves, currentPlayer, playerMove, runEnemyTurn, cloneGame } from '../js/engine.js';
import { Table, randomRoom, COLORS, frameFx } from '../js/netplay.js';

const firstMove = (g) => { const m = legalPlayerMoves(g)[0]; return { t: 'move', x: m.x, y: m.y }; };

test('a move by the right color plays and can be undone by that color', () => {
  const t = new Table(newGame(7));
  const start = cloneGame(t.game);
  const res = t.apply(firstMove(t.game), new Set(['red']));
  assert.equal(res.t, 'play');
  assert.equal(res.color, 'red');
  assert.equal(res.frames.length, 1);
  assert.equal(res.undo, 1);
  assert.equal(res.undoColor, 'red');
  const red = res.frames[0].state.pieces.find((p) => p.side === 'red');
  assert.deepEqual(res.undoAt, { x: red.x, y: red.y });
  assert.equal(currentPlayer(t.game), 'blue');

  assert.match(t.apply({ t: 'undo' }, new Set(['blue'])).error, /undo/);
  const u = t.apply({ t: 'undo' }, new Set(['red']));
  assert.equal(u.t, 'undo');
  assert.deepEqual(u.state.pieces, start.pieces);
  assert.equal(u.undo, 0);
});

test('a color the sender does not have is refused, and so is an illegal move', () => {
  const t = new Table(newGame(7));
  assert.match(t.apply(firstMove(t.game), new Set(['blue'])).error, /red/);
  assert.match(t.apply(firstMove(t.game), new Set()).error, /red/);
  assert.match(t.apply({ t: 'move', x: -1, y: 0 }, null).error, /legal/);
  assert.match(t.apply({ t: 'pass' }, null).error, /pass/);
  assert.match(t.apply({ t: 'fly' }, null).error, /bad/);
  assert.match(t.apply('junk', null).error, /bad/);
  assert.equal(t.v, 0);
});

test('a request made against an older position is refused', () => {
  const t = new Table(newGame(7));
  const stale = { ...firstMove(t.game), v: 0 };
  assert.equal(t.apply(stale, null).t, 'play');
  assert.match(t.apply({ ...firstMove(t.game), v: 0 }, null).error, /changed/);
  assert.equal(t.apply({ ...firstMove(t.game), v: 1 }, null).t, 'play');
});

test('the last player triggers the enemy turn: two frames, same result as playing it directly, undo cleared', () => {
  const t = new Table(newGame(11));
  const direct = newGame(11);
  for (let i = 0; i < 3; i++) {
    const a = firstMove(t.game);
    playerMove(direct, a.x, a.y);
    t.apply(a);
  }
  const a = firstMove(t.game);
  playerMove(direct, a.x, a.y);
  const afterPlayer = cloneGame(direct);
  runEnemyTurn(direct);
  const res = t.apply(a);
  assert.equal(res.frames.length, 2);
  assert.deepEqual(res.frames[0].state, afterPlayer);
  assert.equal(res.frames[1].enemy, true);
  assert.deepEqual(res.frames[1].state, cloneGame(direct));
  assert.deepEqual(res.frames[1].state.events, direct.events);
  assert.equal(res.undo, 0);
  assert.match(t.apply({ t: 'undo' }).error, /nothing/);
});

test('frames are copies: changing the table later does not change a sent message', () => {
  const t = new Table(newGame(3));
  const res = t.apply(firstMove(t.game));
  const snap = JSON.stringify(res);
  t.apply(firstMove(t.game));
  t.apply({ t: 'undo' });
  assert.equal(JSON.stringify(res), snap);
});

test('reset and sync carry the whole state', () => {
  const t = new Table(newGame(5));
  t.apply(firstMove(t.game));
  const r = t.reset(newGame(9));
  assert.equal(r.t, 'reset');
  assert.equal(r.state.seed, 9);
  assert.equal(r.undo, 0);
  const s = t.sync();
  assert.equal(s.t, 'sync');
  assert.equal(s.v, r.v);
  assert.deepEqual(s.state, r.state);
});

test('pass is allowed only when the engine allows it', () => {
  const t = new Table(newGame(5));
  assert.match(t.apply({ t: 'pass' }).error, /pass/);
  // Box red in: own pieces can't be taken and block it on every side.
  const g = t.game;
  const red = g.pieces.find((p) => p.side === 'red');
  g.pieces = [red];
  red.x = 0; red.y = 0;
  let id = 100;
  for (const [x, y] of [[1, 0], [0, 1], [1, 1]]) g.pieces.push({ id: id++, side: 'blue', type: 'P', x, y });
  assert.equal(legalPlayerMoves(g).length, 0);
  const res = t.apply({ t: 'pass' }, new Set(['red']));
  assert.equal(res.t, 'play');
  assert.equal(res.undoColor, 'red');
  assert.deepEqual(res.undoAt, { x: 0, y: 0 }); // the piece that passed, so tapping it undoes the pass
});

test('room codes are readable', () => {
  for (let i = 0; i < 50; i++) assert.match(randomRoom(), /^[A-HJ-NP-Z2-9]{5}$/);
  assert.deepEqual(COLORS, ['red', 'blue', 'yellow', 'green']);
});

test('the history (start + standing moves, undone ones dropped) rebuilds every frame exactly', () => {
  let s = 99;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const t = new Table(newGame(31));
  const seen = [{ state: cloneGame(t.game) }];
  for (let i = 0; i < 400 && !t.game.over; i++) {
    if (t.undo.length && rnd() < 0.2) { t.apply({ t: 'undo' }); seen.pop(); continue; }
    const ms = legalPlayerMoves(t.game);
    const m = ms[Math.floor(rnd() * ms.length)];
    const res = t.apply(m ? { t: 'move', x: m.x, y: m.y } : { t: 'pass' });
    assert.ok(!res.error, res.error);
    assert.deepEqual(res.move, t.moves[t.moves.length - 1]);
    seen.push(...res.frames);
  }
  const sync = t.sync();
  assert.deepEqual(sync.history.moves, t.moves);
  const { table, frames } = Table.fromHistory(sync.history.start, sync.history.moves);
  assert.deepEqual(table.game, t.game);
  assert.deepEqual(table.info().undo, t.info().undo);
  assert.equal(frames.length, seen.length);
  assert.deepEqual(frames.map((f) => f.state), seen.map((f) => f.state));
  assert.deepEqual(frames.map((f) => !!f.enemy), seen.map((f) => !!f.enemy));
  t.reset(newGame(5));
  assert.deepEqual(t.sync().history.moves, []);
});

test('changing the difficulty mid-game survives undo and rebuilds from the history', () => {
  const t = new Table(newGame(31, 4));
  assert.equal(t.game.spawnBonus, 4);
  const play = () => { const r = t.apply(firstMove(t.game)); assert.ok(!r.error, r.error); };
  for (let i = 0; i < 5; i++) play();
  const v = t.v;
  assert.equal(t.setSpawnBonus(80).spawnBonus, 80);
  assert.equal(t.v, v);
  t.apply({ t: 'undo' });
  assert.equal(t.game.spawnBonus, 80, 'undo keeps the setting');
  for (let i = 0; i < 4; i++) play();
  t.setSpawnBonus(10); // after the last move
  const h = t.sync().history;
  const { table, frames } = Table.fromHistory(h.start, h.moves, h.spawnBonus);
  assert.deepEqual(table.game, t.game);
  assert.deepEqual(table.undo, t.undo);
  assert.deepEqual(frames[frames.length - 1].state, t.game);
  // A guest can't slip its own bonus in with a move.
  const u = new Table(newGame(31, 10));
  assert.ok(!u.apply({ ...firstMove(u.game), spawnBonus: 500 }).error);
  assert.equal(u.moves[0].spawnBonus, 10);
  assert.equal(u.game.spawnBonus, 10);
});

test('a saved table carries on with its undo and history, or from the bare state if the history no longer fits', () => {
  const t = new Table(newGame(31, 4));
  for (let i = 0; i < 6; i++) t.apply(firstMove(t.game));
  const saved = JSON.parse(JSON.stringify(t.sync())); // as it comes back from storage
  const r = Table.restore(saved);
  assert.deepEqual(r.game, t.game);
  assert.deepEqual(r.undo, t.undo);
  assert.deepEqual(r.moves, t.moves);
  for (const x of [t, r]) x.apply(firstMove(x.game));
  assert.deepEqual(r.game, t.game);

  for (const history of [null, { ...saved.history, moves: saved.history.moves.slice(1) }, { start: {}, moves: [{}] }]) {
    const b = Table.restore({ state: saved.state, history });
    assert.deepEqual(b.game, saved.state);
    assert.deepEqual(b.moves, []);
    assert.equal(b.info().undo, 0);
    assert.ok(!b.apply(firstMove(b.game)).error);
  }
});

test('replay frames keep their panic, sweat and intent; the game-over frame keeps the last ones seen', () => {
  const g = newGame(1);
  g.pieces = [
    { id: 1, side: 'red', type: 'K', x: 0, y: 1 },    // a2, on the white rook's file
    { id: 2, side: 'blue', type: 'R', x: 7, y: 7 },   // h8
    { id: 3, side: 'yellow', type: 'B', x: 7, y: 4 }, // h5
    { id: 4, side: 'green', type: 'N', x: 5, y: 7 },  // f8
    { id: 5, side: 'white', type: 'R', x: 0, y: 0 },  // a1 covers rank 1 and the a-file
  ];
  g.nextId = 6;
  g.turnIdx = 3; // green to play; red, blue and yellow have moved
  const start = cloneGame(g);
  const t = new Table(g);
  assert.ok(!t.apply({ t: 'move', x: 7, y: 6 }).error); // green f8 -> h7: the enemies move next
  assert.equal(t.game.over, true);

  const { frames } = Table.fromHistory(start, t.moves);
  const last = frames.length - 1;
  const before = frameFx(frames, last - 1); // all four have moved, the enemies are about to
  assert.deepEqual(before.panic.map((p) => p.side), ['red']);
  assert.ok(before.intent.some((m) => m.side === 'white' && m.capture && m.to.x === 0 && m.to.y === 1));
  const end = frameFx(frames, last);
  assert.deepEqual(end.intent, before.intent, 'the fatal arrow stays on the game-over board');
  assert.deepEqual(end.panic, [], 'the taken king loses its mark');
  assert.equal(frames.length, 3);
  assert.deepEqual(frameFx(frames, 0).panic.map((p) => p.side), ['red']); // green's turn: red already panicking
  assert.ok(!frameFx(frames, 0).panic.some((p) => p.side === 'green'));
  // The same frames rebuilt from the history a late joiner gets give the same effects.
  const h = t.sync().history;
  const again = Table.fromHistory(h.start, h.moves).frames;
  for (let i = 0; i < frames.length; i++) assert.deepEqual(frameFx(again, i), frameFx(frames, i));
});
