'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { RoomManager } = require('./src/roomManager');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_SECRET_KEY = process.env.ADMIN_SECRET_KEY || 'srking_admin_2026';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const ADMIN_ROOM = '__admins__';

const app = express();
app.disable('x-powered-by');
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json({ limit: '16kb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN,
    methods: ['GET', 'POST'],
  },
  pingInterval: 25000,
  pingTimeout: 20000,
});

const roomManager = new RoomManager();
const startedAt = Date.now();

/**
 * Timing-safe admin secret verification.
 */
function verifyAdminSecret(providedKey) {
  if (typeof providedKey !== 'string') return false;
  const a = Buffer.from(providedKey, 'utf8');
  const b = Buffer.from(ADMIN_SECRET_KEY, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Emit synchronized state to all players in a room AND mirror to connected admins.
 */
function broadcastRoomState(room) {
  if (!room) return;
  io.to(room.roomId).emit('game_state_update', roomManager.serializeForPlayers(room));
  io.to(ADMIN_ROOM).emit('admin_room_update', roomManager.serializeForAdmin(room));
}

// ============================================================================
// HTTP Health Check Routes (Railway Ready)
// ============================================================================
function buildHealthPayload() {
  const stats = roomManager.getStats();
  return {
    status: 'ok',
    service: 'ludo-railway-backend',
    activeRooms: stats.activeRooms,
    totalPlayers: stats.totalPlayers,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  };
}

app.get('/', (req, res) => {
  res.status(200).json(buildHealthPayload());
});

app.get('/health', (req, res) => {
  res.status(200).json(buildHealthPayload());
});

// ============================================================================
// Socket.IO Multiplayer & Secret Admin Events
// ============================================================================
io.on('connection', (socket) => {
  socket.data.isAdmin = false;

  // --- PLAYER EVENTS ---

  socket.on('create_room', (payload = {}, ack) => {
    const result = roomManager.createRoom(socket.id, payload);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }

    socket.join(result.room.roomId);
    const playerState = roomManager.serializeForPlayers(result.room);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        roomId: result.room.roomId,
        playerId: result.player.id,
        color: result.player.color,
        state: playerState,
      });
    }
    broadcastRoomState(result.room);
  });

  socket.on('join_room', (payload = {}, ack) => {
    const result = roomManager.joinRoom(socket.id, payload);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }

    socket.join(result.room.roomId);
    const playerState = roomManager.serializeForPlayers(result.room);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        roomId: result.room.roomId,
        playerId: result.player.id,
        color: result.player.color,
        state: playerState,
      });
    }
    broadcastRoomState(result.room);
  });

  socket.on('auto_matchmaking', (payload = {}, ack) => {
    const result = roomManager.autoMatchmaking(socket.id, payload);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }

    socket.join(result.room.roomId);
    const playerState = roomManager.serializeForPlayers(result.room);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        roomId: result.room.roomId,
        playerId: result.player.id,
        color: result.player.color,
        state: playerState,
      });
    }
    broadcastRoomState(result.room);
  });

  socket.on('start_game', (payload = {}, ack) => {
    const result = roomManager.startGameEarly(socket.id, payload.roomId);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }
    if (typeof ack === 'function') {
      ack({ ok: true, state: roomManager.serializeForPlayers(result.room) });
    }
    broadcastRoomState(result.room);
  });

  socket.on('roll_dice', (payload = {}, ack) => {
    const result = roomManager.rollDice(socket.id);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }

    // Identical payload whether random or admin-overridden (zero leakage)
    const rollPayload = {
      roomId: result.room.roomId,
      playerId: result.playerId,
      diceValue: result.diceValue,
      validMoves: result.validMoves,
    };

    io.to(result.room.roomId).emit('dice_rolled', rollPayload);
    if (typeof ack === 'function') {
      ack({ ok: true, ...rollPayload });
    }
    broadcastRoomState(result.room);
  });

  socket.on('move_token', (payload = {}, ack) => {
    const result = roomManager.moveToken(socket.id, payload.tokenIndex);
    if (!result.ok) {
      if (typeof ack === 'function') ack(result);
      return;
    }

    if (typeof ack === 'function') {
      ack({
        ok: true,
        fromSteps: result.fromSteps,
        toSteps: result.toSteps,
        capturedTokens: result.capturedTokens,
        reachedHome: result.reachedHome,
        extraTurn: result.extraTurn,
        gameFinished: result.gameFinished,
      });
    }
    broadcastRoomState(result.room);
  });

  // --- SECRET ADMIN EVENTS ---

  socket.on('admin_join', (payload = {}, ack) => {
    const secretKey = payload.secretKey || payload.secret;
    if (!verifyAdminSecret(secretKey)) {
      const errResp = { ok: false, error: 'Unauthorized: invalid admin secret key.' };
      socket.emit('admin_error', errResp);
      if (typeof ack === 'function') ack(errResp);
      return;
    }

    socket.data.isAdmin = true;
    socket.join(ADMIN_ROOM);

    const snapshot = {
      ok: true,
      rooms: roomManager.getAllRoomsForAdmin(),
      stats: roomManager.getStats(),
    };
    socket.emit('admin_authenticated', snapshot);
    if (typeof ack === 'function') ack(snapshot);
  });

  socket.on('admin_override_dice', (payload = {}, ack) => {
    if (!socket.data.isAdmin) {
      const errResp = { ok: false, error: 'Unauthorized: admin authentication required.' };
      socket.emit('admin_error', errResp);
      if (typeof ack === 'function') ack(errResp);
      return;
    }

    const result = roomManager.queueDiceOverride({
      roomId: payload.roomId,
      diceValue: payload.diceValue,
      playerId: payload.playerId || null,
    });

    if (!result.ok) {
      socket.emit('admin_error', result);
      if (typeof ack === 'function') ack(result);
      return;
    }

    const ackPayload = {
      ok: true,
      roomId: result.room.roomId,
      override: result.override,
      pendingOverrides: result.room._diceOverrides.length,
    };
    socket.emit('admin_override_ack', ackPayload);
    if (typeof ack === 'function') ack(ackPayload);

    // Mirror updated override queue to all connected admins (never to players)
    io.to(ADMIN_ROOM).emit('admin_room_update', roomManager.serializeForAdmin(result.room));
  });

  // --- DISCONNECT ---

  socket.on('disconnect', () => {
    const outcome = roomManager.handleDisconnect(socket.id);
    if (!outcome) return;

    if (outcome.deleted) {
      io.to(ADMIN_ROOM).emit('admin_room_closed', { roomId: outcome.roomId });
    } else if (outcome.room) {
      broadcastRoomState(outcome.room);
    }
  });
});

// ============================================================================
// Startup & Graceful Shutdown (Railway Container Lifecycle)
// ============================================================================
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Ludo Server] Listening on 0.0.0.0:${PORT}`);
});

function shutdown(signal) {
  console.log(`[Ludo Server] Received ${signal}, shutting down gracefully...`);
  io.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
