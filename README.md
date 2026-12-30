# Ludo Multiplayer Backend (Railway.app Ready)

Real-time, server-authoritative 2–4 player Ludo multiplayer backend built with **Node.js (v18+)**, **Express**, and **Socket.IO**, featuring an in-memory concurrent room manager, Railway health checks, and a secret Admin Live Monitor & Dice Override system.

## Features
- **Server-Authoritative Ludo Engine (`src/ludoEngine.js`):**
  - 2 to 4 players per room (`RED`, `GREEN`, `YELLOW`, `BLUE`; diagonally opposite `RED` vs `YELLOW` for 2P).
  - Full Ludo rules: open token only on `6`, 8 safe star/start tiles (`0, 8, 13, 21, 26, 34, 39, 47`), opponent capture back to base, extra turn on `6`/capture/home finish, three consecutive `6`s turn-forfeit rule, and win-state/ranking detection.
- **Concurrent Room & Matchmaking Manager (`src/roomManager.js`):**
  - Fast in-memory state (no external database required).
  - Supports `create_room`, `join_room`, `auto_matchmaking`, and `start_game`.
- **Secret Admin Live Monitor & Dice Override (`server.js`):**
  - Protected via `ADMIN_SECRET_KEY` (timing-safe comparison; fallback: `"srking_admin_2026"`).
  - `admin_join` returns all active rooms, connected players, turn info, and full token coordinates.
  - `admin_room_update` streams live board mirrors to connected admins on every state change.
  - `admin_override_dice` queues an exact roll (`1–6`) for a room or specific player with seamless fallback to `crypto.randomInt(1, 7)` and zero override leakage in player payloads.
- **Railway Health Checks:** `GET /` and `GET /health` return JSON status, active room count, connected players, and uptime.

## Quick Local Setup
```bash
npm install
npm start
```

Run the automated integration test suite (with server running on port 3000):
```bash
npm test
```

## 1-Click Deploy on Railway.app
1. Push this folder to a GitHub repository (or deploy via Railway CLI: `railway up`).
2. Railway automatically detects `package.json` and `railway.json` (`npm start` + `/health` healthcheck).
3. In Railway **Variables**, set:
   - `ADMIN_SECRET_KEY` = your private admin key (defaults to `srking_admin_2026` if unset)
   - `CORS_ORIGIN` = `*` (or your frontend domain)
   - `PORT` is injected automatically by Railway.

## Socket.IO Events Reference

### Player Events
| Event | Payload | Description |
| --- | --- | --- |
| `create_room` | `{ playerName, maxPlayers, isPublic }` | Create a private or public 2–4 player room |
| `join_room` | `{ roomId, playerName }` | Join an existing waiting room |
| `auto_matchmaking` | `{ playerName, maxPlayers }` | Join an open public room or create one |
| `start_game` | `{ roomId }` | Host starts a 2+ player waiting room early |
| `roll_dice` | `{}` | Roll dice on your turn (emits `dice_rolled` & `game_state_update`) |
| `move_token` | `{ tokenIndex }` | Move legal token `0..3` (emits `game_state_update`) |

### Secret Admin Events
| Event | Payload | Description |
| --- | --- | --- |
| `admin_join` | `{ secretKey }` | Authenticate admin & receive all active rooms |
| `admin_override_dice` | `{ roomId, diceValue, playerId? }` | Queue exact dice value (`1..6`) for next roll |
| *(server → admin)* `admin_room_update` | Full room state + `pendingOverrides` | Live mirrored board state on every room update |
| *(server → admin)* `admin_room_closed` | `{ roomId }` | Emitted when an empty room is cleaned up |
