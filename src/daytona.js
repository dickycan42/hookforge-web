'use strict';
/*
 * Daytona on-demand render worker.
 * One ephemeral sandbox per job (snapshot daytona-medium, ffmpeg
 * preinstalled — verified live 9/12). Daytona Tier 1 egress is
 * allowlist-only and cannot be overridden (callback to hookforge.cv /
 * vercel.app is connection-reset; proven live 9/12), so the sandbox
 * never calls the web app. Instead the web app drives everything
 * through the Daytona API: upload input + engine, start worker.py,
 * poll status.json (from the project page's /api/jobs poll), download
 * clips, store them as Neon chunks, delete the sandbox. Ephemeral +
 * autoStopInterval is the safety net so credit never burns idle.
 * Secrets live only in Vercel env.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const blobs = require('./blobs');

const ENGINE_DIR = path.join(__dirname, '..', 'engine');

function client() {
  const { Daytona } = require('@daytona/sdk');
  return new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
}

/* Orphaned sandboxes (failed boots, parallel tests) eat the Tier 1
 * 10GiB memory cap and block every new job. Sweep ours older than the
 * 20-minute job timeout before creating a new one. */
async function cleanupOrphans() {
  try {
    // Stale jobs (browser closed, test killed) never get polled, so
    // their sandboxes look active forever. Fail + refund after 10 min.
    const stale = await db.all(
      "SELECT * FROM jobs WHERE status IN ('queued','running','finalizing') " +
      "AND created_at < ?", [new Date(Date.now() - 10 * 60 * 1000).toISOString()]);
    for (const j of stale) {
      await db.run("UPDATE jobs SET status='failed', stage='failed', error=? WHERE id=?",
        ['Processing timed out. Your quota was refunded in full.', j.id]);
      if (j.quota_minutes) {
        const quota = require('./quota');
        await quota.refund(j.user_id, j.id, j.quota_minutes).catch(() => {});
      }
      console.log('[daytona] stale job failed', j.id);
    }
    const active = new Set((await db.all(
      "SELECT w.sandbox_id FROM job_worker w JOIN jobs j ON j.id = w.job_id " +
      "WHERE j.status IN ('queued','running','finalizing') AND w.sandbox_id IS NOT NULL"))
      .map(r => r.sandbox_id));
    const cutoff = Date.now() - 6 * 60 * 1000;
    let seen = 0, deleted = 0;
    for await (const sb of client().list()) {
      if (!String(sb.name || '').startsWith('hookclip-')) continue;
      seen++;
      if (active.has(sb.id)) continue;
      const created = sb.createdAt ? new Date(sb.createdAt).getTime() : 0;
      if (!created || created < cutoff || active.size === 0) {
        console.log('[daytona] deleting orphan sandbox', sb.id);
        await sb.delete().catch(() => {});
        deleted++;
      }
    }
    console.log('[daytona] orphan sweep seen=' + seen + ' deleted=' + deleted + ' active=' + active.size);
  } catch (e) { console.warn('[daytona] orphan cleanup failed:', e.message); }
}

