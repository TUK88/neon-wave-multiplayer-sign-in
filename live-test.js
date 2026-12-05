'use strict';

// Local/live integration test for NEON WAVE. For email-code tests, run the
// server with AUTH_TEST_MODE=1 on localhost only. Never set this on Render.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GemsManager } = require('./gemsManager');

const BASE_URL = (process.env.SERVER_URL || 'http://127.0.0.1:10000').replace(/\/$/, '');
let cookie = '';

function assert(condition, label, details) {
  if (!condition) {
    console.error(`FAIL: ${label}`, details ?? '');
    process.exitCode = 1;
    throw new Error(`Test failed: ${label}`);
  }
  console.log(`PASS: ${label}`);
}

async function request(method, route, body) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${BASE_URL}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const setCookie = response.headers.get('set-cookie') || '';
  const match = setCookie.match(/neon_wave_session=([^;]+)/);
  if (match) cookie = `neon_wave_session=${match[1]}`;
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { raw }; }
  return { status: response.status, data };
}

function testStreakRules() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-wave-streak-'));
  try {
    const manager = new GemsManager(path.join(dir, 'player_coins.json'));
    const day1 = new Date('2026-01-01T12:00:00.000Z');
    const day2 = new Date('2026-01-02T12:00:00.000Z');
    const day5 = new Date('2026-01-05T12:00:00.000Z');
    manager.processDailyLogin('streak-check', 'StreakTester', day1);
    manager.processDailyLogin('streak-check', 'StreakTester', day2);
    const player = manager.getPlayer('streak-check');
    player.coins = 0;
    manager._save();
    const missed = manager.processDailyLogin('streak-check', 'StreakTester', day5);
    assert(missed.delta === -4 && missed.coins === -4, 'Absence penalty is 2 × 2 missed days and allows negative coins', missed);
    assert(missed.streak === 0 && missed.repairAvailable, 'Broken streak resets to zero and repair becomes available', missed);
    player.coins = 0; manager._save();
    const repaired = manager.repairStreak('streak-check', day5);
    assert(repaired.ok && repaired.player.coins === -10, 'Streak repair subtracts 10 from a zero balance and allows -10 coins', repaired);
    assert(repaired.player.streak === 3, 'Repair restores previous streak plus the return day', repaired.player);
    const lateRepair = manager.repairStreak('streak-check', new Date('2026-01-06T12:00:00.000Z'));
    assert(!lateRepair.ok, 'Streak repair cannot be used after the return day', lateRepair);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testWebSocket(roomCode, name, ticket) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE_URL);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = '/ws';
    u.search = new URLSearchParams({ room: roomCode, role: 'host', name, ticket }).toString();
    if (typeof WebSocket === 'undefined') return reject(new Error('This test requires Node.js 22+ with the built-in WebSocket client.'));
    const ws = new WebSocket(u.toString());
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WebSocket welcome timeout'));
    }, 5000);
    ws.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.type === 'welcome') {
        clearTimeout(timer);
        ws.close(1000, 'Test complete');
        resolve(message);
      } else if (message.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(message.message || message.code));
      }
    });
    ws.addEventListener('error', err => { clearTimeout(timer); reject(err); });
  });
}

