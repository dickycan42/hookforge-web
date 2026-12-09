'use strict';
/*
 * Quota ledger — append-only. Rules (blueprint §10/§12.6):
 * - Free-phase allowance: FREE_MINUTES per account per month period.
 * - The period key is YYYY-MM in Asia/Jakarta time.
 * - A period's balance is the SUM of its ledger rows. Nothing is ever
 *   updated or deleted, so a new month can never silently erase or
 *   double-grant history: the first touch of a new period appends one
 *   'allowance' row for that period only.
 * - Charges happen when a job starts; failures refund in full.
 */
const crypto = require('crypto');
const db = require('./db');

const FREE_MINUTES = parseInt(process.env.HF_FREE_MINUTES || '120', 10);

function periodKey(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
  }).formatToParts(d);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  return y + '-' + m;
}

async function ensureAllowance(userId) {
  const period = periodKey();
  const row = await db.get(
    "SELECT id FROM quota_ledger WHERE user_id = ? AND period = ? AND kind = 'allowance'",
    [userId, period]);
  if (!row) {
    await db.run(
      'INSERT INTO quota_ledger (id, user_id, period, kind, minutes, job_id, note, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [crypto.randomUUID(), userId, period, 'allowance', FREE_MINUTES, null, '', new Date().toISOString()]);
  }
  return period;
}

async function balance(userId, period = periodKey()) {
  const row = await db.get(
    'SELECT COALESCE(SUM(minutes),0) AS bal FROM quota_ledger WHERE user_id = ? AND period = ?',
    [userId, period]);
  return Number(row.bal) || 0;
}

async function usedThisPeriod(userId, period = periodKey()) {
  const row = await db.get(
    "SELECT COALESCE(SUM(-minutes),0) AS used FROM quota_ledger WHERE user_id = ? AND period = ? AND kind = 'charge'",
    [userId, period]);
  const refunds = await db.get(
    "SELECT COALESCE(SUM(minutes),0) AS ref FROM quota_ledger WHERE user_id = ? AND period = ? AND kind = 'refund'",
    [userId, period]);
  return Math.max(0, (Number(row.used) || 0) - (Number(refunds.ref) || 0));
}

async function charge(userId, jobId, minutes) {
  const period = await ensureAllowance(userId);
  const bal = await balance(userId, period);
  if (bal < minutes) return false;
  await db.run(
    'INSERT INTO quota_ledger (id, user_id, period, kind, minutes, job_id, note, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [crypto.randomUUID(), userId, period, 'charge', -minutes, jobId, '', new Date().toISOString()]);
  return true;
}

async function refund(userId, jobId, minutes) {
  const period = periodKey();
  await db.run(
    'INSERT INTO quota_ledger (id, user_id, period, kind, minutes, job_id, note, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [crypto.randomUUID(), userId, period, 'refund', minutes, jobId, '', new Date().toISOString()]);
}

async function ledger(userId, period = periodKey()) {
  return db.all(
    'SELECT * FROM quota_ledger WHERE user_id = ? AND period = ? ORDER BY created_at ASC',
    [userId, period]);
}

module.exports = { FREE_MINUTES, periodKey, ensureAllowance, balance, usedThisPeriod, charge, refund, ledger };