async function startJob(job, project) {
  await cleanupOrphans();
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const prevWorker = await db.get('SELECT attempts FROM job_worker WHERE job_id = ?', [job.id]).catch(() => null);
  await db.run('DELETE FROM job_worker WHERE job_id = ?', [job.id]);
  await db.run('INSERT INTO job_worker (job_id, token_hash, sandbox_id, created_at, attempts) VALUES (?,?,?,?,?)',
    [job.id, tokenHash, null, new Date().toISOString(), (prevWorker && prevWorker.attempts) || 0]);

  const topn = project.clip_mode === 'few' ? 3 : project.clip_mode === 'many' ? 8 : 5;
  /* Mint PO token here (Vercel can reach youtube.com/google.com for
   * the self-consistent homepage BotGuard challenge; sandbox egress
   * resets both, so in-sandbox mint is unreliable). Bound to videoId,
   * matching ytimport.mjs content binding. Failure is non-fatal:
   * sandbox falls back to minting itself. */
  let hfPot = '', hfVd = '';
  if (project.source_type === 'link') {
    const vid = (String(project.source_url || '').match(/(?:[?&]v=|youtu\.be\/|shorts\/|live\/|embed\/)([\w-]{11})/) || [])[1];
    if (vid) {
      const { mintPoToken } = require('./pot');
      /* POT must bind the session visitorData (binding videoId gets
       * LOGIN_REQUIRED, proven live). youtubei player returns it in
       * responseContext even when unplayable. */
      for (let i = 0; i < 3 && !hfVd; i++) {
        try {
          const r = await fetch('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
            method: 'POST', signal: AbortSignal.timeout(15000),
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
            body: JSON.stringify({ context: { client: { clientName: 'WEB',
              clientVersion: '2.20260817.01.00', hl: 'en', gl: 'US' } }, videoId: vid }) });
          hfVd = (await r.json())?.responseContext?.visitorData || '';
        } catch (e) { console.warn('[daytona] vd fetch try', i, e.message);
          await new Promise(r2 => setTimeout(r2, 1500 * (i + 1))); }
      }
      console.log('[daytona] visitorData:', hfVd ? 'len=' + hfVd.length : 'FAILED');
      for (let i = 0; i < 2 && !hfPot; i++) {
        try {
          hfPot = await Promise.race([mintPoToken(hfVd || vid),
            new Promise((_, rej) => setTimeout(() => rej(new Error('mint timeout 35s')), 35000))]);
        } catch (e) { console.warn('[daytona] POT mint try', i, e.message);
          await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
      }
      console.log('[daytona] POT for link job:', hfPot ? 'minted len=' + hfPot.length : 'FAILED, sandbox will mint');
    }
  }
  const sandbox = await client().create({
    name: 'hookclip-' + job.id.slice(0, 8),
    snapshot: process.env.DAYTONA_SNAPSHOT || 'daytona-small',
    ephemeral: true,
    autoStopInterval: 30,
    labels: { app: 'hookforge', job: job.id },
    envVars: {
      HF_TOPN: String(topn),
      HF_LANG: project.language_pref || 'auto',
      HF_YT_URL: project.source_type === 'link' ? String(project.source_url || '') : '',
      // Throwaway-account cookies for link import inside the sandbox
      // (never logged; sandbox is ephemeral and deleted after the job).
      YT_COOKIES: project.source_type === 'link' ? (process.env.YT_COOKIES || '') : '',
      HF_POT: hfPot,
      HF_VD: hfVd,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
    },
  });
  await db.run('UPDATE job_worker SET sandbox_id = ? WHERE job_id = ?', [sandbox.id, job.id]);
  await db.run("UPDATE jobs SET status='running', stage='ingest', started_at=? WHERE id=?",
    [new Date().toISOString(), job.id]);
  await db.run("UPDATE projects SET status='processing' WHERE id=?", [project.id]);

  try {
    await sandbox.fs.createFolder('/tmp/engine', '755').catch(() => {});
    for (const name of ['hookclip.py', 'worker.py', 'ytimport.mjs']) {
      const data = fs.readFileSync(path.join(ENGINE_DIR, name));
      await sandbox.fs.uploadFile(data, '/tmp/engine/' + name);
    }
    // Input video: assemble Neon chunks and upload via Daytona API.
    // Link projects import inside the sandbox instead (HF_YT_URL).
    if (project.source_type !== 'link') {
    const ref = String(project.source_path || '').replace(/^blob:/, '');
    const n = await blobs.chunkCount(ref);
    if (!n) throw new Error('input chunks missing');
    const parts = [];
    for (let i = 0; i < n; i++) parts.push(await blobs.getChunk(ref, i));
    await sandbox.fs.uploadFile(Buffer.concat(parts), '/tmp/engine/input.mp4');
    const audioRef = job.id + ':importaudio';
    const an = await blobs.chunkCount(audioRef).catch(() => 0);
    if (an) {
      const aparts = [];
      for (let i = 0; i < an; i++) aparts.push(await blobs.getChunk(audioRef, i));
      await sandbox.fs.uploadFile(Buffer.concat(aparts), '/tmp/engine/input-audio.m4a');
    }
    }
    const boot = await sandbox.process.executeCommand(
      'mkdir -p /tmp/engine/work /tmp/engine/clips /tmp/engine/qa && ' +
      'setsid nohup python3 /tmp/engine/worker.py > /tmp/engine/worker.log 2>&1 < /dev/null & ' +
      'sleep 5; echo ---LOG---; cat /tmp/engine/worker.log; echo ---STATUS---; cat /tmp/engine/status.json 2>/dev/null || echo NO_STATUS',
      undefined, undefined, 60);
    const bootOut = String((boot && (boot.result || boot.artifacts?.stdout)) || '');
    console.log('[daytona] boot:', bootOut.slice(0, 500));
    if (bootOut.includes('FAILED:')) {
      // Fast import failures land here too; keep the diagnostic bracket
      // intact so the project page can show the precise cause.
      const diag = bootOut.slice(bootOut.indexOf('FAILED:') + 7).replace(/\s+/g, ' ').trim();
      throw new Error('worker failed [' + diag.slice(0, 280) + ']');
    }
  } catch (e) {
    await sandbox.delete().catch(() => {});
    throw e;
  }
  console.log('[daytona] sandbox ' + sandbox.id + ' started for job ' + job.id);
  return sandbox.id;
}