(async () => {
  // Unit-level streak tests use the same GemsManager implementation as server.js.
  testStreakRules();
  if (process.argv.includes('--unit-only')) { console.log('ALL STREAK UNIT CHECKS PASSED.'); return; }

  const health = await request('GET', '/healthz');
  assert(health.status === 200 && health.data.ok === true, 'Server /healthz is alive', health.data);

  const config = await request('GET', '/api/auth/config');
  assert(config.status === 200, 'Auth configuration endpoint responds', config.data);

  const email = `pilot.${Date.now()}@example.com`;
  const password = 'WavePassword123';
  const pilotName = 'NeonTester';

  // The local test mode returns the OTP only on loopback. Production never returns it.
  const reqCode = await request('POST', '/api/auth/request-code', { provider: 'email', email });
  assert(reqCode.status === 200 && /^\d{8}$/.test(String(reqCode.data.code)) && reqCode.data.expiresInSeconds === 300,
    'Generated an 8-digit local test code with a 5-minute expiry', reqCode.data);

  const verified = await request('POST', '/api/auth/verify-code', { provider: 'email', email, code: reqCode.data.code });
  assert(verified.status === 200 && verified.data.ok === true && verified.data.verificationToken,
    'Verified the 8-digit email code', verified.data);

  const registered = await request('POST', '/api/auth/register', {
    provider: 'email', email, name: pilotName, password, verificationToken: verified.data.verificationToken,
  });
  assert(registered.status === 201 && registered.data.ok === true && registered.data.user?.id,
    'Created a new email account and session', registered.data);
  const accountId = registered.data.user.id;

  const login = await request('POST', '/api/auth/login', { email, password });
  assert(login.status === 200 && login.data.ok === true && login.data.user?.id === accountId,
    'Signed in with email and password', login.data);

  const save = await request('POST', '/api/player/save', {
    clientId: accountId, provider: 'email', email, name: pilotName,
    unlockedLevel: 12, bestTrialDistance: 2468, lives: 2,
  });
  assert(save.status === 200 && save.data.unlockedLevel === 12 && save.data.bestTrialDistance === 2468 && save.data.lives === 2,
    'Saved Level 12, Time Trial record and lives to the authenticated account', save.data);

  const logout = await request('POST', '/api/auth/logout', {});
  assert(logout.status === 200 && logout.data.ok === true, 'Signed out and cleared the session cookie', logout.data);
  cookie = '';
  const loginAgain = await request('POST', '/api/auth/login', { email, password });
  assert(loginAgain.status === 200 && loginAgain.data.unlockedLevel === 12 && loginAgain.data.bestTrialDistance === 2468 && loginAgain.data.lives === 2,
    'Progress survives signing out/in again', loginAgain.data);

  const trial = await request('POST', '/api/gems/settle', {
    clientId: accountId, email, provider: 'email', name: pilotName,
    mode: 'trial', won: true, distance: 569, matchId: `trial_${Date.now()}`,
  });
  const trialResult = trial.data.results?.[accountId];
  assert(trial.status === 200 && trialResult && trialResult.delta === 2 && trialResult.coins === 2,
    'Time Trial 569 ÷ 190 awards exactly 2 integer coins', trial.data);

  const profile = await request('GET', '/api/auth/me');
  assert(profile.status === 200 && profile.data.coins === 3 && profile.data.user?.id === accountId,
    'Signed-in profile reloads the saved coin balance', profile.data);

  const ticketResponse = await request('POST', '/api/auth/ws-ticket', {});
  assert(ticketResponse.status === 200 && ticketResponse.data.ticket && ticketResponse.data.expiresInSeconds === 60,
    'Issued a short-lived one-time authenticated WebSocket ticket', ticketResponse.data);
  if (process.env.SKIP_WS_TEST === '1') {
    console.log('SKIP: WebSocket handshake (SKIP_WS_TEST=1; ws transport not exercised in this environment).');
  } else {
    const welcome = await testWebSocket(`TEST-${Date.now().toString().slice(-6)}`, pilotName, ticketResponse.data.ticket);
    assert(welcome.type === 'welcome' && welcome.clientId === accountId,
      'Authenticated multiplayer WebSocket room sends welcome packet', welcome);
  }

  console.log(process.env.SKIP_WS_TEST === '1' ? '\nALL RUNNABLE CHECKS PASSED (WebSocket handshake skipped).' : '\nALL AUTOMATED CHECKS PASSED.');
  console.log('OAuth provider handshakes and real SMTP delivery require configured Google/Microsoft/SMTP credentials and are not simulated by this local test.');
})().catch(err => {
  console.error('LIVE TEST ERROR:', err.message || err);
  process.exitCode = 1;
});
