'use strict';

const COLORS = ['RED', 'GREEN', 'YELLOW', 'BLUE'];

// Starting global tile index on the 52-tile outer Ludo loop (0..51)
const START_INDEX = {
  RED: 0,
  GREEN: 13,
  YELLOW: 26,
  BLUE: 39,
};

// Standard 8 safe squares (4 colored start squares + 4 star squares)
const SAFE_TILES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

const TRACK_LENGTH = 52;
const HOME_STRETCH_START = 51; // steps 51..55 are private home column
const HOME_FINISH_STEP = 56;   // step 56 = token reached home triangle

/**
 * Assign balanced board colors based on maxPlayers (2..4).
 * For 2 players, seats are diagonally opposite (RED vs YELLOW).
 */
function getColorSequence(maxPlayers) {
  if (maxPlayers === 2) return ['RED', 'YELLOW'];
  if (maxPlayers === 3) return ['RED', 'GREEN', 'YELLOW'];
  return ['RED', 'GREEN', 'YELLOW', 'BLUE'];
}

/**
 * Convert a token's relative step count (-1..56) into rich coordinate data
 * for both the User App UI and Admin Live Monitor.
 */
function getTokenCoordinates(color, steps) {
  if (steps === -1) {
    return { steps: -1, zone: 'BASE', globalPos: null, homeIndex: null, isSafe: true };
  }
  if (steps >= 0 && steps < HOME_STRETCH_START) {
    const globalPos = (START_INDEX[color] + steps) % TRACK_LENGTH;
    return {
      steps,
      zone: 'TRACK',
      globalPos,
      homeIndex: null,
      isSafe: SAFE_TILES.has(globalPos),
    };
  }
  if (steps >= HOME_STRETCH_START && steps < HOME_FINISH_STEP) {
    return {
      steps,
      zone: 'HOME_STRETCH',
      globalPos: null,
      homeIndex: steps - HOME_STRETCH_START, // 0..4
      isSafe: true,
    };
  }
  return {
    steps: HOME_FINISH_STEP,
    zone: 'HOME',
    globalPos: null,
    homeIndex: 5,
    isSafe: true,
  };
}

/**
 * Compute all legal token indices (0..3) that a player can move given a dice value.
 */
function getValidMoves(player, diceValue) {
  const valid = [];
  for (let i = 0; i < player.tokens.length; i++) {
    const steps = player.tokens[i];
    if (steps === -1) {
      if (diceValue === 6) valid.push(i);
    } else if (steps < HOME_FINISH_STEP && steps + diceValue <= HOME_FINISH_STEP) {
      valid.push(i);
    }
  }
  return valid;
}

/**
 * Check if a player has brought all 4 tokens home.
 */
function hasPlayerWon(player) {
  return player.tokens.every((steps) => steps === HOME_FINISH_STEP);
}

/**
 * Find the next unfinished, connected (or active) player index in turn order.
 */
function getNextTurnIndex(players, currentIndex) {
  const total = players.length;
  for (let offset = 1; offset <= total; offset++) {
    const idx = (currentIndex + offset) % total;
    if (!players[idx].finished) {
      return idx;
    }
  }
  return currentIndex;
}

/**
 * Process a dice roll on a room state (mutates room state cleanly and returns event summary).
 */
function applyDiceRoll(room, playerId, diceValue) {
  if (room.status !== 'PLAYING') {
    return { ok: false, error: 'Game is not currently in progress.' };
  }
  const currentPlayer = room.players[room.currentTurnIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    return { ok: false, error: 'Not your turn.' };
  }
  if (room.turnPhase !== 'WAITING_FOR_ROLL') {
    return { ok: false, error: 'You must move a token before rolling again.' };
  }

  room.lastDiceValue = diceValue;

  // Three consecutive 6s rule -> forfeit turn immediately
  if (diceValue === 6) {
    room.consecutiveSixes += 1;
    if (room.consecutiveSixes >= 3) {
      room.consecutiveSixes = 0;
      room.validMoves = [];
      room.turnPhase = 'WAITING_FOR_ROLL';
      room.currentTurnIndex = getNextTurnIndex(room.players, room.currentTurnIndex);
      room.lastEvent = {
        type: 'THREE_SIXES_FORFEIT',
        playerId,
        color: currentPlayer.color,
        diceValue,
        nextPlayerId: room.players[room.currentTurnIndex].id,
      };
      return { ok: true, diceValue, validMoves: [], turnForfeited: true };
    }
  } else {
    room.consecutiveSixes = 0;
  }

  const validMoves = getValidMoves(currentPlayer, diceValue);
  room.validMoves = validMoves;

  if (validMoves.length === 0) {
    // No legal moves available -> pass turn
    room.consecutiveSixes = 0;
    room.turnPhase = 'WAITING_FOR_ROLL';
    room.currentTurnIndex = getNextTurnIndex(room.players, room.currentTurnIndex);
    room.lastEvent = {
      type: 'NO_VALID_MOVES',
      playerId,
      color: currentPlayer.color,
      diceValue,
      nextPlayerId: room.players[room.currentTurnIndex].id,
    };
    return { ok: true, diceValue, validMoves: [], turnPassed: true };
  }

  room.turnPhase = 'WAITING_FOR_MOVE';
  room.lastEvent = {
    type: 'DICE_ROLLED',
    playerId,
    color: currentPlayer.color,
    diceValue,
    validMoves,
  };
  return { ok: true, diceValue, validMoves };
}

