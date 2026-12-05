'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { GemsManager } = require('./gemsManager');
const { AuthManager } = require('./authManager');

const PORT = Number(process.env.PORT) || 10000;
const MAX_MESSAGE_BYTES = 16 * 1024;
const ROOT = __dirname;
const rooms = new Map();
const gemsManager = new GemsManager();
const authManager = new AuthManager();
const otpChallenges = new Map();
const verifiedEmailTokens = new Map();
const oauthStates = new Map();
const wsTickets = new Map();
const otpRateLimits = new Map();
const SESSION_COOKIE = 'neon_wave_session';

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function safeText(value, max = 16) {
  return String(value ?? '').replace(/[<>\u0000-\u001F]/g, '').trim().slice(0, max) || 'Pilot';
}

function safeRoom(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
}

function safeClientId(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || crypto.randomUUID();
}

function playerSummary(player) {
  return { id: player.id, clientId: player.clientId, name: player.name };
}

function broadcast(room, payload, except = null) {
  for (const player of room.players.values()) {
    if (player.ws !== except) send(player.ws, payload);
  }
}

function fail(ws, code, message) {
  send(ws, { type: 'error', code, message });
  setTimeout(() => {
    try { ws.close(4000, code.slice(0, 120)); } catch (_) {}
  }, 80);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_MESSAGE_BYTES) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function authUser(req) { return authManager.getUserForSession(parseCookies(req)[SESSION_COOKIE]); }
