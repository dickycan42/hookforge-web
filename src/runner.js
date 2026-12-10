'use strict';
/*
 * Background job runner: serial queue that drives the real HookClip
 * engine (~/workspace/hookforge-autoclipper/prototype/hookclip.py).
 * Serial execution is required: the prototype uses a shared work dir.
 * On success, clips + metadata are copied into the web app's data dir
 * and recorded in the DB. On failure, the job's quota is refunded in
 * full (blueprint rule: a failed process never costs the user).
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const quota = require('./quota');

const PROTO = path.join(__dirname, '..', '..', 'prototype');
const PYTHON = path.join(PROTO, 'venv', 'bin', 'python');
const HOOKCLIP = path.join(PROTO, 'hookclip.py');
const OUT_DIR = process.env.VERCEL ? '/tmp/hookforge-outputs' : path.join(__dirname, '..', 'data', 'outputs');
try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch {}

const queue = [];
let running = false;

async function enqueue(jobId) {
  if (process.env.VERCEL) {
    // Serverless has no ffmpeg/python engine: hand the job to an
    // ephemeral Daytona sandbox (src/daytona.js). Link imports stay
    // honestly unavailable (YouTube egress is blocked on Daytona).
    const job = await db.get('SELECT * FROM jobs WHERE id = ?', [jobId]);
    if (!job) return;
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [job.project_id]);
    if (!project) return;
    // Link projects import inside the Daytona sandbox (HF_YT_URL).
    if (!process.env.DAYTONA_API_KEY) {
      return failJob(job, project, 'Clip rendering is not available yet on this deployment — the render engine is still being set up. Your quota was refunded in full.');
    }
    try {
      const daytona = require('./daytona');
      if (project.source_type === 'link') {
        /* Web-side import first (resolve+download on Vercel egress,
         * chunked into Neon, then render sandbox as an upload);
         * sandbox import is the fallback — its googlevideo egress
         * resets from most sandbox IPs (live 10/12). */
        const ytimport = require('./ytimport');
        const r = await ytimport.startOrContinue(job, project, 45000);
        if (r === 'importing' || r === 'started') return;
        const freshProject = await db.get('SELECT * FROM projects WHERE id = ?', [project.id]);
        await daytona.startJob(job, freshProject || project);
        return;
      }
      await daytona.startJob(job, project);
    } catch (e) {
      console.error('[runner] daytona start failed', e);
      return failJob(job, project, 'Could not start the render worker [' + String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 280) + ']. Your quota was refunded in full; please try again soon.');
    }
    return;
  }
  queue.push(jobId);
  pump();
}

function pump() {
  if (running) return;
  const jobId = queue.shift();
  if (!jobId) return;
  running = true;
  runJob(jobId)
    .catch((e) => console.error('[runner] job error', e))
    .finally(() => { running = false; pump(); });
}

function stageFromLog(line, current) {
  if (/^source:/.test(line)) return 'transcribe';
  if (/^transcribed:/.test(line)) return 'score';
  if (/^candidates:/.test(line)) return 'score';
  if (/^selected/.test(line)) return 'render';
  if (/^clip\d+:/.test(line)) return 'render';
  return current;
}

function probeDuration(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (err, stdout) => resolve(err ? null : parseFloat(stdout)));
  });
}

