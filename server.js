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
const { analyzeHook } = require('./src/hookscore');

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
        <video controls preload="metadata" src="/demo/${esc(c.file)}"></video>
        <div class="clipmeta">${scoreBadge(lang, c.score)}<span class="muted">${esc(fmtDur(lang, c.duration))}</span></div>
        <p class="hookline">“${esc(c.text)}”</p>
        <p class="reason">${esc(c.reason)}</p>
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
    <form method="post" action="/projects/new" enctype="multipart/form-data">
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
      <button class="btn" type="submit">${L('new_submit')}</button>
    </form>
    <p class="muted">${L('new_note')}</p>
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

const STAGES = ['queued', 'ingest', 'transcribe', 'score', 'render', 'done'];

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
    const cur = job ? job.stage : 'queued';
    const idx = Math.max(0, STAGES.indexOf(cur));
    action = `<h3>${L('proj_stage')}</h3><ol class="stages">${STAGES.slice(0, 5).map((s, i) =>
      `<li class="${i < idx ? 'done' : i === idx ? 'current' : ''}">${L('stage_' + s)}</li>`).join('')}</ol>
      <p class="muted">${L('proj_working_note')}</p>
      <script>setInterval(async()=>{try{const r=await fetch('/api/jobs/${job ? job.id : ''}');const j=await r.json();if(j.status==='done'||j.status==='failed')location.reload();}catch(e){}},5000);</script>`;
  } else if (project.status === 'failed') {
    action = `<p class="error">${esc(job && job.error ? job.error : '')}</p><p>${L('proj_failed_note')}</p>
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
  const body = `
  <section class="band">
    <h1>${L('clips_title')} — ${esc(project.title)}</h1>
    <p class="sub">${L('clips_sub')}</p>
    <div class="clipgrid">${clips.map((c) => `
      <article class="clipcard">
        <video controls preload="metadata" src="/media/clip/${c.id}"></video>
        <div class="clipmeta">${scoreBadge(lang, c.score)}<span class="muted">${L('clip_duration')}: ${esc(fmtDur(lang, c.duration_s))} · ${L('clip_range')}: ${esc(fmtDur(lang, c.start_s))}–${esc(fmtDur(lang, c.end_s))}</span></div>
        <p class="hookline">“${esc(c.hook_line)}”</p>
        <p class="reason">${esc(c.reason)}</p>
        <a class="btn ghost" href="/clips/${c.id}/download">${L('clip_download')}</a>
      </article>`).join('')}
    </div>
    <p><a href="/projects/${project.id}">← ${esc(project.title)}</a></p>
  </section>`;
  return layout({ ...ctx, title: L('clips_title'), body });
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

  /* public */
  if (req.method === 'GET' && (pathname === '/' || pathname === '/id')) return sendHtml(landingPage(ctx));
  if (req.method === 'GET' && pathname === '/pricing') return sendHtml(layout({ ...ctx, title: t(lang, 'pricing_title'), body: pricingSection(ctx) }));
  if (req.method === 'GET' && pathname === '/style.css') return sendFile(req, res, path.join(WEB, 'public', 'style.css'));
  if (req.method === 'GET' && pathname.startsWith('/public/')) {
    const f = path.join(WEB, pathname);
    if (!f.startsWith(path.join(WEB, 'public'))) { res.writeHead(403); return res.end(); }
    return sendFile(req, res, f);
  }
  if (req.method === 'GET' && pathname.startsWith('/demo/')) {
    const name = path.basename(pathname);
    if (!DEMO_CLIPS.some((c) => c.file === name)) { res.writeHead(404); return res.end('not found'); }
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
    if (file) {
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

  const jobMatch = /^\/api\/jobs\/([\w-]+)$/.exec(pathname);
  if (req.method === 'GET' && jobMatch) {
    const job = await db.get('SELECT status, stage FROM jobs WHERE id = ? AND user_id = ?', [jobMatch[1], user.id]);
    res.writeHead(job ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(job || {}));
  }

  const mediaMatch = /^\/media\/clip\/([\w-]+)$/.exec(pathname);
  const dlMatch = /^\/clips\/([\w-]+)\/download$/.exec(pathname);
  if (req.method === 'GET' && (mediaMatch || dlMatch)) {
    const clip = await db.get('SELECT * FROM clips WHERE id = ? AND user_id = ?', [(mediaMatch || dlMatch)[1], user.id]);
    if (!clip) { res.writeHead(404); return res.end('not found'); }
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
