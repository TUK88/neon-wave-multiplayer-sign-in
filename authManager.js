'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/var/data') ? '/var/data' : path.join(__dirname, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'accounts.json');

class AuthManager {
  constructor(filePath = DB_FILE) {
    this.filePath = filePath;
    this.db = this.load();
  }
  load() {
    try { return JSON.parse(fs.readFileSync(this.filePath, 'utf8')); }
    catch (_) { return { users: {}, sessions: {} }; }
  }
  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
  normalizeEmail(email) { return String(email || '').trim().toLowerCase().slice(0, 254); }
  findByEmail(email) {
    const normalized = this.normalizeEmail(email);
    return Object.values(this.db.users).find(u => u.email === normalized) || null;
  }
  publicUser(user) {
    if (!user) return null;
    return { id: user.id, email: user.email, name: user.name, provider: user.provider || 'email', bestTrialDistance: user.bestTrialDistance || 0, unlockedLevel: user.unlockedLevel || 1 };
  }
  async createEmailAccount({ email, name, password }) {
    const normalized = this.normalizeEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error('Enter a valid email address.');
    if (this.findByEmail(normalized)) throw new Error('An account with this email already exists. Sign in instead.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw new Error('Password must be 8–128 characters.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt, 64);
    const user = { id: crypto.randomUUID(), email: normalized, name: String(name || 'Pilot').trim().slice(0, 24) || 'Pilot', provider: 'email', passwordSalt: salt, passwordHash: hash.toString('hex'), createdAt: new Date().toISOString(), bestTrialDistance: 0, unlockedLevel: 1 };
    this.db.users[user.id] = user; this.save(); return user;
  }
  async verifyPassword(email, password) {
    const user = this.findByEmail(email);
    if (!user || !user.passwordHash || !user.passwordSalt) return null;
    const hash = await scrypt(String(password || ''), user.passwordSalt, 64);
    const a = Buffer.from(user.passwordHash, 'hex');
    if (a.length !== hash.length || !crypto.timingSafeEqual(a, hash)) return null;
    return user;
  }
  loginProvider({ provider, subject, email, name }) {
    const normalized = this.normalizeEmail(email);
    if (!normalized || !subject) throw new Error('The identity provider did not return a verified email.');
    let user = Object.values(this.db.users).find(u => u.provider === provider && u.providerSubject === subject);
    if (!user) {
      user = this.findByEmail(normalized);
      if (user && user.provider !== provider) throw new Error('This email already has another sign-in method. Use the original method.');
      if (!user) user = { id: crypto.randomUUID(), email: normalized, name: String(name || 'Pilot').slice(0, 24), provider, providerSubject: subject, createdAt: new Date().toISOString(), bestTrialDistance: 0, unlockedLevel: 1 };
      else { user.providerSubject = subject; user.provider = provider; }
      this.db.users[user.id] = user; this.save();
    }
    return user;
  }
  createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    this.db.sessions[tokenHash] = { userId, expiresAt: Date.now() + 30 * 86400000 };
    this.save(); return token;
  }
  getUserForSession(token) {
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const session = this.db.sessions[hash];
    if (!session) return null;
    if (session.expiresAt < Date.now()) { delete this.db.sessions[hash]; this.save(); return null; }
    return this.db.users[session.userId] || null;
  }
  deleteSession(token) {
    if (!token) return;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    delete this.db.sessions[hash]; this.save();
  }
  resetCampaign(userId) { const user=this.db.users[userId]; if(!user)return null; user.unlockedLevel=1; this.save(); return this.publicUser(user); }
  saveProgress(userId, { bestTrialDistance, unlockedLevel }) {
    const user = this.db.users[userId]; if (!user) return null;
    if (Number.isFinite(Number(bestTrialDistance))) user.bestTrialDistance = Math.max(user.bestTrialDistance || 0, Math.max(0, Math.floor(Number(bestTrialDistance))));
    if (Number.isFinite(Number(unlockedLevel))) user.unlockedLevel = Math.max(user.unlockedLevel || 1, Math.min(10000, Math.max(1, Math.floor(Number(unlockedLevel)))));
    this.save(); return this.publicUser(user);
  }
}
module.exports = { AuthManager, DATA_DIR };
