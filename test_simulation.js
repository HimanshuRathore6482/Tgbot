'use strict';

const assert = require('assert');
const { io } = require('socket.io-client');

const SERVER_URL = process.env.TEST_SERVER_URL || 'http://127.0.0.1:3000';
const ADMIN_SECRET = process.env.ADMIN_SECRET_KEY || 'srking_admin_2026';

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ack on ${event}`)), 5000);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timeout waiting for event "${event}"`));
    }, timeoutMs);

    function handler(data) {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    }
    socket.on(event, handler);
  });
}

function connectClient() {
  return new Promise((resolve, reject) => {
    const client = io(SERVER_URL, { transports: ['websocket'], reconnection: false });
    const timer = setTimeout(() => reject(new Error('Client connection timeout')), 5000);
    client.on('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runSimulation() {
  console.log(`\n=== Starting Ludo Multiplayer Backend Integration Tests (${SERVER_URL}) ===\n`);

  // 1. Test HTTP Health Check endpoints
  const healthRes = await fetch(`${SERVER_URL}/health`);
  assert.strictEqual(healthRes.status, 200, '/health should return 200');
  const healthJson = await healthRes.json();
  assert.strictEqual(healthJson.status, 'ok');
  assert.strictEqual(typeof healthJson.activeRooms, 'number');
  assert.strictEqual(typeof healthJson.uptimeSeconds, 'number');
  console.log('[PASS] 1. GET /health returned 200 OK:', JSON.stringify(healthJson));

  const rootRes = await fetch(`${SERVER_URL}/`);
  assert.strictEqual(rootRes.status, 200, '/ should return 200');
  console.log('[PASS] 2. GET / returned 200 OK');

  // 2. Connect 2 players + 1 admin
  const p1 = await connectClient();
  const p2 = await connectClient();
  const admin = await connectClient();
  const rogue = await connectClient();

  try {
    // 3. Verify invalid admin key is rejected
    const badAdmin = await emitAck(rogue, 'admin_join', { secretKey: 'wrong_key' });
    assert.strictEqual(badAdmin.ok, false, 'Invalid admin secret should be rejected');
    console.log('[PASS] 3. Invalid ADMIN_SECRET_KEY properly rejected');

    // 4. Authenticate real Admin
    const adminAuth = await emitAck(admin, 'admin_join', { secretKey: ADMIN_SECRET });
    assert.strictEqual(adminAuth.ok, true, 'Admin authentication should succeed');
    assert.ok(Array.isArray(adminAuth.rooms), 'Admin receives active rooms array');
    console.log('[PASS] 4. Admin authenticated and received live room list');

    // 5. Player 1 creates room; verify Admin receives real-time mirror update
    const adminCreatePromise = waitForEvent(admin, 'admin_room_update', (r) => r.players.length === 1);
    const createRes = await emitAck(p1, 'create_room', { playerName: 'Alice', maxPlayers: 2 });
    assert.strictEqual(createRes.ok, true);
    const roomId = createRes.roomId;
    const p1Id = createRes.playerId;
    assert.strictEqual(createRes.color, 'RED');
    const adminSnap1 = await adminCreatePromise;
    assert.strictEqual(adminSnap1.roomId, roomId);
    console.log(`[PASS] 5. Player 1 (Alice/RED) created room ${roomId}; Admin mirrored live`);

    // 6. Player 2 joins room; game auto-starts
    const p1StatePromise = waitForEvent(p1, 'game_state_update', (s) => s.status === 'PLAYING');
    const adminStartPromise = waitForEvent(admin, 'admin_room_update', (s) => s.status === 'PLAYING');
    const joinRes = await emitAck(p2, 'join_room', { roomId, playerName: 'Bob' });
    assert.strictEqual(joinRes.ok, true);
    const p2Id = joinRes.playerId;
    assert.strictEqual(joinRes.color, 'YELLOW');
    const startState = await p1StatePromise;
    const adminStartSnap = await adminStartPromise;
    assert.strictEqual(startState.currentTurnPlayerId, p1Id);
    assert.strictEqual(adminStartSnap.players.length, 2);
    assert.strictEqual(startState.pendingOverrides, undefined, 'Player payload must NEVER expose overrides');
    console.log('[PASS] 6. Player 2 (Bob/YELLOW) joined; match started & synced to Players + Admin');

    // 7. Admin queues dice overrides: first 6 (to open token 0), then 4 (to advance to step 4)
    const ov1 = await emitAck(admin, 'admin_override_dice', { roomId, playerId: p1Id, diceValue: 6 });
    assert.strictEqual(ov1.ok, true);
    const ov2 = await emitAck(admin, 'admin_override_dice', { roomId, playerId: p1Id, diceValue: 4 });
    assert.strictEqual(ov2.ok, true);
    console.log('[PASS] 7. Admin queued dice overrides [6, 4] for Player 1');

    // 8. Player 1 rolls -> must receive exact 6 (with identical payload structure, zero leak)
    const p2RollEvent = waitForEvent(p2, 'dice_rolled', (e) => e.playerId === p1Id);
    const roll1 = await emitAck(p1, 'roll_dice');
    assert.strictEqual(roll1.ok, true);
    assert.strictEqual(roll1.diceValue, 6, 'Expected admin-overridden 6');
    assert.deepStrictEqual(roll1.validMoves, [0, 1, 2, 3]);
    assert.strictEqual('isOverridden' in roll1, false, 'Must not leak override flag');
    const seenByP2 = await p2RollEvent;
    assert.strictEqual(seenByP2.diceValue, 6);
    console.log('[PASS] 8. Player 1 rolled exact overridden 6 (zero override metadata leaked)');

    // 9. Player 1 opens token 0 -> moves from -1 (BASE) to 0 (TRACK start), gets extra turn!
    const stateAfterOpenPromise = waitForEvent(
      p1,
      'game_state_update',
      (s) => s.players[0].tokens[0].steps === 0
    );
    const move1 = await emitAck(p1, 'move_token', { tokenIndex: 0 });
    assert.strictEqual(move1.ok, true);
    assert.strictEqual(move1.fromSteps, -1);
    assert.strictEqual(move1.toSteps, 0);
    assert.strictEqual(move1.extraTurn, true, 'Rolling 6 grants extra turn');
    const stateAfterOpen = await stateAfterOpenPromise;
    assert.strictEqual(stateAfterOpen.currentTurnPlayerId, p1Id);
    assert.strictEqual(stateAfterOpen.players[0].tokens[0].zone, 'TRACK');
    assert.strictEqual(stateAfterOpen.players[0].tokens[0].globalPos, 0);
    assert.strictEqual(stateAfterOpen.players[0].tokens[0].isSafe, true);
    console.log('[PASS] 9. Player 1 opened token 0 to globalPos 0 (SAFE) and received extra turn');

    // 10. Player 1 rolls again -> must receive exact overridden 4
    const roll2 = await emitAck(p1, 'roll_dice');
    assert.strictEqual(roll2.ok, true);
    assert.strictEqual(roll2.diceValue, 4, 'Expected admin-overridden 4');
    assert.deepStrictEqual(roll2.validMoves, [0]);
    const move2 = await emitAck(p1, 'move_token', { tokenIndex: 0 });
    assert.strictEqual(move2.ok, true);
    assert.strictEqual(move2.toSteps, 4);
    assert.strictEqual(move2.extraTurn, false, 'Turn should pass to Player 2 after rolling 4');
    console.log('[PASS] 10. Player 1 rolled exact overridden 4, moved token 0 -> step 4, turn passed to Bob');

    // 11. Test Three Consecutive 6s Turn-Forfeit Rule on Player 2
    await emitAck(admin, 'admin_override_dice', { roomId, playerId: p2Id, diceValue: 6 });
    await emitAck(admin, 'admin_override_dice', { roomId, playerId: p2Id, diceValue: 6 });
    await emitAck(admin, 'admin_override_dice', { roomId, playerId: p2Id, diceValue: 6 });

    const r2a = await emitAck(p2, 'roll_dice');
    assert.strictEqual(r2a.diceValue, 6);
    await emitAck(p2, 'move_token', { tokenIndex: 0 }); // opens token 0

    const r2b = await emitAck(p2, 'roll_dice');
    assert.strictEqual(r2b.diceValue, 6);
    await emitAck(p2, 'move_token', { tokenIndex: 0 }); // moves to step 6

    const forfeitStatePromise = waitForEvent(
      p1,
      'game_state_update',
      (s) => s.lastEvent && s.lastEvent.type === 'THREE_SIXES_FORFEIT'
    );
    const r2c = await emitAck(p2, 'roll_dice');
    assert.strictEqual(r2c.diceValue, 6);
    assert.deepStrictEqual(r2c.validMoves, []);
    const forfeitState = await forfeitStatePromise;
    assert.strictEqual(forfeitState.currentTurnPlayerId, p1Id, 'Turn must forfeit back to Player 1');
    console.log('[PASS] 11. Three consecutive 6s rule verified: Bob forfeited turn back to Alice');

    // 12. Test Seamless Fallback to Cryptographically Fair Random Roll (no overrides queued)
    const randRoll = await emitAck(p1, 'roll_dice');
    assert.strictEqual(randRoll.ok, true);
    assert.ok(randRoll.diceValue >= 1 && randRoll.diceValue <= 6, 'Random dice must be 1..6');
    console.log(`[PASS] 12. Normal random dice roll fallback verified (rolled ${randRoll.diceValue})`);

    // 13. Test Auto-Matchmaking creates & pairs a second concurrent room
    const m1 = await connectClient();
    const m2 = await connectClient();
    const mm1 = await emitAck(m1, 'auto_matchmaking', { playerName: 'Charlie', maxPlayers: 2 });
    const mm2 = await emitAck(m2, 'auto_matchmaking', { playerName: 'Dana', maxPlayers: 2 });
    assert.strictEqual(mm1.ok, true);
    assert.strictEqual(mm2.ok, true);
    assert.strictEqual(mm1.roomId, mm2.roomId, 'Auto-matchmaking should pair both into same room');
    assert.strictEqual(mm2.state.status, 'PLAYING');
    m1.disconnect();
    m2.disconnect();
    console.log(`[PASS] 13. Auto-matchmaking paired 2 players into concurrent room ${mm1.roomId}`);

    console.log('\n=== ALL 13 INTEGRATION TESTS PASSED (100% PASS RATE) ===\n');
  } finally {
    p1.disconnect();
    p2.disconnect();
    admin.disconnect();
    rogue.disconnect();
  }
}

runSimulation().catch((err) => {
  console.error('\n[FAIL] Integration test failed:', err);
  process.exit(1);
});
