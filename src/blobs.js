'use strict';
/* Chunked blob storage in the existing database (Neon free tier).
 * Vercel serverless request bodies cap at ~4.5MB, so uploads, sandbox
 * input pulls, clip returns and downloads all move in <=2MB chunks.
 * Chunks are base64 TEXT rows: portable across Neon Postgres and the
 * local SQLite fallback with the same SQL. */
const db = require('./db');

const CHUNK = 2 * 1024 * 1024;

async function putChunk(ref, idx, buf) {
  await db.run('INSERT INTO blob_chunks (ref_id, idx, data) VALUES (?,?,?) ' +
    'ON CONFLICT (ref_id, idx) DO UPDATE SET data = excluded.data',
    [ref, idx, buf.toString('base64')]);
}

async function getChunk(ref, idx) {
  const row = await db.get('SELECT data FROM blob_chunks WHERE ref_id = ? AND idx = ?', [ref, idx]);
  return row ? Buffer.from(row.data, 'base64') : null;
}

async function chunkCount(ref) {
  const row = await db.get('SELECT COUNT(*) AS n FROM blob_chunks WHERE ref_id = ?', [ref]);
  return row ? Number(row.n) : 0;
}

async function totalSize(ref) {
  const rows = await db.all('SELECT LENGTH(data) AS n FROM blob_chunks WHERE ref_id = ?', [ref]);
  // base64 length -> bytes (padding ignored, close enough for Content-Length
  // is NOT acceptable; compute exact from last chunk instead below).
  if (!rows.length) return 0;
  const last = await getChunk(ref, rows.length - 1);
  let size = last ? last.length : 0;
  for (let i = 0; i < rows.length - 1; i++) size += Math.floor(Number(rows[i].n) * 3 / 4);
  return size;
}

async function deleteRef(ref) {
  await db.run('DELETE FROM blob_chunks WHERE ref_id = ?', [ref]);
}

async function getAll(ref) {
  const rows = await db.all('SELECT data FROM blob_chunks WHERE ref_id = ? ORDER BY idx', [ref]);
  return rows.map((r) => Buffer.from(r.data, 'base64'));
}

module.exports = { CHUNK, putChunk, getChunk, getAll, chunkCount, totalSize, deleteRef };
