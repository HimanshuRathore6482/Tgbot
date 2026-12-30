'use strict';

const crypto = require('crypto');
const {
  getColorSequence,
  getTokenCoordinates,
  applyDiceRoll,
  applyTokenMove,
  getNextTurnIndex,
} = require('./ludoEngine');

class RoomManager {
  constructor() {
    this.rooms = new Map();        // roomId -> room object
    this.socketToRoom = new Map(); // socketId -> { roomId, playerId }
  }

  _generateRoomId() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[crypto.randomInt(0, chars.length)];
    }
    return this.rooms.has(code) ? this._generateRoomId() : code;
  }

  _createPlayer(socketId, name, color) {
    return {
      id: `p_${crypto.randomBytes(4).toString('hex')}`,
      socketId,
      name: (name || 'Player').toString().trim().slice(0, 24) || 'Player',
      color,
      tokens: [-1, -1, -1, -1],
      finished: false,
      connected: true,
    };
  }

  createRoom(socketId, { playerName, maxPlayers = 2, isPublic = false } = {}) {
    const clampedMax = Math.min(4, Math.max(2, Number(maxPlayers) || 2));
    const roomId = this._generateRoomId();
    const colorSequence = getColorSequence(clampedMax);
    const hostPlayer = this._createPlayer(socketId, playerName || 'Player 1', colorSequence[0]);

    const room = {
      roomId,
      maxPlayers: clampedMax,
      isPublic: Boolean(isPublic),
      colorSequence,
      status: 'WAITING', // WAITING | PLAYING | FINISHED
      players: [hostPlayer],
      currentTurnIndex: 0,
      turnPhase: 'WAITING_FOR_ROLL', // WAITING_FOR_ROLL | WAITING_FOR_MOVE | FINISHED
      lastDiceValue: null,
      validMoves: [],
      consecutiveSixes: 0,
      rankings: [],
      winnerId: null,
      lastEvent: { type: 'ROOM_CREATED', playerId: hostPlayer.id },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      // Internal-only admin override queue (NEVER serialized to players)
      _diceOverrides: [],
    };

    this.rooms.set(roomId, room);
    this.socketToRoom.set(socketId, { roomId, playerId: hostPlayer.id });
    return { ok: true, room, player: hostPlayer };
  }

  joinRoom(socketId, { roomId, playerName } = {}) {
    const normalizedId = (roomId || '').toString().trim().toUpperCase();
    const room = this.rooms.get(normalizedId);
    if (!room) {
      return { ok: false, error: 'Room not found.' };
    }
    if (room.status !== 'WAITING') {
      return { ok: false, error: 'Game has already started or finished.' };
    }
    if (room.players.length >= room.maxPlayers) {
      return { ok: false, error: 'Room is already full.' };
    }
    if (room.players.some((p) => p.socketId === socketId)) {
      return { ok: false, error: 'Already in this room.' };
    }

    const assignedColor = room.colorSequence[room.players.length];
    const player = this._createPlayer(
      socketId,
      playerName || `Player ${room.players.length + 1}`,
      assignedColor
    );

    room.players.push(player);
    room.updatedAt = Date.now();
    this.socketToRoom.set(socketId, { roomId: normalizedId, playerId: player.id });

    if (room.players.length === room.maxPlayers) {
      room.status = 'PLAYING';
      room.currentTurnIndex = 0;
      room.turnPhase = 'WAITING_FOR_ROLL';
      room.lastEvent = {
        type: 'GAME_STARTED',
        joinedPlayerId: player.id,
        firstPlayerId: room.players[0].id,
      };
    } else {
      room.lastEvent = { type: 'PLAYER_JOINED', playerId: player.id, color: player.color };
    }

    return { ok: true, room, player };
  }

  autoMatchmaking(socketId, { playerName, maxPlayers = 2 } = {}) {
    const clampedMax = Math.min(4, Math.max(2, Number(maxPlayers) || 2));
    for (const room of this.rooms.values()) {
      if (
        room.isPublic &&
        room.status === 'WAITING' &&
        room.maxPlayers === clampedMax &&
        room.players.length < room.maxPlayers
      ) {
        return this.joinRoom(socketId, { roomId: room.roomId, playerName });
      }
    }
    return this.createRoom(socketId, {
      playerName,
      maxPlayers: clampedMax,
      isPublic: true,
    });
  }

  startGameEarly(socketId, roomId) {
    const room = this.rooms.get((roomId || '').toUpperCase());
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status !== 'WAITING') return { ok: false, error: 'Game already started.' };
    if (room.players.length < 2) return { ok: false, error: 'Need at least 2 players to start.' };
    if (room.players[0].socketId !== socketId) {
      return { ok: false, error: 'Only the room host can start early.' };
    }

    room.maxPlayers = room.players.length;
    room.status = 'PLAYING';
    room.currentTurnIndex = 0;
    room.turnPhase = 'WAITING_FOR_ROLL';
    room.updatedAt = Date.now();
    room.lastEvent = { type: 'GAME_STARTED', firstPlayerId: room.players[0].id };
    return { ok: true, room };
  }

  /**
   * Queue an admin dice override for a specific room (and optionally a specific playerId).
   */
  queueDiceOverride({ roomId, diceValue, playerId = null }) {
    const normalizedId = (roomId || '').toString().trim().toUpperCase();
    const room = this.rooms.get(normalizedId);
    if (!room) {
      return { ok: false, error: 'Room not found.' };
    }
    const parsedDice = Number(diceValue);
    if (!Number.isInteger(parsedDice) || parsedDice < 1 || parsedDice > 6) {
      return { ok: false, error: 'diceValue must be an integer between 1 and 6.' };
    }
    if (playerId && !room.players.some((p) => p.id === playerId)) {
      return { ok: false, error: 'Target playerId not found in room.' };
    }

    const entry = {
      diceValue: parsedDice,
      playerId: playerId || null,
      queuedAt: Date.now(),
    };
    room._diceOverrides.push(entry);
    room.updatedAt = Date.now();
    return { ok: true, room, override: entry };
  }

  /**
   * Resolve next dice value: consumes matching admin override if queued,
   * otherwise uses cryptographically fair crypto.randomInt(1, 7).
   */
  _resolveDiceValue(room, playerId) {
    if (room._diceOverrides.length > 0) {
      // Prefer player-specific override first, then room-wide next-roll override
      let idx = room._diceOverrides.findIndex((o) => o.playerId === playerId);
      if (idx === -1) {
        idx = room._diceOverrides.findIndex((o) => o.playerId === null);
      }
      if (idx !== -1) {
        const [override] = room._diceOverrides.splice(idx, 1);
        return override.diceValue;
      }
    }
    return crypto.randomInt(1, 7);
  }

  rollDice(socketId) {
    const membership = this.socketToRoom.get(socketId);
    if (!membership) return { ok: false, error: 'You are not in a room.' };
    const room = this.rooms.get(membership.roomId);
    if (!room) return { ok: false, error: 'Room not found.' };

    // Validate turn before consuming any queued override
    if (room.status !== 'PLAYING') {
      return { ok: false, error: 'Game is not currently in progress.' };
    }
    const currentPlayer = room.players[room.currentTurnIndex];
    if (!currentPlayer || currentPlayer.id !== membership.playerId) {
      return { ok: false, error: 'Not your turn.' };
    }
    if (room.turnPhase !== 'WAITING_FOR_ROLL') {
      return { ok: false, error: 'You must move a token before rolling again.' };
    }

    const diceValue = this._resolveDiceValue(room, membership.playerId);
    const result = applyDiceRoll(room, membership.playerId, diceValue);
    if (!result.ok) return result;

    room.updatedAt = Date.now();
    return { ok: true, room, playerId: membership.playerId, ...result };
  }

  moveToken(socketId, tokenIndex) {
    const membership = this.socketToRoom.get(socketId);
    if (!membership) return { ok: false, error: 'You are not in a room.' };
    const room = this.rooms.get(membership.roomId);
    if (!room) return { ok: false, error: 'Room not found.' };

    const result = applyTokenMove(room, membership.playerId, Number(tokenIndex));
    if (!result.ok) return result;

    room.updatedAt = Date.now();
    return { ok: true, room, playerId: membership.playerId, ...result };
  }

  handleDisconnect(socketId) {
    const membership = this.socketToRoom.get(socketId);
    if (!membership) return null;

    this.socketToRoom.delete(socketId);
    const room = this.rooms.get(membership.roomId);
    if (!room) return null;

    const playerIdx = room.players.findIndex((p) => p.id === membership.playerId);
    if (playerIdx === -1) return null;

    const player = room.players[playerIdx];
    player.connected = false;
    room.updatedAt = Date.now();

    if (room.status === 'WAITING') {
      room.players.splice(playerIdx, 1);
      room.lastEvent = { type: 'PLAYER_LEFT', playerId: player.id };
      if (room.players.length === 0) {
        this.rooms.delete(room.roomId);
        return { roomId: room.roomId, deleted: true, room: null };
      }
      return { roomId: room.roomId, deleted: false, room };
    }

    // During an active game: if all players disconnected, clean up the room
    const connectedPlayers = room.players.filter((p) => p.connected);
    if (connectedPlayers.length === 0) {
      this.rooms.delete(room.roomId);
      return { roomId: room.roomId, deleted: true, room: null };
    }

    // If it was the disconnected player's turn, pass turn to keep game moving
    if (room.status === 'PLAYING' && room.currentTurnIndex === playerIdx) {
      room.consecutiveSixes = 0;
      room.validMoves = [];
      room.turnPhase = 'WAITING_FOR_ROLL';
      room.currentTurnIndex = getNextTurnIndex(room.players, room.currentTurnIndex);
    }

    room.lastEvent = {
      type: 'PLAYER_DISCONNECTED',
      playerId: player.id,
      color: player.color,
    };
    return { roomId: room.roomId, deleted: false, room };
  }

  /**
   * Public room state sent to Players (User App).
   * STRICTLY excludes all admin/override internal metadata.
   */
  serializeForPlayers(room) {
    const currentPlayer = room.players[room.currentTurnIndex] || null;
    return {
      roomId: room.roomId,
      status: room.status,
      maxPlayers: room.maxPlayers,
      isPublic: room.isPublic,
      currentTurnPlayerId: currentPlayer ? currentPlayer.id : null,
      currentTurnColor: currentPlayer ? currentPlayer.color : null,
      turnPhase: room.turnPhase,
      lastDiceValue: room.lastDiceValue,
      validMoves: room.validMoves,
      consecutiveSixes: room.consecutiveSixes,
      winnerId: room.winnerId,
      rankings: room.rankings,
      lastEvent: room.lastEvent,
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        connected: p.connected,
        finished: p.finished,
        tokens: p.tokens.map((steps, idx) => ({
          id: idx,
          ...getTokenCoordinates(p.color, steps),
        })),
      })),
      updatedAt: room.updatedAt,
    };
  }

  /**
   * Admin room snapshot sent ONLY to authenticated admins.
   * Includes full board coordinates + queued dice overrides.
   */
  serializeForAdmin(room) {
    return {
      ...this.serializeForPlayers(room),
      pendingOverrides: room._diceOverrides.map((o) => ({
        diceValue: o.diceValue,
        playerId: o.playerId,
        queuedAt: o.queuedAt,
      })),
    };
  }

  getAllRoomsForAdmin() {
    const list = [];
    for (const room of this.rooms.values()) {
      list.push(this.serializeForAdmin(room));
    }
    return list;
  }

  getStats() {
    let totalPlayers = 0;
    for (const room of this.rooms.values()) {
      totalPlayers += room.players.filter((p) => p.connected).length;
    }
    return {
      activeRooms: this.rooms.size,
      totalPlayers,
    };
  }
}

module.exports = { RoomManager };