/**
 * Process a token move on a room state.
 */
function applyTokenMove(room, playerId, tokenIndex) {
  if (room.status !== 'PLAYING') {
    return { ok: false, error: 'Game is not currently in progress.' };
  }
  const currentPlayer = room.players[room.currentTurnIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    return { ok: false, error: 'Not your turn.' };
  }
  if (room.turnPhase !== 'WAITING_FOR_MOVE') {
    return { ok: false, error: 'Roll the dice before moving a token.' };
  }
  if (!Number.isInteger(tokenIndex) || !room.validMoves.includes(tokenIndex)) {
    return { ok: false, error: 'Invalid token move.' };
  }

  const diceValue = room.lastDiceValue;
  const oldSteps = currentPlayer.tokens[tokenIndex];
  const newSteps = oldSteps === -1 ? 0 : oldSteps + diceValue;
  currentPlayer.tokens[tokenIndex] = newSteps;

  // Check capture on outer track (steps 0..50)
  const capturedTokens = [];
  if (newSteps >= 0 && newSteps < HOME_STRETCH_START) {
    const landingGlobal = (START_INDEX[currentPlayer.color] + newSteps) % TRACK_LENGTH;
    if (!SAFE_TILES.has(landingGlobal)) {
      for (const opponent of room.players) {
        if (opponent.id === currentPlayer.id) continue;
        for (let t = 0; t < opponent.tokens.length; t++) {
          const oppSteps = opponent.tokens[t];
          if (oppSteps >= 0 && oppSteps < HOME_STRETCH_START) {
            const oppGlobal = (START_INDEX[opponent.color] + oppSteps) % TRACK_LENGTH;
            if (oppGlobal === landingGlobal) {
              opponent.tokens[t] = -1; // Send opponent token back to base
              capturedTokens.push({
                playerId: opponent.id,
                color: opponent.color,
                tokenIndex: t,
                globalPos: landingGlobal,
              });
            }
          }
        }
      }
    }
  }

  const reachedHome = newSteps === HOME_FINISH_STEP;
  let playerFinishedNow = false;

  if (reachedHome && hasPlayerWon(currentPlayer)) {
    currentPlayer.finished = true;
    playerFinishedNow = true;
    if (!room.rankings.includes(currentPlayer.id)) {
      room.rankings.push(currentPlayer.id);
    }
  }

  // Check if the match is complete
  const unfinishedPlayers = room.players.filter((p) => !p.finished);
  if (unfinishedPlayers.length <= 1) {
    if (unfinishedPlayers.length === 1 && !room.rankings.includes(unfinishedPlayers[0].id)) {
      room.rankings.push(unfinishedPlayers[0].id);
    }
    room.status = 'FINISHED';
    room.winnerId = room.rankings[0] || currentPlayer.id;
    room.turnPhase = 'FINISHED';
    room.validMoves = [];
    room.lastEvent = {
      type: 'GAME_FINISHED',
      playerId,
      color: currentPlayer.color,
      tokenIndex,
      fromSteps: oldSteps,
      toSteps: newSteps,
      capturedTokens,
      winnerId: room.winnerId,
      rankings: room.rankings,
    };
    return {
      ok: true,
      fromSteps: oldSteps,
      toSteps: newSteps,
      capturedTokens,
      reachedHome,
      extraTurn: false,
      gameFinished: true,
      winnerId: room.winnerId,
    };
  }

  // Determine extra turn: rolling a 6, capturing an opponent, or reaching home (if not finished)
  const extraTurn =
    !playerFinishedNow && (diceValue === 6 || capturedTokens.length > 0 || reachedHome);

  if (!extraTurn) {
    room.consecutiveSixes = 0;
    room.currentTurnIndex = getNextTurnIndex(room.players, room.currentTurnIndex);
  }

  room.turnPhase = 'WAITING_FOR_ROLL';
  room.validMoves = [];
  room.lastEvent = {
    type: capturedTokens.length > 0 ? 'TOKEN_CAPTURED' : 'TOKEN_MOVED',
    playerId,
    color: currentPlayer.color,
    tokenIndex,
    fromSteps: oldSteps,
    toSteps: newSteps,
    capturedTokens,
    reachedHome,
    extraTurn,
    nextPlayerId: room.players[room.currentTurnIndex].id,
  };

  return {
    ok: true,
    fromSteps: oldSteps,
    toSteps: newSteps,
    capturedTokens,
    reachedHome,
    extraTurn,
    gameFinished: false,
  };
}

module.exports = {
  COLORS,
  START_INDEX,
  SAFE_TILES,
  TRACK_LENGTH,
  HOME_STRETCH_START,
  HOME_FINISH_STEP,
  getColorSequence,
  getTokenCoordinates,
  getValidMoves,
  hasPlayerWon,
  getNextTurnIndex,
  applyDiceRoll,
  applyTokenMove,
};
