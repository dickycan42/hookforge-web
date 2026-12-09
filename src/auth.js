'use strict';
const crypto = require('crypto');
const db = require('./db');

const SESSION_DAYS = parseInt(process.env.HF_SESSION_DAYS || '30', 10);

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return 'scrypt:' + salt.toString('hex') + ':' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const [, saltHex, hashHex] = String(stored).split(':');
    const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
    return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
  } catch { return false; }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(16).toString('hex');
  const now = new Date();
  const exp = new Date(now.getTime() + SESSION_DAYS * 86400e3);
  await db.run('INSERT INTO sessions (token_hash, user_id, csrf, created_at, expires_at) VALUES (?,?,?,?,?)',
    [tokenHash(token), userId, csrf, now.toISOString(), exp.toISOString()]);
  return { token, csrf };
}

async function getSessionUser(req) {
  const token = req.cookies && req.cookies.hf_session;
  if (!token) return null;
  const s = await db.get('SELECT * FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
  if (!s || new Date(s.expires_at) < new Date()) return null;
  const user = await db.get('SELECT * FROM users WHERE id = ?', [s.user_id]);
  if (!user) return null;
  return { user, csrf: s.csrf };
}

async function destroySession(req) {
  const token = req.cookies && req.cookies.hf_session;
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
}

module.exports = { hashPassword, verifyPassword, createSession, getSessionUser, destroySession };
