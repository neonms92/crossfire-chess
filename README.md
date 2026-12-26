# Crossfire

A 4-player co-op PvE chess experiment. A green knight, yellow bishop, blue rook and red king
start on the four center squares. White pieces pour in from the bottom edge and black pieces
from the top, growing more numerous and more valuable each round. Keep the red king alive.

## Play

Hosted on GitHub Pages (deployed from `main` by `.github/workflows/pages.yml`).

Locally, any static server works (ES modules don't load from `file://`):

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

Add `?seed=123` to the URL to replay a specific game.

## Network play

Click 📡 at any point in a game. **Host this game** gives a five-letter room code and an invite
link; friends **Join** with the code and pick up the game as it stands. The host ticks which of the
four colors each player may move (several players can share a color; the host starts with all four).

Each browser keeps the same room code for every game it hosts, so one invite link always works while
that browser is hosting. **New code** replaces it: players in the room stay, old links stop working.

It works the way [Arborism](https://github.com/neonms92/arborism)'s netplay does: PeerJS
(`vendor/peerjs`, copied from Arborism) uses the free public PeerJS signaling server to introduce
the browsers, then a WebRTC data channel carries the game directly between them. No game server.

The host is authoritative (`js/netplay.js`). A guest sends a move, pass or undo request; the host
checks it against the real game and the guest's colors, then sends every screen the resulting
states and engine events, which each screen animates the same way. Only the host can start a new
game. When the host presses **Stop hosting**, guests keep playing on their own from that position.

The host's browser saves the room (game, code, everyone's colors) at every change. Reloading the
host's page reopens it, and so does joining your own code or opening your own invite link, or
pressing Reopen on a later visit. Guests wait meanwhile, or choose to play on alone. If another tab
already has the room open, that tab joins as a guest. The saved room exists only in that browser.

A guest whose connection drops, or whose page reloads, reconnects by itself and gets the game as it
now stands. The host remembers each player's colors for as long as the room is open, by a random key
kept in the player's browser, so anyone who comes back can move the same pieces as before.

For testing: `?signal=127.0.0.1:9000` points at a local PeerServer (`npx peerjs --port 9000`), and
`?ice=[...]` sets STUN/TURN servers.

## Rules (current prototype)

- Turn order: red king, blue rook, yellow bishop, green knight. Each player moves their one piece
  with normal chess moves. No check rules, and colored pieces can't capture each other.
- After green, all white pieces move at once, then all black pieces (planning against the board
  white left behind), then new pieces spawn.
- Enemies take the most valuable piece they can reach. They take the other army freely. Enemy pawns
  take any colored piece; other enemies only take a colored piece no other colored piece defends.
- Otherwise pawns push forward and other pieces close in on the nearest colored piece.
  Enemy pawns that cross the board become queens.
- Any pawn may move two squares on its first move. A hostile pawn can then take it en passant, on the
  square it skipped, until the double-stepper's side moves again. White and
  colored pawns both march up the board, so a white pawn can catch a colored pawn this way (or the
  reverse) from beside the square it started on; the log says "takes green pawn on f3 en passant,
  landing on f2".
- The game ends when the red king is captured. Another captured player returns as a pawn of their
  color on rank 1 (White's side) and becomes their original piece again on reaching rank 8.
- From round 25 the armies can bring a king, more often as the game goes on. A player who takes an army's king takes that whole army.
- Stats per player: captures, points, defends (each time an enemy moves wishing it could have taken
  a piece this player was guarding), and times lost.
- Undo goes back through every move of the current round, until the enemies move. Tapping the
  piece that made the last move (or pass) undoes it too.

## Tuning

All balance numbers live in [`js/config.js`](js/config.js): starting squares, piece values,
spawn rate curve, which piece types unlock when, pawn promotion, and the protected-capture rule.

The difficulty box in Settings adds rounds to the round number the spawner uses (spawn count, piece
types and the extra pawn roll), without changing the round shown. It applies from the next spawn and
to new games; in network play the host's setting counts.

## Code

- `js/engine.js`: rules, enemy AI, simultaneous move resolution, spawning (no DOM).
- `js/ui.js`: board rendering and input.
- `test/`: `npm test` (Node 20+, no dependencies).
