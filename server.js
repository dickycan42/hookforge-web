'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const db = require('./src/db');
const auth = require('./src/auth');
const quota = require('./src/quota');
const { resolveLang, t } = require('./src/i18n');
const { esc, layout, scoreBadge, statusText } = require('./src/views');
const { parseMultipart } = require('./src/multipart');
const runner = require('./src/runner');
const blobs = require('./src/blobs');
const daytona = require('./src/daytona');
const { analyzeHook } = require('./src/hookscore');
const legal = require('./src/legal');
const demoClips = require('./src/demo-clips');

const PORT = parseInt(process.env.PORT || '3100', 10);
const WEB = __dirname;
const UPLOAD_DIR = process.env.VERCEL ? '/tmp/hookforge-uploads' : path.join(WEB, 'data', 'uploads');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch {}

/* ---------- demo data: real clips produced by the prototype pipeline --- */
const DEMO_DIR = fs.existsSync(path.join(WEB, 'demo', 'run-v6.json'))
  ? path.join(WEB, 'demo') : path.join(runner.PROTO, 'clips-v6');
let DEMO_CLIPS = [];
try {
  const meta = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'run-v6.json'), 'utf8'));
  DEMO_CLIPS = (meta.clips || []).map((c) => ({
    file: path.basename(c.file), score: c.total, reason: c.alasan,
    duration: c.qa && c.qa.duration, text: String(c.text || '').split(/(?<=[.!?])\s/)[0] || '',
  }));
} catch { DEMO_CLIPS = []; }
{ /* embedded demo clips always: demo/ binaries do not ship with the repo */
  DEMO_CLIPS = demoClips.CLIPS.map((c) => ({
    file: c.file, score: c.score, reason_id: c.reason_id, reason_en: c.reason_en,
    duration: c.duration, text: c.hook, poster: c.poster, embedded: true,
  }));
}

/* ------------------------------ helpers ------------------------------ */
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readUrlencoded(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 2 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
    req.on('error', reject);
  });
}

