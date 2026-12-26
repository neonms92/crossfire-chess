// The authoritative game ("table") and the messages it produces. No DOM, no network.
//
// Solo play and hosting both run every action through a Table. A guest never changes its own
// game: it sends the action to the host, the host's Table checks it against the real game and
// the sender's colors, and every screen (host's included) plays back the message it returns.
// So all screens see the same states, in the same order, with the same animations.

import { PLAYER_ORDER } from './config.js';
import {
  legalPlayerMoves, playerMove, passTurn, runEnemyTurn, canPass, currentPlayer, cloneGame, playerPiece,
  boardFx, fxOnBoard, cleanSpawnBonus,
} from './engine.js';

export const COLORS = PLAYER_ORDER;

export class Table {
  constructor(game) {
    this.game = game;
    this.undo = []; // [{ state, color, at }]: the game before each player action this round;
                    // at = where that player's piece is afterwards (tap it to undo), null if it has none
    this.v = 0;     // bumped by every change, so a request made against an old position is refused
    // The whole game so far, for replays: where it began and every move still standing (undone ones
    // are dropped). The engine is deterministic, so replaying these rebuilds every state exactly.
    this.start = cloneGame(game);
    this.moves = [];
  }

  /**
   * Rebuild a table from a history. Returns { table, frames } where frames is every state in order,
   * [{ state, enemy }], starting with the start position: what a replay steps through.
   * Each move carries the spawn bonus it was played under; spawnBonus is the setting now.
   */
  static fromHistory(start, moves, spawnBonus) {
    const table = new Table(cloneGame(start));
    const frames = [{ state: cloneGame(start) }];
    for (const m of moves) {
      table.setSpawnBonus(m.spawnBonus);
      const res = table.apply(m);
      if (res.error) throw new Error('history does not replay: ' + res.error);
      frames.push(...res.frames);
    }
    if (spawnBonus !== undefined) {
      table.setSpawnBonus(spawnBonus);
      frames[frames.length - 1].state.spawnBonus = table.game.spawnBonus;
    }
    return { table, frames };
  }

  /**
   * A table to carry on from { state, history } (what sync() sends). The history, needed for undo
   * and replays, is dropped if it no longer leads to that state (say, the rules changed since).
   */
  static restore({ state, history }) {
    if (history) {
      try {
        const { table } = Table.fromHistory(history.start, history.moves, history.spawnBonus);
        if (JSON.stringify(table.game) === JSON.stringify(state)) return table;
      } catch (e) { console.warn(e); }
    }
    return new Table(cloneGame(state));
  }

  history() { return { start: cloneGame(this.start), moves: this.moves.map((m) => ({ ...m })), spawnBonus: this.game.spawnBonus }; }

  info() {
    const top = this.undo[this.undo.length - 1];
    return { undo: this.undo.length, undoColor: top ? top.color : null, undoAt: top ? top.at : null, v: this.v };
  }

  /** The current position, for a player who just joined. */
  sync() { return { t: 'sync', state: cloneGame(this.game), history: this.history(), ...this.info() }; }

  /** Start over from a new game (new game, restart with seed). */
  reset(game) {
    this.game = game;
    this.undo = [];
    this.start = cloneGame(game);
    this.moves = [];
    this.v++;
    return { t: 'reset', state: cloneGame(game), ...this.info() };
  }

  /**
   * Change the difficulty from the next spawn on. It is a setting, not a move: undo doesn't take
   * it back, and requests already on their way stay valid (v doesn't change).
   */
  setSpawnBonus(n) {
    const spawnBonus = cleanSpawnBonus(n);
    this.game.spawnBonus = spawnBonus;
    for (const u of this.undo) u.state.spawnBonus = spawnBonus;
    return { t: 'spawnBonus', spawnBonus, ...this.info() };
  }

  /**
   * action: { t: 'move', x, y } | { t: 'pass' } | { t: 'undo' }, optionally with v (the version the
   * sender saw). colors: the colors the sender may play, or null for any.
   * Returns { error } or the message every screen should play.
   */
  apply(action, colors = null) {
    const may = (c) => !colors || colors.has(c);
    if (!action || typeof action !== 'object') return { error: 'bad request' };
    if (action.v !== undefined && action.v !== this.v) return { error: 'the board changed first' };
    const g = this.game;

    if (action.t === 'undo') {
      const top = this.undo[this.undo.length - 1];
      if (!top) return { error: 'nothing to undo' };
      if (!may(top.color)) return { error: `you can't undo ${top.color}'s move` };
      this.undo.pop();
      this.moves.pop();
      this.game = top.state;
      this.v++;
      return { t: 'undo', state: cloneGame(top.state), ...this.info() };
    }

    if (g.over) return { error: 'the game is over' };
    if (g.awaitingEnemy) return { error: 'the enemies are moving' };
    const color = currentPlayer(g);
    if (!may(color)) return { error: `you don't have ${color}` };
    if (action.t === 'move') {
      const x = action.x, y = action.y;
      if (!legalPlayerMoves(g).some((m) => m.x === x && m.y === y)) return { error: 'not a legal move' };
    } else if (action.t === 'pass') {
      if (!canPass(g)) return { error: 'passing is only allowed with no legal move' };
    } else {
      return { error: 'bad request' };
    }

    const before = cloneGame(g);
    const move = action.t === 'move' ? { t: 'move', x: action.x, y: action.y } : { t: 'pass' };
    move.spawnBonus = g.spawnBonus;
    this.moves.push(move);
    if (action.t === 'move') playerMove(g, action.x, action.y); else passTurn(g);
    const frames = [{ state: cloneGame(g) }];
    if (g.awaitingEnemy) {
      runEnemyTurn(g);
      frames.push({ state: cloneGame(g), enemy: true });
      this.undo = []; // undo only reaches back to the last enemy turn
    } else {
      const now = playerPiece(g, color);
      const at = now ? { x: now.x, y: now.y } : null;
      this.undo.push({ state: before, color, at });
    }
    this.v++;
    return { t: 'play', color, move, frames, ...this.info() };
  }
}

/**
 * The panic lines, sweat drops, defense lines and intent arrows to show on replay frame i, as they
 * were when that frame was live. The final frame of a finished game keeps the ones the team saw
 * as the enemies made their last move (the game-over board would otherwise show none), less marks
 * on pieces that have since moved or been taken.
 */
export function frameFx(frames, i) {
  const f = frames[i];
  if (f.state.over) return i > 0 ? fxOnBoard(boardFx(frames[i - 1].state), f.state.pieces) : boardFx(f.state);
  return boardFx(f.state);
}

/** A short room code that is easy to read aloud (no 0/O, 1/I). */
export function randomRoom(len = 5, rnd = Math.random) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < len; i++) s += abc[Math.floor(rnd() * abc.length)];
  return s;
}

/** Roster sent to everyone: [{ id, name, host, colors: [...] }]. */
export function rosterMessage(players) {
  return { t: 'roster', players: players.map((p) => ({ id: p.id, name: p.name, host: !!p.host, colors: [...p.colors] })) };
}