/* Called from the /api/jobs poll while a job is running. Advances the
 * job: sync stage, finalize clips when the worker is done, fail +
 * refund when it died. Safe to call repeatedly; finalization is
 * claimed by flipping status running -> finalizing. */
const JOB_TIMEOUT_MS = (parseInt(process.env.HF_JOB_TIMEOUT_MIN || '20', 10)) * 60 * 1000;
async function pollJob(job) {
  if (!job || !['running','finalizing','queued'].includes(job.status)) return;
  const started = new Date(job.started_at || job.created_at).getTime();
  if (started && Date.now() - started > JOB_TIMEOUT_MS) {
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [job.project_id]);
    const runner = require('./runner');
    await runner.failJob(job, project, 'TIMEOUT: processing exceeded 20 minutes and was stopped. Your quota was refunded in full.');
    await deleteSandboxForJob(job.id);
    return;
  }
  if (!process.env.DAYTONA_API_KEY) return;
  const row = await db.get('SELECT sandbox_id FROM job_worker WHERE job_id = ?', [job.id]);
  const project = await db.get('SELECT * FROM projects WHERE id = ?', [job.project_id]);
  if (!row || !row.sandbox_id) {
    if (project && project.source_type === 'link' && job.status === 'running') {
      try {
        const ytimport = require('./ytimport');
        const r = await ytimport.startOrContinue(job, project, 40000);
        if (r === 'web-failed') await startJob(job, project);
      } catch (e) {
        const runner = require('./runner');
        await runner.failJob(job, project, String(e && e.message || e).slice(0, 400));
      }
    }
    return;
  }
  let sandbox;
  try {
    sandbox = await client().get(row.sandbox_id);
    const r = await sandbox.process.executeCommand(
      'cat /tmp/engine/status.json 2>/dev/null || echo NO_STATUS; echo ---LOG---; tail -5 /tmp/engine/worker.log 2>/dev/null; echo ---PS---; pgrep -f "[w]orker.py" || echo NOT_RUNNING',
      undefined, undefined, 30);
    const out = String((r && (r.result || r.artifacts?.stdout)) || '');
    const statusPart = out.split('---LOG---')[0].trim();
    let status = null;
    try { status = JSON.parse(statusPart); } catch {}
    if (project.source_type === 'link' && !job.quota_minutes) {
      try {
        const metaBuf = await sandbox.fs.downloadFile('/tmp/engine/import-meta.json');
        const meta = JSON.parse(metaBuf.toString());
        if (meta.duration) {
          const minutes = Math.max(1, Math.ceil(meta.duration / 60));
          const quota = require('./quota');
          const charged = await quota.charge(job.user_id, job.id, minutes);
          if (!charged) {
            const runner = require('./runner');
            await runner.failJob(job, project, 'Not enough quota for this video (' + minutes + ' minutes needed).');
            await sandbox.delete().catch(() => {});
            return;
          }
          await db.run('UPDATE jobs SET quota_minutes=? WHERE id=?', [minutes, job.id]);
          await db.run('UPDATE projects SET duration_seconds=? WHERE id=?', [meta.duration, project.id]);
          job.quota_minutes = minutes;
        }
      } catch {}
    }
    if (status && status.state === 'running' && status.stage) {
      await db.run('UPDATE jobs SET stage=? WHERE id=?', [status.stage, job.id]);
      return;
    }
    if (status && status.state === 'done' && Array.isArray(status.clips) && status.clips.length) {
      if (job.status === 'running') {
        await db.run("UPDATE jobs SET status='finalizing', stage='finalize' WHERE id=? AND status='running'", [job.id]);
      }
      // Idempotent resume: a previous finalize may have timed out
      // mid-way (60s function cap); start clip rows clean.
      await db.run('DELETE FROM clips WHERE job_id = ?', [job.id]);
      for (const c of status.clips) {
        const buf = await sandbox.fs.downloadFile(c.path);
        const key = String(c.key).replace(/[^\w-]/g, '');
        await blobs.deleteRef(job.id + ':' + key);
        const CH = 2 * 1024 * 1024;
        for (let i = 0, idx = 0; i < buf.length; i += CH, idx++) {
          await blobs.putChunk(job.id + ':' + key, idx, buf.subarray(i, i + CH));
        }
        const firstSentence = String(c.text || '').split(/(?<=[.!?])\s/)[0] || '';
        const title = String(c.text || '').trim().split(/\s+/).slice(0, 8).join(' ');
        await db.run(
          `INSERT INTO clips (id, job_id, project_id, user_id, rank, score, reason, hook_line, title,
             start_s, end_s, duration_s, components, file_path, created_at, file_size)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [crypto.randomUUID(), job.id, project.id, job.user_id, c.rank || 0, c.score || 0,
           c.reason || '', firstSentence.slice(0, 200), title, c.start || 0, c.end || 0,
           c.duration || (c.end - c.start) || 0, JSON.stringify(c.components || {}),
           'blob:' + job.id + ':' + key, new Date().toISOString(), buf.length]);
      }
      await db.run("UPDATE jobs SET status='done', stage='done', finished_at=? WHERE id=?",
        [new Date().toISOString(), job.id]);
      await db.run("UPDATE projects SET status='done' WHERE id=?", [project.id]);
      await blobs.deleteRef(String(project.source_path || '').replace(/^blob:/, ''));
      await blobs.deleteRef(job.id + ':importaudio').catch(() => {});
      await sandbox.delete().catch(() => {});
      console.log('[daytona] job ' + job.id + ' done, sandbox deleted');
      return;
    }
    const dead = out.includes('NOT_RUNNING');
    if ((status && status.state === 'failed') || dead) {
      /* Link import is egress-IP lottery: resolve/download can reset
       * from one sandbox and sail through from the next (live 10/12).
       * Restart in a fresh sandbox up to 3 times before failing the
       * user; quota is only charged after a successful import. */
      const errText = String((status && status.error) || '');
      if (project.source_type === 'link' && /LINK_IMPORT_FAILED/.test(errText)) {
        const w = await db.get('SELECT attempts FROM job_worker WHERE job_id = ?', [job.id]).catch(() => null);
        const attempts = (w && w.attempts) || 0;
        if (attempts < 3) {
          console.log('[daytona] link import failed, fresh-sandbox restart', attempts + 1, 'job', job.id);
          await sandbox.delete().catch(() => {});
          await db.run('UPDATE job_worker SET attempts=? WHERE job_id=?', [attempts + 1, job.id]).catch(() => {});
          const now = new Date().toISOString();
          await db.run("UPDATE jobs SET status='running', stage='import', error=NULL, created_at=?, started_at=? WHERE id=?",
            [now, now, job.id]);
          await db.run("UPDATE projects SET status='processing' WHERE id=?", [project.id]);
          const freshJob = await db.get('SELECT * FROM jobs WHERE id = ?', [job.id]);
          await startJob(freshJob, project);
          return;
        }
      }
      const runner = require('./runner');
      const msg = status && status.error
        ? 'Processing failed in the clip engine. [' + String(status.error).slice(0, 300) + ']'
        : 'Render worker stopped unexpectedly. Your quota was refunded in full.';
      await runner.failJob(job, project, msg);
      await sandbox.delete().catch(() => {});
    }
  } catch (e) {
    console.warn('[daytona] poll failed:', e.message);
  }
}

async function deleteSandboxForJob(jobId) {
  try {
    const row = await db.get('SELECT sandbox_id FROM job_worker WHERE job_id = ?', [jobId]);
    if (!row || !row.sandbox_id || !process.env.DAYTONA_API_KEY) return;
    const sandbox = await client().get(row.sandbox_id);
    await sandbox.delete();
    console.log('[daytona] sandbox ' + row.sandbox_id + ' deleted');
  } catch (e) {
    console.warn('[daytona] sandbox delete failed (auto-stop will catch it):', e.message);
  }
}

async function verifyToken(jobId, token) {
  if (!jobId || !token) return false;
  const row = await db.get('SELECT token_hash FROM job_worker WHERE job_id = ?', [jobId]);
  if (!row) return false;
  const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(row.token_hash));
}

module.exports = { startJob, pollJob, deleteSandboxForJob, verifyToken };

