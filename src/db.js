'use strict';
/*
 * Database layer.
 * - If DATABASE_URL points at Neon (host contains "neon.tech"), queries
 *   run through @neondatabase/serverless in HTTP mode. Reason: direct pg
 *   connections from some networks (incl. this VM) fail at the TLS
 *   upgrade to the Neon pooler, while the serverless driver talks plain
 *   HTTPS to the same database. Production hosting must either use this
 *   driver too, or run somewhere TCP 5432 + TLS works.
 * - Any other postgres:// DATABASE_URL uses the optional `pg` driver.
 * - Otherwise the app runs on a local SQLite database (node:sqlite, built
 *   into Node >= 22) and logs a clear warning. This keeps the MVP fully
 *   runnable locally with zero external services.
 * All SQL is written with `?` placeholders and portable types so the same
 * schema works on both engines. Primary keys are app-generated UUIDs.
 * All driver adaptation (placeholder conversion, result shape) lives in
 * this file only; routes just call run/get/all.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.VERCEL ? '/tmp/hookforge-data' : path.join(__dirname, '..', 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}

let driver = null; // 'neon' | 'pg' | 'sqlite'
let pgPool = null;
let neonSql = null;
let sqliteDb = null;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY,
     email TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL DEFAULT '',
     password_hash TEXT NOT NULL,
     lang TEXT NOT NULL DEFAULT 'id',
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     csrf TEXT NOT NULL,
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     title TEXT NOT NULL,
     source_type TEXT NOT NULL DEFAULT 'upload',
     source_path TEXT,
     source_url TEXT,
     duration_seconds REAL,
     language_pref TEXT NOT NULL DEFAULT 'auto',
     clip_mode TEXT NOT NULL DEFAULT 'auto',
     status TEXT NOT NULL DEFAULT 'draft',
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS jobs (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'queued',
     stage TEXT NOT NULL DEFAULT 'queued',
     error TEXT,
     quota_minutes INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     started_at TEXT,
     finished_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS clips (
     id TEXT PRIMARY KEY,
     job_id TEXT NOT NULL,
     project_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     rank INTEGER NOT NULL DEFAULT 0,
     score REAL NOT NULL DEFAULT 0,
     reason TEXT NOT NULL DEFAULT '',
     hook_line TEXT NOT NULL DEFAULT '',
     title TEXT NOT NULL DEFAULT '',
     start_s REAL NOT NULL DEFAULT 0,
     end_s REAL NOT NULL DEFAULT 0,
     duration_s REAL NOT NULL DEFAULT 0,
     components TEXT NOT NULL DEFAULT '{}',
     file_path TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS quota_ledger (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     period TEXT NOT NULL,
     kind TEXT NOT NULL,
     minutes INTEGER NOT NULL,
     job_id TEXT,
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS hook_analyses (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     text TEXT NOT NULL,
     score INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS plan_interest (
     id TEXT PRIMARY KEY,
     email TEXT NOT NULL,
     plan TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS blob_chunks (
     ref_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     data TEXT NOT NULL,
     PRIMARY KEY (ref_id, idx)
   )`,
  `CREATE TABLE IF NOT EXISTS job_worker (
     job_id TEXT PRIMARY KEY,
     token_hash TEXT NOT NULL,
     sandbox_id TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ledger_user_period ON quota_ledger (user_id, period)`,
  `CREATE INDEX IF NOT EXISTS idx_projects_user ON projects (user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_clips_project ON clips (project_id, score)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, created_at)`,
];

function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}

function isNeonUrl(url) {
  try { return new URL(url).hostname.includes('neon.tech'); }
  catch { return false; }
}

async function init() {
  const url = process.env.DATABASE_URL || '';
  if (/^postgres(ql)?:\/\//.test(url) && isNeonUrl(url)) {
    try {
      const { neon } = require('@neondatabase/serverless');
      neonSql = neon(url);
      await neonSql.query('SELECT 1');
      driver = 'neon';
      console.log('[db] connected to Neon Postgres via @neondatabase/serverless (HTTPS)');
    } catch (e) {
      console.warn('[db] DATABASE_URL points at Neon but the serverless ' +
        'driver could not connect (' + e.message + '). Falling back to ' +
        'local SQLite.');
      neonSql = null;
    }
  }
  if (!driver && /^postgres(ql)?:\/\//.test(url)) {
    try {
      const { Pool } = require('pg');
      pgPool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
      await pgPool.query('SELECT 1');
      driver = 'pg';
      console.log('[db] connected to Postgres via DATABASE_URL');
    } catch (e) {
      console.warn('[db] DATABASE_URL is set but Postgres is unavailable (' +
        e.message + '). Falling back to local SQLite. Install the optional ' +
        '"pg" driver and check the connection string to use Neon.');
    }
  }
  if (!driver) {
    const { DatabaseSync } = require('node:sqlite');
    sqliteDb = new DatabaseSync(path.join(DATA_DIR, 'hookforge.db'));
    sqliteDb.exec('PRAGMA journal_mode = WAL');
    driver = 'sqlite';
    console.log('[db] using local SQLite at data/hookforge.db');
  }
  for (const stmt of SCHEMA) await run(stmt);
  try { await run('ALTER TABLE clips ADD COLUMN file_size INTEGER'); } catch {}
  try { await run('ALTER TABLE job_worker ADD COLUMN attempts INTEGER DEFAULT 0'); } catch {}
  return driver;
}

async function run(sql, params = []) {
  if (driver === 'neon') {
    await neonSql.query(toPgSql(sql), params);
  } else if (driver === 'pg') {
    await pgPool.query(toPgSql(sql), params);
  } else {
    sqliteDb.prepare(sql).run(...params);
  }
}

async function get(sql, params = []) {
  if (driver === 'neon') {
    const rows = await neonSql.query(toPgSql(sql), params);
    return rows[0] || null;
  }
  if (driver === 'pg') {
    const r = await pgPool.query(toPgSql(sql), params);
    return r.rows[0] || null;
  }
  return sqliteDb.prepare(sql).get(...params) || null;
}

async function all(sql, params = []) {
  if (driver === 'neon') {
    return neonSql.query(toPgSql(sql), params);
  }
  if (driver === 'pg') {
    const r = await pgPool.query(toPgSql(sql), params);
    return r.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

module.exports = { init, run, get, all, driverName: () => driver };
