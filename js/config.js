// Central tuning knobs for Crossfire. Everything balance-related lives here.
// Coordinates: x = file (0 = a, 7 = h), y = rank (0 = rank 1, 7 = rank 8).

export const CONFIG = {
  boardSize: 8,

  // The four co-op players, in turn order.
  players: [
    { id: 'red',    name: 'Red',    type: 'K', start: 'e4' },
    { id: 'blue',   name: 'Blue',   type: 'R', start: 'd4' },
    { id: 'yellow', name: 'Yellow', type: 'B', start: 'e5' },
    { id: 'green',  name: 'Green',  type: 'N', start: 'd5' },
  ],

  // Game ends when any of these player pieces is captured.
  losingPieces: ['red'],

  // On a captured player's next turn they drop a pawn of their color onto any empty
  // square of rank 1 (that is their move). The pawn moves up the board and promotes
  // back to the player's piece on rank 8.
  respawnAsPawn: true,

  // Piece values. Enemies capture greedily by these numbers; player "points" use them too.
  values: { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 100 },

  // When an enemy could take either a colored piece or an opposite-army piece
  // of the same value, prefer the colored piece.
  preferColoredOnTie: true,

  // Enemies won't take a colored piece another colored piece defends,
  // except these piece types, which take defended pieces anyway.
  ignoresProtection: ['P'],

  // Defense lines from colored pieces of these types stay hidden until that
  // player's turn this round is over (they hide again when red's turn starts).
  lateDefenseLines: ['N', 'P'],

  // Can players skip their move? Off by default, like chess. A player with no
  // legal move always passes.
  allowPass: false,

  // Within the enemy turn, armies move in this order. Each army's pieces move
  // simultaneously; the next army then plans against the updated board.
  armyOrder: ['white', 'black'],
  // White enters at the bottom (rank 1) and pushes up; black enters at the top and pushes down.
  armies: {
    white: { spawnRank: 0, dir: +1 },
    black: { spawnRank: 7, dir: -1 },
  },

  // A colored piece that captures a queen becomes a queen for its next `turns` turns
  // (a pass counts as a turn), then reverts. Another queen capture resets the count.
  // When the `sharer` captures a queen, every other player becomes a queen instead.
  queenPowerUp: { turns: 2, sharer: 'red' },

  // Pawns (enemy and colored) may move two squares forward on their first move.
  pawnDoubleStep: true,

  // Once per game, on the king's turn, the red king may trade places with the blue rook
  // (anywhere on the board, only while blue is a rook: not as a pawn or a powered-up queen). It uses the king's turn. Set to null to disable.
  kingRookSwap: { king: 'red', rook: 'blue' },

  // What happens when an enemy pawn reaches the far edge: 'queen' | 'remove' | 'stay'.
  pawnPromotion: 'queen',

  // When an army's king is captured, every other piece of that army falls too. A player
  // who takes the king is credited with the whole army; if the other army takes it,
  // nobody is credited.
  kingCaptureWipesArmy: true,

  spawn: {
    // Pieces placed per army before round 1.
    initialPawns: 3,
    // Expected spawns per army per round = base + growth * round, capped.
    // The fractional part is the chance of one extra spawn.
    rateBase: 0.35,
    rateGrowth: 0.04,
    rateMax: 3,
    // Extra pawns per army per round, rolled separately and uncapped: round × pawnRatePerRound.
    // Round 1 = 1% chance, round 100 = one sure pawn, round 115 = one plus a 15% chance of a second.
    pawnRatePerRound: 0.01,
    // Relative odds of each piece type, as a function of the round number.
    // A type with weight <= 0 can't spawn yet. Higher pieces ramp up over time,
    // so the average spawned value climbs.
    weights: {
      P: (r) => 10,
      N: (r) => (r >= 4 ? (r - 3) * 0.6 : 0),
      B: (r) => (r >= 6 ? (r - 5) * 0.6 : 0),
      R: (r) => (r >= 10 ? (r - 9) * 0.4 : 0),
      Q: (r) => (r >= 18 ? (r - 17) * 0.25 : 0),
      K: (r) => (r >= 25 ? (r - 24) * 0.5 : 0),
    },
    // Difficulty: the "rounds later" box in Settings adds up to this many rounds to the
    // round number used for all of the above (see spawnRound in engine.js).
    maxBonusRounds: 999,
    // At most this many kings per army on the board at once.
    maxKingsPerArmy: 1,
  },

  animation: {
    moveMs: 500,          // each piece glides for this long, one after another
    finalCaptureMs: 1500, // the capture that ends the game (red king taken) glides this slowly
    enemyTurnMaxMs: 6000, // if an enemy turn has many moves, speed each one up to fit this total
    dustParticles: 14,    // particles left behind by each captured piece
    maxDustMarks: 250,    // oldest dust is cleared past this many captures
  },
};

export const PLAYER_ORDER = CONFIG.players.map((p) => p.id);