function setSession(res, token, req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.socket.encrypted;
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30*86400}${secure ? '; Secure' : ''}`);
}
function clearSession(res, req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.socket.encrypted;
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
}
function json(res, status, body, extra = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}
function requireAuth(req, res) {
  const user = authUser(req);
  if (!user) { json(res, 401, { error: 'Please sign in first.' }); return null; }
  return user;
}
function accountProfile(user) {
  const player = gemsManager.getPlayer(user.id, user.name);
  return { user: authManager.publicUser(user), coins: Math.trunc(Number(player.coins) || 0), lives: Math.max(0, Math.floor(Number(player.lives) || 0)), streak: player.streak, repairAvailable: player.repairAvailable, bestTrialDistance: Math.max(player.bestTrialDistance || 0, user.bestTrialDistance || 0), unlockedLevel: Math.max(player.unlockedLevel || 1, user.unlockedLevel || 1) };
}
function localAuthTestMode(req) {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const remote = String(req.socket.remoteAddress || '').toLowerCase();
  const loopback = ['localhost','127.0.0.1','::1'].includes(host) && (remote === '::1' || remote === '127.0.0.1' || remote === '::ffff:127.0.0.1');
  return process.env.AUTH_TEST_MODE === '1' && process.env.NODE_ENV !== 'production' && loopback;
}
function redirectToHome(res, query) { res.writeHead(302, { Location: `/${query || ''}`, 'cache-control': 'no-store' }); res.end(); }
function oauthSettings(provider, req) {
  const base = process.env.APP_BASE_URL || `${String(req.headers['x-forwarded-proto'] || 'https').split(',')[0]}://${req.headers.host}`;
  if (provider === 'google') return {
    clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    userinfo: 'https://openidconnect.googleapis.com/v1/userinfo', scope: 'openid email profile', redirect: `${base}/api/auth/google/callback`
  };
  const tenant = process.env.MICROSOFT_TENANT_ID || 'common';
  return {
    clientId: process.env.MICROSOFT_CLIENT_ID, clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
    authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    userinfo: 'https://graph.microsoft.com/oidc/userinfo', scope: 'openid profile email User.Read', redirect: `${base}/api/auth/microsoft/callback`
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    res.end();
    return;
  }

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, service: 'neon-wave-multiplayer', rooms: rooms.size }));
    return;
  }

  if (url.pathname === '/api/auth/config' && req.method === 'GET') {
    json(res, 200, { emailEnabled: !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS), googleEnabled: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET), microsoftEnabled: !!(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET) }); return;
  }

  if (['/api/auth/email/request-code','/api/auth/request-code'].includes(url.pathname) && req.method === 'POST') {
    try {
      const body = await readJsonBody(req), email = authManager.normalizeEmail(body.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });
      if (authManager.findByEmail(email)) return json(res, 409, { error: 'An account already exists. Sign in with your password instead.' });
      const testMode = localAuthTestMode(req);
      if (!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) && !testMode) return json(res, 503, { error: 'Email verification is not configured on this server yet.' });
      const last = otpRateLimits.get(email) || 0; if (Date.now() - last < 60_000) return json(res, 429, { error: 'Please wait one minute before requesting another code.' });
      const code = String(crypto.randomInt(10000000, 100000000));
      otpChallenges.set(email, { hash: crypto.createHash('sha256').update(code).digest('hex'), expiresAt: Date.now() + 5*60_000, attempts: 0 });
      otpRateLimits.set(email, Date.now());
      if (!testMode) {
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: String(process.env.SMTP_SECURE || 'false') === 'true', auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
        await transporter.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: email, subject: 'Your NEON WAVE verification code', text: `Your NEON WAVE verification code is ${code}. It expires in 5 minutes. If you did not request it, ignore this email.`, html: `<p>Your NEON WAVE verification code is:</p><h1 style="letter-spacing:5px">${code}</h1><p>This code expires in 5 minutes. If you did not request it, ignore this email.</p>` });
      }
      const response = { ok: true, message: 'An 8-digit code has been sent. It expires in 5 minutes.', expiresInSeconds: 300 };
      // A test code is returned only to a loopback request in explicit local test mode. Never enable AUTH_TEST_MODE on Render.
      if (testMode) response.code = code;
      return json(res, 200, response);
    } catch (err) { console.error('[Auth] OTP send failed:', err.message); return json(res, 500, { error: 'Could not send the verification email. Check the server email settings.' }); }
  }

  if (['/api/auth/email/verify-code','/api/auth/verify-code'].includes(url.pathname) && req.method === 'POST') {
    const body = await readJsonBody(req), email = authManager.normalizeEmail(body.email), code = String(body.code || '').trim(), challenge = otpChallenges.get(email);
    if (!challenge || challenge.expiresAt < Date.now()) { otpChallenges.delete(email); return json(res, 400, { error: 'Code expired. Request a new one.' }); }
    challenge.attempts++;
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    if (!/^\d{8}$/.test(code) || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(challenge.hash))) {
      if (challenge.attempts >= 5) otpChallenges.delete(email);
      return json(res, 400, { error: challenge.attempts >= 5 ? 'Too many attempts. Request a new code.' : 'That code is incorrect.' });
    }
    otpChallenges.delete(email);
    const verificationToken = crypto.randomBytes(32).toString('base64url');
    verifiedEmailTokens.set(verificationToken, { email, expiresAt: Date.now() + 10*60_000 });
    return json(res, 200, { ok: true, verificationToken, message: 'Email verified. Create your account password.' });
  }

  if (url.pathname === '/api/auth/register' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req), record = verifiedEmailTokens.get(String(body.verificationToken || ''));
      if (!record || record.expiresAt < Date.now() || record.email !== authManager.normalizeEmail(body.email)) return json(res, 400, { error: 'Email verification expired. Verify your email again.' });
      verifiedEmailTokens.delete(String(body.verificationToken));
      const user = await authManager.createEmailAccount({ email: record.email, name: body.name, password: body.password });
      const token = authManager.createSession(user.id); setSession(res, token, req);
      return json(res, 201, { ok: true, ...accountProfile(user) });
    } catch (err) { return json(res, 400, { error: err.message || 'Could not create account.' }); }
  }

  if (url.pathname === '/api/auth/login' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req), user = await authManager.verifyPassword(body.email, body.password);
      if (!user) return json(res, 401, { error: 'Email or password is incorrect.' });
      const token = authManager.createSession(user.id); setSession(res, token, req);
      return json(res, 200, { ok: true, ...accountProfile(user) });
    } catch (_) { return json(res, 400, { error: 'Could not sign in.' }); }
  }

  if (url.pathname === '/api/auth/me' && req.method === 'GET') {
    const user = authUser(req); if (!user) return json(res, 401, { error: 'Not signed in.' });
    const daily = gemsManager.processDailyLogin(user.id, user.name);
    return json(res, 200, { ok: true, ...accountProfile(user), daily });
  }

  if (url.pathname === '/api/auth/ws-ticket' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const ticket = crypto.randomBytes(24).toString('base64url');
    wsTickets.set(ticket, { userId: user.id, expiresAt: Date.now() + 60_000 });
    return json(res, 200, { ok: true, ticket, expiresInSeconds: 60 });
  }

  if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
    const token = parseCookies(req)[SESSION_COOKIE]; authManager.deleteSession(token); clearSession(res, req); return json(res, 200, { ok: true });
  }

  if (['/api/auth/profile','/api/player/save'].includes(url.pathname) && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const body = await readJsonBody(req);
    const player = gemsManager.setProgress(user.id, body);
    const saved = authManager.saveProgress(user.id, body);
    return json(res, 200, { ok: true, bestTrialDistance: player.bestTrialDistance, unlockedLevel: player.unlockedLevel, lives: player.lives || 0, coins: player.coins, streak: player.streak, user: saved });
  }

  if (url.pathname === '/api/auth/buy-lives' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const body = await readJsonBody(req), pack = Number(body.pack);
    const cost = pack === 3 ? 50 : pack === 5 ? 80 : 0;
    if (!cost) return json(res, 400, { error: 'Choose a valid life pack.' });
    const result = gemsManager.spendCoins(user.id, cost);
    if (!result.ok) return json(res, 400, { error: `Not enough coins. You need ${cost} coins.`, coins: result.player.coins });
    const updated = gemsManager.addLives(user.id, pack);
    return json(res, 200, { ok: true, coins: result.player.coins, lives: pack, totalLives: updated.lives });
  }



  if (url.pathname === '/api/gems/level-complete' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const clientId = safeClientId(body.clientId);
      const level = Math.max(1, Math.min(10000, Math.floor(Number(body.level) || 1)));
      const result = gemsManager.completeLevel(clientId, level);
      return json(res, 200, result);
    } catch (_) { return json(res, 400, { error: 'Invalid level completion.' }); }
  }

  if (url.pathname === '/api/auth/claim-guest' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const body = await readJsonBody(req);
    const guestId = String(body.guestClientId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (!guestId || guestId === user.id) return json(res, 400, { error: 'Guest profile could not be transferred.' });
    const result = gemsManager.claimGuestProgress(guestId, user.id);
    return json(res, 200, result);
  }

  if (url.pathname === '/api/auth/reset-campaign' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const player = gemsManager.resetCampaign(user.id);
    authManager.resetCampaign(user.id);
    return json(res, 200, { ok: true, lives: player.lives, unlockedLevel: 1 });
  }

  if (['/api/auth/repair-streak','/api/streak/repair'].includes(url.pathname) && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const result = gemsManager.repairStreak(user.id);
    return json(res, result.ok ? 200 : 400, { ok: result.ok, coins: result.player.coins, streak: result.player.streak, repairAvailable: result.player.repairAvailable, message: result.message });
  }

  const oauthStart = url.pathname.match(/^\/api\/auth\/(google|microsoft)\/start$/);
  if (oauthStart && req.method === 'GET') {
    const provider = oauthStart[1], cfg = oauthSettings(provider, req);
    if (!cfg.clientId || !cfg.clientSecret) return redirectToHome(res, `?authError=${encodeURIComponent(provider + ' sign-in is not configured on this server yet.')}`);
    const state = crypto.randomBytes(24).toString('base64url'), verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    oauthStates.set(state, { provider, verifier, expiresAt: Date.now() + 10*60_000 });
    res.setHeader('Set-Cookie', `nw_oauth_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`);
    const target = new URL(cfg.authorize); target.search = new URLSearchParams({ client_id: cfg.clientId, response_type: 'code', redirect_uri: cfg.redirect, response_mode: 'query', scope: cfg.scope, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    res.writeHead(302, { Location: target.toString(), 'cache-control': 'no-store' }); res.end(); return;
  }

  const oauthCallback = url.pathname.match(/^\/api\/auth\/(google|microsoft)\/callback$/);
  if (oauthCallback && req.method === 'GET') {
    try {
      const provider = oauthCallback[1], state = url.searchParams.get('state') || '', cookieState = parseCookies(req).nw_oauth_state, pending = oauthStates.get(state);
      if (!pending || pending.provider !== provider || pending.expiresAt < Date.now() || !cookieState || cookieState !== state) throw new Error('Sign-in request expired. Try again.');
      oauthStates.delete(state);
      const cfg = oauthSettings(provider, req);
      const tokenResponse = await fetch(cfg.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: cfg.redirect, code_verifier: pending.verifier }) });
      const tokenData = await tokenResponse.json(); if (!tokenResponse.ok || !tokenData.access_token) throw new Error('Identity provider token exchange failed.');
      const profileResponse = await fetch(cfg.userinfo, { headers: { authorization: `Bearer ${tokenData.access_token}` } });
      const identity = await profileResponse.json(); if (!profileResponse.ok) throw new Error('Could not verify your provider account.');
      const email = identity.email || identity.preferred_username || identity.userPrincipalName;
      if (identity.email_verified === false) throw new Error('Your provider email is not verified.');
      const user = authManager.loginProvider({ provider, subject: identity.sub || identity.id, email, name: identity.name || identity.given_name || 'Pilot' });
      const sessionToken = authManager.createSession(user.id);
      res.setHeader('Set-Cookie', [`${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30*86400}; Secure`, 'nw_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure']);
      redirectToHome(res, '?auth=success');
    } catch (err) { console.error('[Auth] OAuth callback:', err.message); redirectToHome(res, `?authError=${encodeURIComponent(err.message).slice(0,180)}`); }
    return;
  }

  if (url.pathname === '/api/rooms' || url.pathname === '/api/online') {
    const publicRooms = Array.from(rooms.values())
      .filter((r) => r.visibility === 'public')
      .map((r) => ({ code: r.code, count: r.players.size, mode: r.mode }));
    const online = Array.from(rooms.values()).flatMap((r) =>
      Array.from(r.players.values()).map((p) => ({ id: p.id, name: p.name }))
    );
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(url.pathname === '/api/rooms' ? publicRooms : online));
    return;
  }

  // Authenticated coin balance and streak profile.
  if (url.pathname === '/api/gems/login' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    const data = gemsManager.processDailyLogin(user.id, user.name);
    return json(res, 200, data);
  }
  if (url.pathname === '/api/gems/settle' && req.method === 'POST') {
    const user = requireAuth(req, res); if (!user) return;
    try {
      const body = await readJsonBody(req), mode = String(body.mode || 'race').toLowerCase();
      const distance = Math.max(0, Number(body.distance) || 0), won = Boolean(body.won);
      const matchId = String(body.matchId || crypto.randomUUID()).slice(0, 64);
      const settlement = gemsManager.settleMatch({ matchId, mode, winnerClientId: won ? user.id : null, participants: [{ clientId: user.id, name: user.name, distance }] });
      const result = settlement.results?.[user.id];
      return json(res, 200, { ...settlement, coins: result?.coins ?? gemsManager.getPlayer(user.id).coins });
    } catch (_) { return json(res, 400, { error: 'Invalid request' }); }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    fs.readFile(path.join(ROOT, 'index.html'), (err, contents) => {
      if (err) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Game page is missing. Make sure index.html is included in the deployment.');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(contents);
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found. Try / or /healthz.');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const roomCode = safeRoom(url.searchParams.get('room'));
  const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
  let signedInUser = authUser(req);
  if (!signedInUser) {
    const ticket = String(url.searchParams.get('ticket') || '');
    const record = wsTickets.get(ticket);
    if (record) { wsTickets.delete(ticket); if (record.expiresAt >= Date.now()) signedInUser = authManager.db.users[record.userId] || null; }
  }
  if (!signedInUser) return fail(ws, 'AUTH_REQUIRED', 'Please sign in before joining multiplayer.');
  const name = safeText(signedInUser.name || url.searchParams.get('name'));
  // The authenticated account ID is the permanent multiplayer player ID.
  const clientId = signedInUser.id;

  if (!roomCode) return fail(ws, 'BAD_ROOM_CODE', 'Enter a valid room code.');

  let room = rooms.get(roomCode);
  if (!room && role !== 'host') return fail(ws, 'ROOM_NOT_FOUND', `Room ${roomCode} was not found. Ask the host to create it first.`);
  if (!room) {
    room = {
      code: roomCode,
      hostId: null,
      players: new Map(),
      createdAt: Date.now(),
      round: 1,
      settled: false,
      visibility: url.searchParams.get('visibility') === 'private' ? 'private' : 'public',
      mode: url.searchParams.get('mode') === '1v1' ? '1v1' : 'race',
    };
    rooms.set(roomCode, room);
  }
  if (room.mode === '1v1' && room.players.size >= 2) return fail(ws, 'ROOM_FULL', 'This 1v1 room already has two players.');
  if (role === 'host' && room.players.size > 0) return fail(ws, 'ROOM_EXISTS', 'That room code is already in use. Create a new room instead.');

  const player = {
    id: crypto.randomUUID(),
    clientId,
    name,
    ws,
    lastStateAt: 0,
    joinedAt: Date.now(),
    distance: 0,
    finishedAt: null,
  };
  if (!room.hostId) room.hostId = player.id;
  player.role = player.id === room.hostId ? 'host' : 'guest';
  ws.playerId = player.id;
  ws.roomCode = roomCode;
  room.players.set(player.id, player);

  const streakUpdate = gemsManager.processDailyLogin(clientId, name);

  send(ws, {
    type: 'welcome',
    id: player.id,
    clientId: player.clientId,
    room: roomCode,
    hostId: room.hostId,
    players: Array.from(room.players.values(), playerSummary),
    maxPlayers: room.mode === '1v1' ? 2 : null,
    visibility: room.visibility,
    mode: room.mode,
    gems: streakUpdate,
  });

  broadcast(room, { type: 'player-joined', player: playerSummary(player) }, ws);
  if (room.players.size === 10) {
    broadcast(room, { type: 'event', id: room.hostId, data: { type: 'start', mode: room.mode, automatic: true } });
  }

  ws.on('message', (buffer) => {
    const currentRoom = rooms.get(ws.roomCode);
    const currentPlayer = currentRoom?.players.get(ws.playerId);
    if (!currentRoom || !currentPlayer) return;

    let message;
    try { message = JSON.parse(buffer.toString()); } catch (_) { return; }
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'heartbeat') {
      send(ws, { type: 'heartbeat', at: Date.now() });
      return;
    }

    if (message.type === 'presence') {
      currentPlayer.name = safeText(message.data?.name || currentPlayer.name);
      broadcast(currentRoom, { type: 'presence', id: currentPlayer.id, name: currentPlayer.name }, ws);
      return;
    }

    if (message.type === 'event') {
      const data = message.data;
      if (!data || typeof data.type !== 'string') return;
      if (!['ready', 'start-request', 'start'].includes(data.type)) return;

      if (data.type === 'start') {
        currentRoom.round += 1;
        currentRoom.settled = false;
        for (const p of currentRoom.players.values()) {
          p.distance = 0;
          p.finishedAt = null;
        }
      }

      const clean = { type: data.type };
      if (data.name != null) clean.name = safeText(data.name);
      if (data.mode != null) clean.mode = data.mode === '1v1' ? '1v1' : 'race';
      if (data.visibility != null) clean.visibility = data.visibility === 'private' ? 'private' : 'public';
      if (data.deadline != null) {
        clean.deadline = Math.max(Date.now(), Math.min(Date.now() + 20000, Number(data.deadline) || Date.now() + 15000));
      }
      broadcast(currentRoom, { type: 'event', id: currentPlayer.id, data: clean }, ws);
      return;
    }

    if (message.type === 'state') {
      const now = Date.now();
      if (now - currentPlayer.lastStateAt < 65) return;
      currentPlayer.lastStateAt = now;
      const state = message.state || {};
      const safeDistance = Math.max(0, Math.min(10000000, Math.floor(Number(state.distance) || 0)));
      const normalizedGameState = state.mode === 'trial' ? 'running' : state.gameState;
      const safeGameState = ['ready', 'running', 'respawning', 'crashed', 'out-of-lives', 'finished'].includes(normalizedGameState)
        ? normalizedGameState
        : 'ready';

      currentPlayer.distance = safeDistance;

      const safeState = {
        name: currentPlayer.name,
        y: Math.max(0.04, Math.min(0.96, Number(state.y) || 0.5)),
        distance: safeDistance,
        mode: ['levels', 'race', 'trial'].includes(state.mode) ? state.mode : 'race',
        gameState: safeGameState,
        alive: Boolean(state.alive),
      };

      broadcast(currentRoom, { type: 'state', id: currentPlayer.id, state: safeState }, ws);

      // Settle multiplayer room gems the first moment a player finishes (or everyone crashes out)
      if (!currentRoom.settled && safeGameState === 'finished') {
        currentRoom.settled = true;
        const participants = Array.from(currentRoom.players.values()).map((p, idx) => ({
          clientId: p.clientId,
          name: p.name,
          playerNo: idx + 1,
          distance: p.distance,
        }));

        const effectiveMode = currentRoom.mode === '1v1'
          ? '1v1'
          : currentRoom.visibility === 'public'
            ? 'public'
            : 'race';

        const settlement = gemsManager.settleMatch({
          matchId: `${currentRoom.code}_r${currentRoom.round}`,
          mode: effectiveMode,
          winnerClientId: currentPlayer.clientId,
          participants,
        });

        broadcast(currentRoom, {
          type: 'gems-settled',
          winnerId: currentPlayer.id,
          winnerClientId: currentPlayer.clientId,
          settlement,
        });
      }
    }
  });

  ws.on('close', () => {
    const currentRoom = rooms.get(ws.roomCode);
    if (!currentRoom) return;
    currentRoom.players.delete(ws.playerId);
    if (ws.playerId === currentRoom.hostId) {
      broadcast(currentRoom, { type: 'host-left', message: 'The room host disconnected. Return to the menu and create or join a new room.' });
      for (const p of currentRoom.players.values()) {
        try { p.ws.close(4001, 'Host left the room'); } catch (_) {}
      }
      rooms.delete(currentRoom.code);
      return;
    }
    broadcast(currentRoom, { type: 'player-left', id: ws.playerId });
    if (currentRoom.players.size === 0) rooms.delete(currentRoom.code);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NEON WAVE multiplayer server listening on ${PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) { try { ws.close(1001, 'Server shutting down'); } catch (_) {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);