async function runJob(jobId) {
  const job = await db.get('SELECT * FROM jobs WHERE id = ?', [jobId]);
  if (!job || job.status !== 'queued') return;
  const project = await db.get('SELECT * FROM projects WHERE id = ?', [job.project_id]);
  if (!project) return;
  await db.run("UPDATE jobs SET status='running', stage='ingest', started_at=? WHERE id=?",
    [new Date().toISOString(), jobId]);
  await db.run("UPDATE projects SET status='processing' WHERE id=?", [project.id]);

  let inputPath = project.source_path;
  // Link projects: try yt-dlp if present; otherwise fail honestly + refund.
  if (project.source_type === 'link') {
    const dlDir = path.join(OUT_DIR, jobId + '-src');
    fs.mkdirSync(dlDir, { recursive: true });
    const ok = await new Promise((resolve) => {
      const p = spawn('yt-dlp', ['-f', 'mp4/best', '-o', path.join(dlDir, 'source.%(ext)s'), project.source_url], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    });
    const files = ok ? fs.readdirSync(dlDir).filter(f => f.startsWith('source.')) : [];
    if (!files.length) {
      return failJob(job, project, 'Link download is not available in this environment (yt-dlp missing or the link could not be fetched). Upload the file instead.');
    }
    inputPath = path.join(dlDir, files[0]);
    const dur = await probeDuration(inputPath);
    if (dur) {
      await db.run('UPDATE projects SET duration_seconds=?, source_path=? WHERE id=?', [dur, inputPath, project.id]);
      // Charge by actual duration now that it is known (link jobs start uncharged).
      if (job.quota_minutes === 0) {
        const actual = Math.max(1, Math.ceil(dur / 60));
        const charged = await quota.charge(job.user_id, job.id, actual);
        if (!charged) return failJob({ ...job, quota_minutes: 0 }, project, 'Not enough quota for this video (' + actual + ' minutes needed).');
        await db.run('UPDATE jobs SET quota_minutes=? WHERE id=?', [actual, job.id]);
        job.quota_minutes = actual;
      }
    }
  }

  const topn = project.clip_mode === 'few' ? 3 : project.clip_mode === 'many' ? 8 : 5;
  const args = [HOOKCLIP, inputPath, '--topn', String(topn)];
  if (project.language_pref === 'id' || project.language_pref === 'en') args.push('--lang', project.language_pref);

  let stage = 'transcribe';
  await db.run('UPDATE jobs SET stage=? WHERE id=?', [stage, jobId]);
  const result = await new Promise((resolve) => {
    const proc = spawn(PYTHON, args, { cwd: PROTO, env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    let out = '', err = '';
    proc.stdout.on('data', (d) => {
      out += d.toString();
      for (const line of d.toString().split('\n')) {
        const s = stageFromLog(line.trim(), stage);
        if (s !== stage) { stage = s; db.run('UPDATE jobs SET stage=? WHERE id=?', [s, jobId]).catch(() => {}); }
      }
    });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    proc.on('close', (code) => resolve({ code, out, err }));
  });

  if (result.code !== 0) {
    const tail = (result.err || result.out || '').split('\n').filter(Boolean).slice(-3).join(' ');
    return failJob(job, project, 'Processing failed in the clip engine. ' + tail.slice(0, 300));
  }

  // The full pipeline writes run.json + clips/ inside the prototype dir.
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(PROTO, 'run.json'), 'utf8'));
  } catch (e) {
    return failJob(job, project, 'Processing finished but its result could not be read.');
  }
  if (!meta.input || path.resolve(meta.input) !== path.resolve(inputPath) || !Array.isArray(meta.clips) || !meta.clips.length) {
    return failJob(job, project, 'Processing finished but produced no clips.');
  }

  const jobOut = path.join(OUT_DIR, jobId);
  fs.mkdirSync(jobOut, { recursive: true });
  for (const c of meta.clips) {
    const dest = path.join(jobOut, path.basename(c.file));
    fs.copyFileSync(c.file, dest);
    const firstSentence = String(c.text || '').split(/(?<=[.!?])\s/)[0] || '';
    const title = String(c.text || '').trim().split(/\s+/).slice(0, 8).join(' ');
    await db.run(
      `INSERT INTO clips (id, job_id, project_id, user_id, rank, score, reason, hook_line, title,
         start_s, end_s, duration_s, components, file_path, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [crypto.randomUUID(), jobId, project.id, job.user_id, c.rank || 0, c.total || 0,
       c.alasan || '', firstSentence.slice(0, 200), title, c.start || 0, c.end || 0,
       (c.qa && c.qa.duration) || (c.end - c.start) || 0,
       JSON.stringify({ pembuka: c.pembuka, keutuhan: c.keutuhan, emosi: c.emosi, kejelasan: c.kejelasan, nilai: c.nilai, bagikan: c.bagikan }),
       dest, new Date().toISOString()]);
  }
  await db.run("UPDATE jobs SET status='done', stage='done', finished_at=? WHERE id=?",
    [new Date().toISOString(), jobId]);
  await db.run("UPDATE projects SET status='done' WHERE id=?", [project.id]);
  console.log('[runner] job ' + jobId + ' done: ' + meta.clips.length + ' clips');
}

async function failJob(job, project, message) {
  const fresh = await db.get('SELECT status, quota_minutes FROM jobs WHERE id = ?', [job.id]);
  if (!fresh || fresh.status === 'done' || fresh.status === 'failed') return;
  job = { ...job, quota_minutes: fresh.quota_minutes };
  await db.run("UPDATE jobs SET status='failed', stage='failed', error=?, finished_at=? WHERE id=?",
    [message, new Date().toISOString(), job.id]);
  await db.run("UPDATE projects SET status='failed' WHERE id=?", [project.id]);
  if (job.quota_minutes > 0) await quota.refund(job.user_id, job.id, job.quota_minutes);
  console.log('[runner] job ' + job.id + ' failed: ' + message);
}

/* On boot, requeue jobs left in 'queued' state by a previous process. */
async function recover() {
  const rows = await db.all("SELECT id FROM jobs WHERE status='queued' ORDER BY created_at ASC");
  rows.forEach(r => queue.push(r.id));
  if (rows.length) { console.log('[runner] recovered ' + rows.length + ' queued job(s)'); pump(); }
}

module.exports = { enqueue, recover, probeDuration, PROTO, failJob };