function readRaw(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > maxBytes) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendFile(req, res, filePath, downloadName) {
  fs.stat(filePath, (err, st) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const type = filePath.endsWith('.mp4') ? 'video/mp4' : filePath.endsWith('.css') ? 'text/css' : 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
    if (downloadName) headers['Content-Disposition'] = 'attachment; filename="' + downloadName.replace(/"/g, '') + '"';
    const range = req.headers.range;
    if (range && !downloadName) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? parseInt(m[2], 10) : st.size - 1;
        headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

function fmtSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / 1048576;
  return (mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)).replace('.', ',') + ' MB';
}
function friendlyError(lang, raw) {
  const s = String(raw || '');
  if (/TIMEOUT|too long/i.test(s)) return t(lang, 'fail_timeout');
  if (/LINK_|link|youtube/i.test(s)) return t(lang, 'fail_link');
  if (/engine|worker|sandbox|render/i.test(s)) return t(lang, 'fail_engine');
  return t(lang, 'fail_generic');
}
function fmtDur(lang, seconds) {
  if (seconds == null) return '—';
  const s = Math.round(seconds);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/* ------------------------------ pages -------------------------------- */
function landingPage(ctx) {
  const { lang } = ctx;
  const L = (k, v) => t(lang, k, v);
  const demo = DEMO_CLIPS.length ? `
  <section id="examples" class="band">
    <h2>${L('demo_title')}</h2><p class="sub">${L('demo_sub')}</p>
    <div class="clipgrid">${DEMO_CLIPS.map((c) => `
      <article class="clipcard">
        <video controls preload="none" playsinline ${c.poster ? `poster="${c.poster}"` : '' } src="/demo/${esc(c.file)}"></video>
        <div class="clipmeta">${scoreBadge(lang, c.score)}<span class="muted">${esc(fmtDur(lang, c.duration))}</span></div>
        <p class="hookline">“${esc(c.text)}”</p>
        <p class="reason">${esc(lang === 'id' ? (c.reason_id || c.reason) : (c.reason_en || c.reason))}</p>
      </article>`).join('')}
    </div>
  </section>` : '';
  const feats = [1, 2, 3, 4, 5, 6].map((i) => `
    <article class="feat"><h3>${L('feat_' + i + '_t')}</h3><p>${L('feat_' + i)}</p></article>`).join('');
  const faqs = [1, 2, 3, 4, 5, 6].map((i) => `
    <details><summary>${L('faq_' + i + '_q')}</summary><p>${L('faq_' + i + '_a')}</p></details>`).join('');
  const body = `
  <section class="hero">
    <h1>${L('hero_title')}</h1>
    <p class="sub">${L('hero_sub')}</p>
    <form class="herolink" method="get" action="/signup">
      <input type="url" name="url" placeholder="${L('hero_link_ph')}" aria-label="${L('f_url')}">
      <button class="btn" type="submit">${L('hero_link_btn')}</button>
    </form>
    <p><a class="btn" href="/signup">${L('hero_cta')}</a> <a class="btn ghost" href="#examples">${L('hero_cta2')}</a></p>
    <p class="muted">${L('hero_friction')}</p>
  </section>
  ${demo}
  <section id="how" class="band">
    <h2>${L('how_title')}</h2>
    <div class="steps">
      <article><h3>${L('how_1_t')}</h3><p>${L('how_1')}</p></article>
      <article><h3>${L('how_2_t')}</h3><p>${L('how_2')}</p></article>
      <article><h3>${L('how_3_t')}</h3><p>${L('how_3')}</p></article>
    </div>
    <p><a class="btn" href="/signup">${L('hero_cta')}</a></p>
  </section>
  <section class="band"><h2>${L('feat_title')}</h2><div class="feats">${feats}</div>
    <p><a class="btn" href="/signup">${L('hero_cta')}</a></p></section>
  ${pricingSection(ctx)}
  <section id="faq" class="band"><h2>${L('faq_title')}</h2>${faqs}</section>
  <section class="band ctafinal"><h2>${L('cta_final_t')}</h2><a class="btn" href="/signup">${L('hero_cta')}</a>
    <p class="muted">${L('hero_friction')}</p></section>`;
  return layout({ ...ctx, title: L('tagline'), body });
}

function pricingSection(ctx) {
  const { lang } = ctx;
  const L = (k, v) => t(lang, k, v);
  const plan = (name, price, feats, key) => `
    <article class="plan">
      <h3>${name}</h3>
      <div class="price"><s>${price}</s> <strong>Rp0</strong></div>
      <span class="badge">${L('plan_launch_badge')}</span>
      <ul>${feats.split('·').map((f) => `<li>${esc(f.trim())}</li>`).join('')}</ul>
      ${key === 'free'
        ? `<a class="btn" href="/signup">${L('plan_cta_free')}</a>`
        : `<form method="post" action="/interest"><input type="hidden" name="_csrf" value="${ctx.csrf || ''}"><input type="hidden" name="plan" value="${key}"><input type="email" name="email" required placeholder="${L('f_email')}"><button class="btn ghost" type="submit">${L('plan_cta_interest')}</button></form>`}
    </article>`;
  return `
  <section class="band" id="pricing">
    <h2>${L('pricing_title')}</h2><p class="sub">${L('pricing_sub')}</p>
    <div class="plans">
      ${plan(L('plan_free'), 'Rp0', L('plan_free_f'), 'free')}
      ${plan(L('plan_creator'), 'Rp59.000', L('plan_creator_f'), 'creator')}
      ${plan(L('plan_pro'), 'Rp149.000', L('plan_pro_f'), 'pro')}
    </div>
    <h3>${L('pay_title')}</h3><p class="sub">${L('pay_sub')}</p>
  </section>`;
}

function authPage(ctx, mode, error) {
  const { lang } = ctx;
  const L = (k, v) => t(lang, k, v);
  const isLogin = mode === 'login';
  const body = `
  <section class="authbox">
    <h1>${L(isLogin ? 'login_title' : 'signup_title')}</h1>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="/${mode}">
      <input type="hidden" name="_csrf" value="${ctx.csrf}">
      ${isLogin ? '' : `<label>${L('f_name')}<input type="text" name="name" required maxlength="80"></label>`}
      <label>${L('f_email')}<input type="email" name="email" required></label>
      <label>${L('f_password')}<input type="password" name="password" required minlength="8"></label>
      <button class="btn" type="submit">${L(isLogin ? 'login_btn' : 'signup_btn')}</button>
    </form>
    <p>${L(isLogin ? 'login_no_account' : 'login_have_account')} <a href="/${isLogin ? 'signup' : 'login'}">${L(isLogin ? 'signup_title' : 'login_title')}</a></p>
  </section>`;
  return layout({ ...ctx, title: L(isLogin ? 'login_title' : 'signup_title'), body });
}

async function dashboardPage(ctx) {
  const { lang, user } = ctx;
  const L = (k, v) => t(lang, k, v);
  const projects = await db.all('SELECT * FROM projects WHERE user_id = ? ORDER BY created_at DESC', [user.id]);
  const cards = [];
  for (const p of projects) {
    const n = await db.get('SELECT COUNT(*) AS n, MAX(score) AS top FROM clips WHERE project_id = ?', [p.id]);
    cards.push(`
    <article class="projcard">
      <h3><a href="/projects/${p.id}">${esc(p.title)}</a></h3>
      <p class="muted">${esc(fmtDur(lang, p.duration_seconds))} · ${new Date(p.created_at).toLocaleDateString(lang === 'id' ? 'id-ID' : 'en-US')}</p>
      <span class="status st-${p.status}">${statusText(lang, p.status)}</span>
      ${n && n.n ? `<span class="muted">${L('proj_clips_count', { n: n.n })} · ${L('proj_top_score', { n: Math.round(n.top) })}</span>` : ''}
    </article>`);
  }
  const body = `
  <section class="band">
    <div class="rowhead"><h1>${L('dash_projects')}</h1><a class="btn" href="/projects/new">${L('dash_new_video')}</a></div>
    ${projects.length ? `<div class="projgrid">${cards.join('')}</div>` : `<p class="sub">${L('dash_empty')}</p>`}
  </section>`;
  return layout({ ...ctx, title: L('nav_dashboard'), body });
}

function newProjectPage(ctx, error) {
  const { lang } = ctx;
  const L = (k, v) => t(lang, k, v);
  const body = `
  <section class="band narrow">
    <h1>${L('new_title')}</h1>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <h3>${L('new_upload_tab')}</h3>
    <form id="uploadForm" method="post" action="/projects/new" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="${ctx.csrf}">
      <label>${L('f_title')}<input type="text" name="title" required maxlength="120"></label>
      <label>${L('f_file')}<input type="file" name="video" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm" required></label>
      ${projectOptions(ctx)}
      <button class="btn" type="submit">${L('new_submit')}</button>
    </form>
    <h3>${L('new_link_tab')}</h3>
    <form method="post" action="/projects/new">
      <input type="hidden" name="_csrf" value="${ctx.csrf}">
      <label>${L('f_title')}<input type="text" name="title" required maxlength="120"></label>
      <label>${L('f_url')}<input type="url" name="source_url" required placeholder="https://www.youtube.com/watch?v=…"></label>
      ${projectOptions(ctx)}
      <p class="muted">${L('link_note')}</p>
      <button class="btn" type="submit">${L('new_submit')}</button>
    </form>
    <p class="muted">${L('new_note')}</p>
    <script>
    document.getElementById('uploadForm').addEventListener('submit', async (e) => {
      const fileInput = e.target.querySelector('input[type=file]');
      const file = fileInput.files[0];
      if (!file) return;
      e.preventDefault();
      const btn = e.target.querySelector('button'); btn.disabled = true;
      try {
        const duration = await new Promise((resolve) => {
          const v = document.createElement('video');
          v.preload = 'metadata';
          v.onloadedmetadata = () => { URL.revokeObjectURL(v.src); resolve(isFinite(v.duration) ? v.duration : 0); };
          v.onerror = () => resolve(0);
          v.src = URL.createObjectURL(file);
        });
        const uploadId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
        const CH = 1024 * 1024;
        const n = Math.ceil(file.size / CH);
        for (let i = 0; i < n; i++) {
          btn.textContent = '${t(ctx.lang, 'upload_sending')} ' + Math.round(i / n * 100) + '%';
          const r = await fetch('/api/upload/chunk?upload=' + uploadId + '&idx=' + i, {
            method: 'POST', headers: { 'x-csrf': '${ctx.csrf}' },
            body: file.slice(i * CH, (i + 1) * CH) });
          if (!r.ok) throw new Error('upload failed');
        }
        const fd = new FormData(e.target);
        fd.delete('video');
        fd.set('upload_id', uploadId);
        fd.set('filename', file.name);
        fd.set('duration_seconds', String(duration || 0));
        btn.textContent = '${t(ctx.lang, 'upload_finishing')}';
        const r = await fetch('/projects/new', { method: 'POST', body: new URLSearchParams(fd) });
        if (r.redirected) location.href = r.url; else location.reload();
      } catch (err) { btn.disabled = false; btn.textContent = '${t(ctx.lang, 'new_submit')}'; alert('${t(ctx.lang, 'upload_err')}'); }
    });
    </script>
  </section>`;
  return layout({ ...ctx, title: L('new_title'), body });
}

function projectOptions(ctx) {
  const L = (k, v) => t(ctx.lang, k, v);
  return `
    <label>${L('f_lang')}<select name="language_pref">
      <option value="auto">${L('lang_auto')}</option><option value="id">${L('lang_id')}</option><option value="en">${L('lang_en')}</option>
    </select></label>
    <label>${L('f_clipmode')}<select name="clip_mode">
      <option value="auto">${L('mode_auto')}</option><option value="few">${L('mode_few')}</option><option value="many">${L('mode_many')}</option>
    </select></label>`;
}

const STAGES = ['queued', 'import', 'ingest', 'transcribe', 'score', 'render', 'finalize', 'done'];

async function projectPage(ctx, project, flashError) {
  const { lang, user } = ctx;
  const L = (k, v) => t(lang, k, v);
  const job = await db.get('SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1', [project.id]);
  const minutes = project.duration_seconds ? Math.max(1, Math.ceil(project.duration_seconds / 60)) : 0;
  const left = await quota.balance(user.id);
  let action = '';
  if (project.status === 'draft') {
    action = !minutes
      ? `<p>${L('quota_rule')}</p>
         <form method="post" action="/projects/${project.id}/process"><input type="hidden" name="_csrf" value="${ctx.csrf}"><button class="btn" type="submit">${L('proj_process_btn')}</button></form>`
      : left < minutes
      ? `<p class="error">${L('proj_quota_short')}</p>`
      : `<p>${L('proj_estimate', { min: minutes, left })}</p>
         <form method="post" action="/projects/${project.id}/process"><input type="hidden" name="_csrf" value="${ctx.csrf}"><button class="btn" type="submit">${L('proj_process_btn')}</button></form>`;
  } else if (project.status === 'queued' || project.status === 'processing') {
    const cur = job && job.status === 'finalizing' ? 'finalize' : (job ? job.stage : 'queued');
    const idx = Math.max(0, STAGES.indexOf(cur));
    const durMin = (project.duration_seconds || 60) / 60;
    const etaA = Math.max(2, Math.round(2 + durMin * 1.2));
    const etaB = etaA + 2;
    const startedMs = job ? new Date(job.started_at || job.created_at).getTime() : Date.now();
    action = `<h3>${L('proj_stage')}: <span id="stageNow">${L('stage_' + (STAGES[idx] || 'queued'))}</span></h3>
      <ol class="stages" id="stageList">${STAGES.slice(0, 6).map((st, i) =>
      `<li data-stage="${st}" class="${i < idx ? 'done' : i === idx ? 'current' : ''}">${L('stage_' + st)}</li>`).join('')}</ol>
      <p class="muted">${L('proj_elapsed')}: <strong id="elapsed">0:00</strong> · ${L('proj_eta', { a: etaA, b: etaB })}</p>
      <p class="muted">${L('proj_working_note')}</p>
      <script>
      const STAGES=${JSON.stringify(STAGES)}, LABELS=${JSON.stringify(Object.fromEntries(STAGES.map(st=>[st,L('stage_'+st)])))}, T0=${startedMs};
      const tick=()=>{const s=Math.max(0,Math.floor((Date.now()-T0)/1000));document.getElementById('elapsed').textContent=Math.floor(s/60)+':'+String(s%60).padStart(2,'0');};
      tick(); setInterval(tick,1000);
      setInterval(async()=>{try{const r=await fetch('/api/jobs/${job ? job.id : ''}');const j=await r.json();
        if(j.status==='done'||j.status==='failed'){location.reload();return;}
        const cur=j.status==='finalizing'?'finalize':j.stage; const idx=Math.max(0,STAGES.indexOf(cur));
        document.getElementById('stageNow').textContent=LABELS[cur]||cur;
        document.querySelectorAll('#stageList li').forEach((li,i)=>{li.className=i<idx?'done':i===idx?'current':'';});
      }catch(e){}},4000);
      </script>`;
  } else if (project.status === 'failed') {
    action = `<p class="error">${esc(friendlyError(lang, job && job.error))}</p>
      <form method="post" action="/projects/${project.id}/process"><input type="hidden" name="_csrf" value="${ctx.csrf}"><button class="btn" type="submit">${L('proj_retry')}</button></form>`;
  } else if (project.status === 'done') {
    action = `<p><a class="btn" href="/projects/${project.id}/clips">${L('proj_view_clips')}</a></p>`;
  }
  const body = `
  <section class="band narrow">
    <h1>${esc(project.title)}</h1>
    <p class="muted">${L('proj_duration')}: ${esc(fmtDur(lang, project.duration_seconds))} · <span class="status st-${project.status}">${statusText(lang, project.status)}</span></p>
    ${flashError ? `<p class="error">${esc(flashError)}</p>` : ''}
    ${action}
    <p><a href="/dashboard">← ${L('nav_dashboard')}</a></p>
  </section>`;
  return layout({ ...ctx, title: project.title, body });
}

async function clipsPage(ctx, project) {
  const { lang } = ctx;
  const L = (k, v) => t(lang, k, v);
  const clips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY score DESC', [project.id]);
  for (const c of clips) {
    try {
      c.size = c.file_size || (String(c.file_path).startsWith('blob:')
        ? await blobs.totalSize(c.file_path.slice(5))
        : fs.statSync(c.file_path).size);
    } catch { c.size = 0; }
  }
  const body = `
  <section class="band">
    <h1>${L('clips_title')} — ${esc(project.title)}</h1>
    <p class="sub">${L('clips_sub')}</p>
    <div class="clipgrid">${clips.map((c) => `
      <article class="clipcard">
        <video controls preload="metadata" src="/media/clip/${c.id}"></video>
        <div class="clipmeta">${scoreBadge(lang, c.score)}<span class="muted">${L('clip_duration')}: ${esc(fmtDur(lang, c.duration_s))} · ${L('clip_range')}: ${esc(fmtDur(lang, c.start_s))}–${esc(fmtDur(lang, c.end_s))}</span></div>
        <p class="hookline">“${esc(c.hook_line)}”</p>
        <p class="reason">${esc(lang === 'id' ? (c.reason_id || c.reason) : (c.reason_en || c.reason))}</p>
        <a class="btn" href="/clips/${c.id}/download">${L('clip_download_mp4')}${c.size ? ' · ' + fmtSize(c.size) : ''}</a>
      </article>`).join('')}
    </div>
    <p><a href="/projects/${project.id}">← ${esc(project.title)}</a></p>
  </section>`;
  return layout({ ...ctx, title: L('clips_title'), body });
}

function accountPage(ctx, error) {
  const { lang, user } = ctx;
  const L = (k, v) => t(lang, k, v);
  const body = `
  <section class="band narrow">
    <h1>${L('account_title')}</h1>
    <p class="sub">${esc(user.name)} · ${esc(user.email)}</p>
    <h3>${L('account_delete_t')}</h3>
    <p>${L('account_delete_note')}</p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="/account/delete" onsubmit="return confirm('${L('account_delete_note')}')">
      <input type="hidden" name="_csrf" value="${ctx.csrf}">
      <label>${L('account_delete_pw')}<input type="password" name="password" required></label>
      <button class="btn danger" type="submit">${L('account_delete_btn')}</button>
    </form>
  </section>`;
  return layout({ ...ctx, title: L('account_title'), body });
}

async function quotaPage(ctx) {
  const { lang, user } = ctx;
  const L = (k, v) => t(lang, k, v);
  const period = quota.periodKey();
  const rows = await quota.ledger(user.id, period);
  const used = await quota.usedThisPeriod(user.id, period);
  const left = await quota.balance(user.id, period);
  const body = `
  <section class="band narrow">
    <h1>${L('quota_title')}</h1>
    <p class="sub">${L('quota_rule')}</p>
    <div class="quotasum">
      <div><strong>${used} ${L('min')}</strong><span>${L('quota_used')}</span></div>
      <div><strong>${left} ${L('min')}</strong><span>${L('quota_left')}</span></div>
      <div><strong>${esc(period)}</strong><span>${L('quota_period')}</span></div>
    </div>
    <h3>${L('quota_ledger')}</h3>
    ${rows.length ? `<table class="ledger"><tbody>${rows.map((r) => `
      <tr><td>${new Date(r.created_at).toLocaleString(lang === 'id' ? 'id-ID' : 'en-US')}</td>
      <td>${L('kind_' + r.kind)}</td><td class="${r.minutes < 0 ? 'neg' : 'pos'}">${r.minutes > 0 ? '+' : ''}${r.minutes} ${L('min')}</td></tr>`).join('')}</tbody></table>`
      : `<p class="muted">${L('quota_empty')}</p>`}
  </section>`;
  return layout({ ...ctx, title: L('quota_title'), body });
}

async function hooksPage(ctx, result) {
  const { lang, user } = ctx;
  const L = (k, v) => t(lang, k, v);
  const history = await db.all('SELECT * FROM hook_analyses WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', [user.id]);
  const body = `
  <section class="band narrow">
    <h1>${L('hooks_title')}</h1>
    <p class="sub">${L('hooks_sub')}</p>
    <form method="post" action="/hooks">
      <input type="hidden" name="_csrf" value="${ctx.csrf}">
      <label><textarea name="text" rows="3" required maxlength="500" placeholder="${L('hooks_ph')}">${result ? esc(result.text) : ''}</textarea></label>
      <button class="btn" type="submit">${L('hooks_btn')}</button>
    </form>
    ${result ? `<div class="hookresult">${scoreBadge(lang, result.score)}
      <ul>${result.tips.map((tip) => `<li>${L(tip)}</li>`).join('')}</ul></div>` : ''}
    ${history.length ? `<h3>${L('hooks_history')}</h3><ul class="history">${history.map((h) => `<li><strong>${h.score}</strong> — ${esc(h.text)}</li>`).join('')}</ul>` : ''}
  </section>`;
  return layout({ ...ctx, title: L('hooks_title'), body });
}

/* ------------------------------ server ------------------------------- */
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  req.cookies = parseCookies(req);
  const session = await auth.getSessionUser(req);
  const user = session ? session.user : null;

  // Language: ?lang= wins and persists (cookie + account preference).
  let forcedLang = null;
  if (pathname === '/id') forcedLang = 'id';
  const qLang = url.searchParams.get('lang');
  if (qLang && ['id', 'en'].includes(qLang)) forcedLang = qLang;
  const lang = forcedLang || resolveLang(req, user);
  if (forcedLang) {
    res.setHeader('Set-Cookie', `hf_lang=${forcedLang}; Path=/; Max-Age=31536000; SameSite=Lax`);
    if (user && user.lang !== forcedLang) { user.lang = forcedLang; db.run('UPDATE users SET lang=? WHERE id=?', [forcedLang, user.id]).catch(() => {}); }
  }

  const ctx = { lang, user, csrf: session ? session.csrf : 'anon' };
  if (user) {
    await quota.ensureAllowance(user.id);
    ctx.quotaLeft = await quota.balance(user.id);
    ctx.quotaTotal = quota.FREE_MINUTES;
  }
  const sendHtml = (html, code = 200) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); };
  const redirect = (to) => { res.writeHead(303, { Location: to }); res.end(); };
  const checkCsrf = (fields) => user && fields._csrf && fields._csrf === ctx.csrf;


  /* Daytona worker callbacks (job-token auth, no session) */
  if (pathname.startsWith('/api/worker/')) {
    const jobId = url.searchParams.get('job') || '';
    if (!await daytona.verifyToken(jobId, req.headers['x-job-token'])) {
      res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad token"}');
    }
    const job = await db.get('SELECT * FROM jobs WHERE id = ?', [jobId]);
    if (!job) { res.writeHead(404); return res.end('{}'); }
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [job.project_id]);
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && pathname === '/api/worker/input') {
      const idx = parseInt(url.searchParams.get('idx') || '0', 10);
      const ref = String(project.source_path || '').replace(/^blob:/, '');
      const chunk = await blobs.getChunk(ref, idx);
      if (!chunk) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': chunk.length });
      return res.end(chunk);
    }
    if (req.method === 'POST' && pathname === '/api/worker/clip-chunk') {
      const clip = String(url.searchParams.get('clip') || '').replace(/[^\w-]/g, '');
      const idx = parseInt(url.searchParams.get('idx') || '0', 10);
      const buf = await readRaw(req, 3 * 1024 * 1024);
      await blobs.putChunk(jobId + ':' + clip, idx, buf);
      return json(200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/worker/stage') {
      const fields = JSON.parse((await readRaw(req, 65536)).toString('utf8') || '{}');
      if (['ingest','transcribe','score','render'].includes(fields.stage)) {
        await db.run('UPDATE jobs SET stage=? WHERE id=?', [fields.stage, jobId]);
      }
      return json(200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/worker/fail') {
      const fields = JSON.parse((await readRaw(req, 65536)).toString('utf8') || '{}');
      if (job.status !== 'done' && job.status !== 'failed') {
        await runner.failJob(job, project, String(fields.error || 'Processing failed in the clip engine.').slice(0, 500));
      }
      await daytona.deleteSandboxForJob(jobId);
      return json(200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/worker/done') {
      const fields = JSON.parse((await readRaw(req, 1048576)).toString('utf8') || '{}');
      const clips = Array.isArray(fields.clips) ? fields.clips : [];
      if (!clips.length) return json(400, { error: 'no clips' });
      if (job.status !== 'done') {
        for (const c of clips) {
          const firstSentence = String(c.text || '').split(/(?<=[.!?])\s/)[0] || '';
          const title = String(c.text || '').trim().split(/\s+/).slice(0, 8).join(' ');
          await db.run(
            `INSERT INTO clips (id, job_id, project_id, user_id, rank, score, reason, hook_line, title,
               start_s, end_s, duration_s, components, file_path, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [crypto.randomUUID(), jobId, project.id, job.user_id, c.rank || 0, c.score || 0,
             c.reason || '', firstSentence.slice(0, 200), title, c.start || 0, c.end || 0,
             c.duration || (c.end - c.start) || 0, JSON.stringify(c.components || {}),
             'blob:' + jobId + ':' + String(c.key).replace(/[^\w-]/g, ''), new Date().toISOString()]);
        }
        await db.run("UPDATE jobs SET status='done', stage='done', finished_at=? WHERE id=?",
          [new Date().toISOString(), jobId]);
        await db.run("UPDATE projects SET status='done' WHERE id=?", [project.id]);
        // Input chunks no longer needed once clips exist.
        await blobs.deleteRef(String(project.source_path || '').replace(/^blob:/, ''));
      }
      await daytona.deleteSandboxForJob(jobId);
      return json(200, { ok: true });
    }
    res.writeHead(404); return res.end('{}');
  }

  /* public */
  if (req.method === 'GET' && (pathname === '/' || pathname === '/id')) return sendHtml(landingPage(ctx));
  if (req.method === 'GET' && pathname === '/pricing') return sendHtml(layout({ ...ctx, title: t(lang, 'pricing_title'), body: pricingSection(ctx) }));
  if (req.method === 'GET' && pathname === '/privacy') return sendHtml(layout({ ...ctx, title: legal.PRIVACY[lang].title, body: legal.legalPageBody(lang, legal.PRIVACY) }));
  if (req.method === 'GET' && pathname === '/terms') return sendHtml(layout({ ...ctx, title: legal.TERMS[lang].title, body: legal.legalPageBody(lang, legal.TERMS) }));
  if (req.method === 'GET' && pathname === '/style.css') return sendFile(req, res, path.join(WEB, 'public', 'style.css'));
  if (req.method === 'GET' && pathname.startsWith('/public/')) {
    const f = path.join(WEB, pathname);
    if (!f.startsWith(path.join(WEB, 'public'))) { res.writeHead(403); return res.end(); }
    return sendFile(req, res, f);
  }
  if (req.method === 'GET' && pathname.startsWith('/demo/')) {
    const name = path.basename(pathname);
    const clip = DEMO_CLIPS.find((c) => c.file === name);
    if (!clip) { res.writeHead(404); return res.end('not found'); }
    if (clip.embedded) {
      const buf = demoClips.getClip(name);
      const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (range) {
        const start = range[1] ? parseInt(range[1], 10) : 0;
        const end = range[2] ? Math.min(parseInt(range[2], 10), buf.length - 1) : buf.length - 1;
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1,
          'Cache-Control': 'public, max-age=86400' });
        return res.end(buf.subarray(start, end + 1));
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
        'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }
    return sendFile(req, res, path.join(DEMO_DIR, name));
  }
  if (req.method === 'POST' && pathname === '/interest') {
    const fields = await readUrlencoded(req);
    if (fields.email && /.+@.+\..+/.test(fields.email) && ['creator', 'pro'].includes(fields.plan)) {
      await db.run('INSERT INTO plan_interest (id, email, plan, created_at) VALUES (?,?,?,?)',
        [crypto.randomUUID(), fields.email, fields.plan, new Date().toISOString()]);
    }
    return sendHtml(layout({ ...ctx, title: t(lang, 'pricing_title'), body: `<section class="band narrow"><p class="sub">${t(lang, 'interest_ok')}</p><p><a href="/">←</a></p></section>` }));
  }

  /* auth */
  if (req.method === 'GET' && (pathname === '/login' || pathname === '/signup')) {
    if (user) return redirect('/dashboard');
    return sendHtml(authPage(ctx, pathname.slice(1)));
  }
  if (req.method === 'POST' && (pathname === '/login' || pathname === '/signup')) {
    const fields = await readUrlencoded(req);
    const email = String(fields.email || '').trim().toLowerCase();
    const password = String(fields.password || '');
    if (pathname === '/signup') {
      const name = String(fields.name || '').trim();
      if (!/.+@.+\..+/.test(email) || password.length < 8 || !name) return sendHtml(authPage(ctx, 'signup', t(lang, 'auth_err_invalid')));
      if (await db.get('SELECT id FROM users WHERE email = ?', [email])) return sendHtml(authPage(ctx, 'signup', t(lang, 'auth_err_email_taken')));
      const id = crypto.randomUUID();
      await db.run('INSERT INTO users (id, email, name, password_hash, lang, created_at) VALUES (?,?,?,?,?,?)',
        [id, email, name, auth.hashPassword(password), lang, new Date().toISOString()]);
      const s = await auth.createSession(id);
      res.setHeader('Set-Cookie', `hf_session=${s.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
      return redirect('/projects/new');
    }
    const found = await db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!found || !auth.verifyPassword(password, found.password_hash)) return sendHtml(authPage(ctx, 'login', t(lang, 'auth_err_generic')));
    const s = await auth.createSession(found.id);
    res.setHeader('Set-Cookie', `hf_session=${s.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
    return redirect('/dashboard');
  }
  if (req.method === 'POST' && pathname === '/logout') {
    await auth.destroySession(req);
    res.setHeader('Set-Cookie', 'hf_session=; Path=/; HttpOnly; Max-Age=0');
    return redirect('/');
  }

  /* everything below requires login */
  if (!user) return redirect('/login');

  if (req.method === 'GET' && pathname === '/dashboard') return sendHtml(await dashboardPage(ctx));
  if (req.method === 'GET' && pathname === '/quota') return sendHtml(await quotaPage(ctx));
  if (req.method === 'GET' && pathname === '/account') return sendHtml(accountPage(ctx));
  if (req.method === 'POST' && pathname === '/account/delete') {
    const fields = await readUrlencoded(req);
    if (!checkCsrf(fields)) { res.writeHead(403); return res.end('csrf'); }
    if (!auth.verifyPassword(String(fields.password || ''), user.password_hash)) {
      return sendHtml(accountPage(ctx, t(lang, 'account_delete_err')));
    }
    const myJobs = await db.all('SELECT id FROM jobs WHERE user_id = ?', [user.id]);
    for (const j of myJobs) await daytona.deleteSandboxForJob(j.id).catch(() => {});
    const myClips = await db.all('SELECT file_path FROM clips WHERE user_id = ?', [user.id]);
    for (const c of myClips) {
      if (String(c.file_path).startsWith('blob:')) await blobs.deleteRef(c.file_path.slice(5));
    }
    const myProjects = await db.all('SELECT source_path FROM projects WHERE user_id = ?', [user.id]);
    for (const p of myProjects) {
      if (String(p.source_path || '').startsWith('blob:')) await blobs.deleteRef(p.source_path.slice(5));
    }
    await db.run("DELETE FROM blob_chunks WHERE ref_id LIKE ?", [user.id + ':%']);
    for (const j of myJobs) await db.run('DELETE FROM job_worker WHERE job_id = ?', [j.id]);
    await db.run('DELETE FROM clips WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM jobs WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM projects WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM quota_ledger WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM hook_analyses WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    await db.run('DELETE FROM users WHERE id = ?', [user.id]);
    res.setHeader('Set-Cookie', 'hf_session=; Path=/; HttpOnly; Max-Age=0');
    return redirect('/');
  }
  if (req.method === 'GET' && pathname === '/hooks') return sendHtml(await hooksPage(ctx, null));
  if (req.method === 'POST' && pathname === '/hooks') {
    const fields = await readUrlencoded(req);
    if (!checkCsrf(fields)) { res.writeHead(403); return res.end('csrf'); }
    const text = String(fields.text || '').trim().slice(0, 500);
    const result = analyzeHook(text);
    if (text) await db.run('INSERT INTO hook_analyses (id, user_id, text, score, created_at) VALUES (?,?,?,?,?)',
      [crypto.randomUUID(), user.id, text, result.score, new Date().toISOString()]);
    return sendHtml(await hooksPage(ctx, { text, ...result }));
  }

  if (req.method === 'POST' && pathname === '/api/upload/chunk') {
    if (req.headers['x-csrf'] !== ctx.csrf) { res.writeHead(403); return res.end('csrf'); }
    const uploadId = String(url.searchParams.get('upload') || '').replace(/[^\w-]/g, '');
    const idx = parseInt(url.searchParams.get('idx') || '-1', 10);
    if (!uploadId || idx < 0 || idx > 200) { res.writeHead(400); return res.end('bad chunk'); }
    const buf = await readRaw(req, 3 * 1024 * 1024);
    await blobs.putChunk(user.id + ':' + uploadId, idx, buf);
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
  }

  if (req.method === 'GET' && pathname === '/projects/new') return sendHtml(newProjectPage(ctx));
  if (req.method === 'POST' && pathname === '/projects/new') {
    let fields = {}, file = null;
    if ((req.headers['content-type'] || '').includes('multipart/form-data')) {
      const parsed = await parseMultipart(req, UPLOAD_DIR);
      fields = parsed.fields; file = parsed.files.video || null;
      if (!fields._csrf || fields._csrf !== ctx.csrf) { res.writeHead(403); return res.end('csrf'); }
    } else {
      fields = await readUrlencoded(req);
      if (!checkCsrf(fields)) { res.writeHead(403); return res.end('csrf'); }
    }
    const title = String(fields.title || '').trim().slice(0, 120);
    const language_pref = ['auto', 'id', 'en'].includes(fields.language_pref) ? fields.language_pref : 'auto';
    const clip_mode = ['auto', 'few', 'many'].includes(fields.clip_mode) ? fields.clip_mode : 'auto';
    if (!title) return sendHtml(newProjectPage(ctx, t(lang, 'err_generic')));
    const id = crypto.randomUUID();
    if (fields.upload_id) {
      const uploadId = String(fields.upload_id).replace(/[^\w-]/g, '');
      const filename = String(fields.filename || 'video.mp4');
      const duration = parseFloat(fields.duration_seconds) || null;
      if (!/\.(mp4|mov|webm)$/i.test(filename) || !(await blobs.chunkCount(user.id + ':' + uploadId))) {
        return sendHtml(newProjectPage(ctx, t(lang, 'err_file')));
      }
      await db.run(`INSERT INTO projects (id, user_id, title, source_type, source_path, source_url, duration_seconds, language_pref, clip_mode, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,'draft',?)`,
        [id, user.id, title, 'upload', 'blob:' + user.id + ':' + uploadId, null, duration, language_pref, clip_mode, new Date().toISOString()]);
    } else if (file) {
      if (!/\.(mp4|mov|webm)$/i.test(file.filename) || file.size === 0) {
        fs.unlink(file.path, () => {});
        return sendHtml(newProjectPage(ctx, t(lang, 'err_file')));
      }
      const duration = await runner.probeDuration(file.path);
      if (duration == null && !process.env.VERCEL) {
        fs.unlink(file.path, () => {});
        return sendHtml(newProjectPage(ctx, t(lang, 'err_file')));
      }
      await db.run(`INSERT INTO projects (id, user_id, title, source_type, source_path, source_url, duration_seconds, language_pref, clip_mode, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,'draft',?)`,
        [id, user.id, title, 'upload', file.path, null, duration, language_pref, clip_mode, new Date().toISOString()]);
    } else if (fields.source_url && /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(String(fields.source_url))) {
      await db.run(`INSERT INTO projects (id, user_id, title, source_type, source_path, source_url, duration_seconds, language_pref, clip_mode, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,'draft',?)`,
        [id, user.id, title, 'link', null, String(fields.source_url), null, language_pref, clip_mode, new Date().toISOString()]);
    } else {
      return sendHtml(newProjectPage(ctx, t(lang, 'err_file')));
    }
    return redirect('/projects/' + id);
  }

  const projMatch = /^\/projects\/([\w-]+)(\/clips)?$/.exec(pathname);
  if (projMatch) {
    const project = await db.get('SELECT * FROM projects WHERE id = ? AND user_id = ?', [projMatch[1], user.id]);
    if (!project) { res.writeHead(404); return res.end(t(lang, 'err_404')); }
    if (req.method === 'GET' && projMatch[2]) {
      if (project.status !== 'done') return redirect('/projects/' + project.id);
      return sendHtml(await clipsPage(ctx, project));
    }
    if (req.method === 'GET') return sendHtml(await projectPage(ctx, project));
  }

  const processMatch = /^\/projects\/([\w-]+)\/process$/.exec(pathname);
  if (req.method === 'POST' && processMatch) {
    const fields = await readUrlencoded(req);
    if (!checkCsrf(fields)) { res.writeHead(403); return res.end('csrf'); }
    const project = await db.get('SELECT * FROM projects WHERE id = ? AND user_id = ?', [processMatch[1], user.id]);
    if (!project) { res.writeHead(404); return res.end('not found'); }
    if (project.status === 'draft' || project.status === 'failed') {
      // Uploads always have a probed duration. Link projects have none yet:
      // they are charged by actual duration inside the runner after download.
      const minutes = project.duration_seconds ? Math.max(1, Math.ceil(project.duration_seconds / 60)) : 0;
      const jobId = crypto.randomUUID();
      await db.run(`INSERT INTO jobs (id, project_id, user_id, status, stage, quota_minutes, created_at)
        VALUES (?,?,?,'queued','queued',?,?)`, [jobId, project.id, user.id, minutes, new Date().toISOString()]);
      const charged = minutes === 0 || await quota.charge(user.id, jobId, minutes);
      if (!charged) {
        await db.run('DELETE FROM jobs WHERE id = ?', [jobId]);
        return sendHtml(await projectPage(ctx, project, t(lang, 'err_quota')));
      }
      await db.run("UPDATE projects SET status='queued' WHERE id=?", [project.id]);
      await runner.enqueue(jobId);
    }
    return redirect('/projects/' + project.id);
  }

  if (req.method === 'GET' && pathname === '/api/yt-diag') {
    const ytimport = require('./src/ytimport');
    try {
      const got = await ytimport.resolve('https://www.youtube.com/watch?v=' + String(url.searchParams.get('v') || ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, via: got.via, duration: got.duration, height: got.height, log: got.log }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message, log: e.log || [] }));
    }
  }
  const jobMatch = /^\/api\/jobs\/([\w-]+)$/.exec(pathname);
  if (req.method === 'GET' && jobMatch) {
    let job = await db.get('SELECT * FROM jobs WHERE id = ? AND user_id = ?', [jobMatch[1], user.id]);
    if (job && ['queued','running','finalizing'].includes(job.status)) {
      await daytona.pollJob(job).catch(() => {});
      job = await db.get('SELECT status, stage, started_at, created_at FROM jobs WHERE id = ? AND user_id = ?', [jobMatch[1], user.id]);
    }
    if (job) job.elapsed_s = Math.max(0, Math.floor((Date.now() - new Date(job.started_at || job.created_at).getTime()) / 1000));
    res.writeHead(job ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(job || {}));
  }

  const mediaMatch = /^\/media\/clip\/([\w-]+)$/.exec(pathname);
  const dlMatch = /^\/clips\/([\w-]+)\/download$/.exec(pathname);
  if (req.method === 'GET' && (mediaMatch || dlMatch)) {
    const clip = await db.get('SELECT * FROM clips WHERE id = ? AND user_id = ?', [(mediaMatch || dlMatch)[1], user.id]);
    if (!clip) { res.writeHead(404); return res.end('not found'); }
    if (String(clip.file_path).startsWith('blob:')) {
      const ref = clip.file_path.slice(5);
      const n = await blobs.chunkCount(ref);
      if (!n) { res.writeHead(404); return res.end('not found'); }
      const headers = { 'Content-Type': 'video/mp4' };
      if (clip.file_size) headers['Content-Length'] = clip.file_size;
      if (dlMatch) headers['Content-Disposition'] = 'attachment; filename="hookforge-clip.mp4"';
      res.writeHead(200, headers);
      for (let i = 0; i < n; i++) { const c = await blobs.getChunk(ref, i); if (c) res.write(c); }
      return res.end();
    }
    return sendFile(req, res, clip.file_path, dlMatch ? path.basename(clip.file_path) : null);
  }

  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(layout({ ...ctx, title: '404', body: `<section class="band narrow"><h1>404</h1><p>${t(lang, 'err_404')}</p></section>` }));
}

let initPromise = null;
function ensureInit() {
  if (!initPromise) initPromise = (async () => { await db.init(); if (!process.env.VERCEL) await runner.recover(); })();
  return initPromise;
}
async function handler(req, res) {
  await ensureInit();
  return handle(req, res);
}
if (require.main === module) {
  ensureInit().then(() => {
    const server = http.createServer((req, res) => {
      handler(req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal error');
      });
    });
    server.listen(PORT, () => console.log(`[hookforge-web] listening on http://localhost:${PORT}`));
  });
}
module.exports = { handler };
