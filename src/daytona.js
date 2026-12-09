'use strict';
/*
 * Daytona on-demand render worker.
 * One ephemeral sandbox per job (snapshot daytona-medium: 2 vCPU/4GiB,
 * ffmpeg preinstalled — verified live 9/12). The sandbox pulls the
 * input video in chunks from /api/worker/*, runs engine/hookclip.py,
 * pushes clips back in chunks and calls /api/worker/done|fail.
 * The web app deletes the sandbox on callback; ephemeral +
 * autoStopInterval is the safety net so credit never burns idle.
 * Secrets (DAYTONA_API_KEY, GEMINI_API_KEY) live only in Vercel env.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const ENGINE_DIR = path.join(__dirname, '..', 'engine');

function client() {
  const { Daytona } = require('@daytona/sdk');
  return new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
}

async function startJob(job, project) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await db.run('DELETE FROM job_worker WHERE job_id = ?', [job.id]);
  await db.run('INSERT INTO job_worker (job_id, token_hash, sandbox_id, created_at) VALUES (?,?,?,?)',
    [job.id, tokenHash, null, new Date().toISOString()]);

  const topn = project.clip_mode === 'few' ? 3 : project.clip_mode === 'many' ? 8 : 5;
  const daytona = client();
  const sandbox = await daytona.create({
    name: 'hookclip-' + job.id.slice(0, 8),
    snapshot: process.env.DAYTONA_SNAPSHOT || 'daytona-medium',
    ephemeral: true,
    domainAllowList: 'hookforge.cv,www.hookforge.cv,hookforge-web-eight.vercel.app,*.vercel.app,pypi.org,files.pythonhosted.org,huggingface.co,*.huggingface.co,cdn-lfs.huggingface.co,generativelanguage.googleapis.com',
    autoStopInterval: 30,
    labels: { app: 'hookforge', job: job.id },
    envVars: {
      HF_JOB_ID: job.id,
      HF_JOB_TOKEN: token,
      HF_CALLBACK: process.env.HF_CALLBACK_URL || 'https://hookforge-web-eight.vercel.app',
      HF_TOPN: String(topn),
      HF_LANG: project.language_pref || 'auto',
      GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
    },
  });
  await db.run('UPDATE job_worker SET sandbox_id = ? WHERE job_id = ?', [sandbox.id, job.id]);
  await db.run("UPDATE jobs SET status='running', stage='ingest', started_at=? WHERE id=?",
    [new Date().toISOString(), job.id]);
  await db.run("UPDATE projects SET status='processing' WHERE id=?", [project.id]);

  try {
  await sandbox.fs.createFolder('/tmp/engine', '755').catch(() => {});
  for (const name of ['hookclip.py', 'worker.py']) {
    const data = fs.readFileSync(path.join(ENGINE_DIR, name));
    await sandbox.fs.uploadFile(data, '/tmp/engine/' + name);
  }
  const boot = await sandbox.process.executeCommand(
    'mkdir -p /tmp/engine/work /tmp/engine/clips /tmp/engine/qa && ' +
    'setsid nohup python3 /tmp/engine/worker.py > /tmp/engine/worker.log 2>&1 < /dev/null & ' +
    'sleep 5; echo ---LOG---; cat /tmp/engine/worker.log; echo ---PS---; pgrep -af worker.py || echo NOT_RUNNING',
    undefined, undefined, 60);
  const bootOut = String((boot && (boot.result || boot.artifacts?.stdout)) || '');
  console.log('[daytona] boot:', bootOut.slice(0, 500));
  if (bootOut.includes('NOT_RUNNING') || bootOut.includes('FAILED:')) {
    throw new Error('worker boot failed: ' + bootOut.replace(/\s+/g, ' ').slice(0, 250));
  }
  } catch (e) {
    await sandbox.delete().catch(() => {});
    throw e;
  }
  console.log('[daytona] sandbox ' + sandbox.id + ' started for job ' + job.id);
  return sandbox.id;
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

module.exports = { startJob, deleteSandboxForJob, verifyToken };
