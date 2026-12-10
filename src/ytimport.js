'use strict';
/* YouTube link import, driven from the web (Vercel) side because the
 * Daytona Tier 1 sandbox cannot reach youtube.com (egress allowlist,
 * proven live 9/12). Resolution tries, in order: YouTube innertube
 * player clients, public Cobalt instances, public Invidious instances
 * with API enabled, public Piped instances. The file is streamed in
 * 2MB chunks into Neon blob storage with Range resume across polls,
 * so a 60s serverless cap never loses progress. Users may only import
 * videos they own or are licensed to use (stated in the UI). */
const db = require('./db');
const blobs = require('./blobs');
const quota = require('./quota');
const crypto = require('crypto');
const { getDispatcher } = require('./agent');

const MAX_MINUTES = parseInt(process.env.HF_IMPORT_MAX_MIN || '30', 10);
const MAX_BYTES = 220 * 1024 * 1024;
const CH = 2 * 1024 * 1024;

function videoId(url) {
  const m = String(url || '').match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([\w-]{11})/);
  return m ? m[1] : null;
}

/* YT_COOKIES may be a raw Cookie header OR a Netscape cookies.txt export
 * (what the "Get cookies.txt" browser extension copies: tab-separated
 * domain/flag/path/secure/expiry/name/value lines). A Netscape blob sent
 * raw as a header is invalid (tabs/newlines) and fetch throws, so parse
 * it into a proper Cookie header. Values are never logged. */
let cookieCache;
function accountCookies() {
  if (cookieCache !== undefined) return cookieCache;
  const raw = process.env.YT_COOKIES || '';
  if (!raw.trim()) return (cookieCache = null);
  let pairs = [];
  let format = 'raw';
  if (/\t/.test(raw) || /\n/.test(raw.trim())) {
    format = 'netscape';
    for (let line of raw.split(/\r?\n/)) {
      line = line.trim();
      if (!line) continue;
      if (line.startsWith('#HttpOnly_')) line = line.slice(10);
      else if (line.startsWith('#')) continue;
      const f = line.split('\t');
      if (f.length >= 7 && f[5]) pairs.push([f[5].trim(), f.slice(6).join('\t').trim()]);
    }
  } else {
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) pairs.push([part.slice(0, i).trim(), part.slice(i + 1).trim()]);
    }
  }
  pairs = pairs.filter(([n, v]) => n && v && !/[\s;]/.test(n));
  if (!pairs.length) return (cookieCache = { header: null, format, count: 0, sapisid: null });
  const sap = pairs.find(([n]) => n === 'SAPISID');
  cookieCache = {
    header: pairs.map(([n, v]) => n + '=' + v).join('; '),
    format, count: pairs.length, sapisid: sap ? sap[1] : null,
  };
  return cookieCache;
}
function cookieAuthHeaders() {
  const c = accountCookies();
  if (!c || !c.header) return {};
  const h = { Cookie: c.header };
  if (c.sapisid) {
    const ts = Math.floor(Date.now() / 1000);
    const hash = crypto.createHash('sha1').update(ts + ' ' + c.sapisid + ' https://www.youtube.com').digest('hex');
    h.Authorization = 'SAPISIDHASH ' + ts + '_' + hash;
    h['X-Origin'] = 'https://www.youtube.com';
  }
  return h;
}

async function fetchJson(url, opts, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 12000);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text: text.slice(0, 300) };
  } finally { clearTimeout(t); }
}


/* ---- strategy 0: PO Token + VISIONOS/ANDROID_VR (proven 10/12) ---- */
const POT_CLIENTS = [
  { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
    osName: 'visionOS', osVersion: '26.5.23O471', cn: 101,
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' },
  { clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3',
    androidSdkVersion: 32, osName: 'Android', osVersion: '12L', cn: 28,
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' },
];
async function viaPot(id, log) {
  const { mintPoToken } = require('./pot');
  const acct = accountCookies();
  // Attempt matrix: POT alone works from some IPs; flagged IPs need the
  // throwaway-account session too. Cookie+SAPISIDHASH 400s on VISIONOS,
  // so auth headers only go to WEB-family clients.
  const attempts = [
    { name: 'pot-only', pageCookies: null, playerCookies: 'session', auth: false, clients: POT_CLIENTS },
    ...(acct && acct.header ? [
      { name: 'pot+acct', pageCookies: acct.header, playerCookies: acct.header, auth: false, clients: POT_CLIENTS },
      { name: 'pot+acct+auth-web', pageCookies: acct.header, playerCookies: acct.header, auth: true,
        clients: [{ clientName: 'WEB', clientVersion: '2.20251209.01.00', cn: 1,
          ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' },
          { clientName: 'MWEB', clientVersion: '2.20251209.01.00', cn: 2,
          ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' }] },
    ] : []),
  ];
  for (const att of attempts) {
    /* visitorData from youtubei.googleapis.com (the host that passes
     * from sandbox/VM egress; www player gets LOGIN_REQUIRED from
     * datacenter IPs). Mint + spend both happen here on the web side,
     * so the token binding matches this egress. */
    let vd = '';
    try {
      const vr = await fetchJson('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST', dispatcher: getDispatcher(),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0',
          ...(att.pageCookies ? { Cookie: att.pageCookies } : {}) },
        body: JSON.stringify({ context: { client: { clientName: 'WEB',
          clientVersion: '2.20260817.01.00', hl: 'en', gl: 'US' } }, videoId: id }),
      }, 15000);
      vd = ((vr.json || {}).responseContext || {}).visitorData || '';
    } catch (e) { log.push(att.name + ' vd: ' + e.message); }
    const sessionCookies = '';
    if (!vd) { log.push(att.name + ': no visitorData'); continue; }
    let poToken;
    try { poToken = await mintPoToken(vd); } catch (e) { log.push(att.name + ' mint: ' + e.message); continue; }
    log.push(att.name + ': minted len=' + poToken.length);
    for (const c of att.clients) {
      const { ua, cn, ...client } = c;
      try {
        const headers = { 'Content-Type': 'application/json', 'User-Agent': ua,
          'X-YouTube-Client-Name': String(cn), 'X-YouTube-Client-Version': c.clientVersion,
          'X-Goog-Visitor-Id': vd,
          Cookie: att.playerCookies === 'session' ? sessionCookies : att.playerCookies };
        if (att.auth) Object.assign(headers, cookieAuthHeaders());
        const r = await fetchJson('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST', headers, dispatcher: getDispatcher(),
          body: JSON.stringify({
            context: { client: { ...client, userAgent: ua, hl: 'en', gl: 'US', visitorData: vd } },
            videoId: id,
            serviceIntegrityDimensions: { poToken },
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
          }),
        }, 20000);
        const d = r.json || {};
        const status = d.playabilityStatus && d.playabilityStatus.status;
        const sd = d.streamingData || {};
        const muxed = (sd.formats || []).filter(f => f.url);
        const adaptive = (sd.adaptiveFormats || []).filter(f => f.url);
        log.push(`${att.name} ${c.clientName}: ${r.status} ${status || ''} muxed=${muxed.length} adaptive=${adaptive.length}`);
        if (status !== 'OK') continue;
        const dur = Number((d.videoDetails || {}).lengthSeconds) || null;
        const title = (d.videoDetails || {}).title || '';
        const vids = adaptive.filter(f => /^video\//.test(f.mimeType || '') && (f.height || 0) <= 720)
          .sort((a, b) => (b.height || 0) - (a.height || 0));
        const auds = adaptive.filter(f => /^audio\//.test(f.mimeType || ''))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        const avc = vids.find(f => /avc1/.test(f.mimeType)) || vids[0];
        const mp4a = auds.find(f => /mp4a/.test(f.mimeType)) || auds[0];
        if (avc && mp4a) return { url: avc.url, audioUrl: mp4a.url, duration: dur, title,
          via: att.name + '/' + c.clientName, height: avc.height || null };
        if (muxed.length) {
          muxed.sort((a, b) => (b.height || 0) - (a.height || 0));
          const f = muxed[0];
          return { url: f.url, duration: dur, title, via: att.name + '/' + c.clientName + '-muxed', height: f.height || null };
        }
      } catch (e) { log.push(`${att.name} ${c.clientName}: ${e.message}`); }
    }
  }
  return null;
}

/* ---- strategy 1: innertube player clients ---- */
const CLIENTS = [
  { clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; Quest 3 Build/SQ3A.220605.009.A1) gzip' },
  { clientName: 'TVHTML5', clientVersion: '7.20240709.11.00',
    ua: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/6.0 TV Safari/538.1' },
  { clientName: 'IOS', clientVersion: '19.09.3', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '17.5.1.21F90',
    ua: 'com.google.ios.youtube/19.09.3 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)' },
  { clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30,
    ua: 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip' },
  { clientName: 'MWEB', clientVersion: '2.20240709.00.00',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' },
  { clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0',
    ua: 'Mozilla/5.0 (PlayStation 4 3.11) AppleWebKit/537.73 (KHTML, like Gecko)' },
  { clientName: 'WEB_CREATOR', clientVersion: '1.20240709.00.00',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
  { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '1.20240709.00.00',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
  { clientName: 'ANDROID_TESTSUITE', clientVersion: '1.9', androidSdkVersion: 30,
    ua: 'com.google.android.youtube/1.9 (Linux; U; Android 11) gzip' },
  { clientName: 'WEB', clientVersion: '2.20240709.00.00',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
];
async function viaInnertube(id, log) {
  for (const c of CLIENTS) {
    const { ua, ...client } = c;
    try {
      // Optional throwaway-account cookies (Vercel env YT_COOKIES, raw
      // Cookie header or Netscape export). Datacenter IPs get
      // LOGIN_REQUIRED without a signed-in session; cookies are the
      // documented way through. Never use a main account.
      const acct = accountCookies();
      const webLike = /^(WEB|MWEB)/.test(c.clientName);
      const headers = { 'Content-Type': 'application/json', 'User-Agent': ua,
        ...(acct && acct.header ? { Cookie: acct.header } : {}),
        ...(webLike ? cookieAuthHeaders() : {}) };
      const r = await fetchJson('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({ context: { client: { ...client, hl: 'en', gl: 'US' } }, videoId: id,
          playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } } }),
      });
      const d = r.json || {};
      const status = d.playabilityStatus && d.playabilityStatus.status;
      const fmts = ((d.streamingData || {}).formats || []).filter(f => f.url);
      log.push(`innertube ${c.clientName}: ${r.status} ${status || ''} muxed=${fmts.length}`);
      if (status === 'OK' && fmts.length) {
        fmts.sort((a, b) => (b.height || 0) - (a.height || 0));
        const f = fmts.find(x => (x.height || 0) <= 720) || fmts[fmts.length - 1];
        return { url: f.url, duration: Number((d.videoDetails || {}).lengthSeconds) || null,
          title: (d.videoDetails || {}).title || '', via: 'innertube/' + c.clientName, height: f.height || null };
      }
    } catch (e) { log.push(`innertube ${c.clientName}: ${e.message}`); }
  }
  return null;
}

/* ---- strategy 2: public Cobalt instances ---- */
async function viaCobalt(id, log) {
  let hosts = ['https://cobalt-api.kwiatekmiki.com', 'https://api.cobalt.tools', 'https://cobalt-api.meowing.de', 'https://api.cobalt.best'];
  try {
    const r = await fetchJson('https://instances.cobalt.best/api/instances.json', { headers: { 'User-Agent': 'HookForge/1.0' } });
    const list = Array.isArray(r.json) ? r.json : [];
    const good = list.filter(i => i && i.api && (!i.services || i.services.youtube !== false) && i.score >= 0)
      .sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 6).map(i => i.api.replace(/\/$/, ''));
    if (good.length) hosts = good;
    log.push(`cobalt instances: ${list.length} listed, trying ${hosts.length}`);
  } catch (e) { log.push('cobalt list: ' + e.message); }
  for (const host of hosts) {
    try {
      const r = await fetchJson(host + '/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'HookForge/1.0' },
        body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=' + id, videoQuality: '720', downloadMode: 'auto', filenameStyle: 'basic' }),
      }, 20000);
      const d = r.json || {};
      log.push(`cobalt ${host}: ${r.status} ${d.status || (d.error && d.error.code) || ''}`);
      if ((d.status === 'tunnel' || d.status === 'redirect') && d.url) {
        return { url: d.url, duration: null, title: '', via: 'cobalt ' + host, height: 720 };
      }
    } catch (e) { log.push(`cobalt ${host}: ${e.message}`); }
  }
  return null;
}

/* ---- strategy 3: public Invidious instances with API ---- */
async function viaInvidious(id, log) {
  let hosts = [];
  try {
    const r = await fetchJson('https://api.invidious.io/instances.json?pretty=0', { headers: { 'User-Agent': 'HookForge/1.0' } });
    hosts = (Array.isArray(r.json) ? r.json : []).filter(([, v]) => v && v.api && v.type === 'https' && !(v.monitor && v.monitor.down))
      .slice(0, 6).map(([, v]) => v.uri.replace(/\/$/, ''));
    log.push(`invidious api instances: ${hosts.length}`);
  } catch (e) { log.push('invidious list: ' + e.message); }
  for (const host of hosts) {
    try {
      const r = await fetchJson(`${host}/api/v1/videos/${id}?fields=title,lengthSeconds,formatStreams`,
        { headers: { 'User-Agent': 'HookForge/1.0' } }, 20000);
      const d = r.json || {};
      const fmts = (d.formatStreams || []).filter(f => f.url);
      log.push(`invidious ${host}: ${r.status} streams=${fmts.length}`);
      if (fmts.length) {
        fmts.sort((a, b) => parseInt(b.resolution) - parseInt(a.resolution));
        const f = fmts.find(x => parseInt(x.resolution) <= 720) || fmts[fmts.length - 1];
        return { url: f.url, duration: Number(d.lengthSeconds) || null, title: d.title || '',
          via: 'invidious ' + host, height: parseInt(f.resolution) || null };
      }
    } catch (e) { log.push(`invidious ${host}: ${e.message}`); }
  }
  return null;
}

/* ---- strategy 4: public Piped instances ---- */
const PIPED = ['https://pipedapi.kavin.rocks', 'https://pipedapi.leptons.xyz', 'https://api.piped.yt',
  'https://pipedapi.adminforge.de', 'https://pipedapi-libre.kavin.rocks'];
async function viaPiped(id, log) {
  for (const host of PIPED) {
    try {
      const r = await fetchJson(`${host}/streams/${id}`, { headers: { 'User-Agent': 'HookForge/1.0' } }, 20000);
      const d = r.json || {};
      const fmts = (d.videoStreams || []).filter(f => f.url && !f.videoOnly);
      log.push(`piped ${host}: ${r.status} muxed=${fmts.length}`);
      if (fmts.length) {
        fmts.sort((a, b) => parseInt(b.quality) - parseInt(a.quality));
        const f = fmts.find(x => parseInt(x.quality) <= 720) || fmts[fmts.length - 1];
        return { url: f.url, duration: Number(d.duration) || null, title: d.title || '',
          via: 'piped ' + host, height: parseInt(f.quality) || null };
      }
    } catch (e) { log.push(`piped ${host}: ${e.message}`); }
  }
  return null;
}

async function resolve(url, fast) {
  const id = videoId(url);
  if (!id) throw new Error('LINK_INVALID: that does not look like a YouTube link.');
  const log = [];
  const acct = accountCookies();
  log.push(acct ? `cookies:${acct.format}x${acct.count}${acct.sapisid ? '+sap' : ''}` : 'cookies:none');
  for (const fn of (fast ? [viaPot] : [viaPot, viaInnertube, viaCobalt, viaInvidious, viaPiped])) {
    const got = await fn(id, log).catch(e => { log.push(fn.name + ': ' + String(e.message).split('\n')[0].slice(0, 90)); return null; });
    if (got && got.url) { got.log = log; return got; }
  }
  const err = new Error('LINK_IMPORT_FAILED [' + log.join(' | ').slice(0, 300) + ']: YouTube would not hand over this video. Your quota was refunded in full.');
  err.log = log;
  throw err;
}

/* Stream-download into Neon chunks with Range resume. Returns
 * {done, bytes, total}. Only full 2MB chunks are committed (except the
 * final one), so resume offset = committed chunks * CH. */
async function downloadChunked(ref, meta, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let idx = await blobs.chunkCount(ref);
  let offset = idx * CH;
  if (meta.total && offset >= meta.total) return { done: true, bytes: meta.total, total: meta.total };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(5000, budgetMs + 5000));
  let resp;
  try {
    const acct = accountCookies();
    resp = await fetch(meta.url, { headers: { Range: `bytes=${offset}-`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        Referer: 'https://www.youtube.com/',
        ...(acct && acct.header ? { Cookie: acct.header } : {}) },
      signal: ctl.signal, redirect: 'follow' });
  } catch (e) { clearTimeout(timer); throw new Error('LINK_IMPORT_FAILED: download could not start (' + e.message + ').'); }
  if (!resp.ok && resp.status !== 206) { clearTimeout(timer); throw new Error('LINK_IMPORT_FAILED: download refused with HTTP ' + resp.status + '.'); }
  const cr = resp.headers.get('content-range') || '';
  const totalMatch = /\/(\d+)$/.exec(cr);
  const total = totalMatch ? Number(totalMatch[1])
    : (resp.headers.get('content-length') ? offset + Number(resp.headers.get('content-length')) : meta.total || null);
  if (total && total > MAX_BYTES) { clearTimeout(timer); try { await resp.body.cancel(); } catch {}
    throw new Error('LINK_TOO_BIG: this video file is over ' + Math.round(MAX_BYTES / 1048576) + ' MB. Please upload a shorter or smaller file instead. Your quota was refunded in full.'); }
  if (resp.status === 200 && offset > 0) { // server ignored Range: restart clean
    await blobs.deleteRef(ref); idx = 0; offset = 0;
  }
  const reader = resp.body.getReader();
  let buf = Buffer.alloc(0);
  let bytes = offset;
  try {
    while (true) {
      if (Date.now() > deadline) break;
      const { done, value } = await reader.read();
      if (done) {
        if (buf.length) { await blobs.putChunk(ref, idx++, buf); bytes += buf.length; buf = Buffer.alloc(0); }
        clearTimeout(timer);
        return { done: true, bytes, total: total || bytes };
      }
      buf = Buffer.concat([buf, Buffer.from(value)]);
      while (buf.length >= CH) {
        await blobs.putChunk(ref, idx++, buf.subarray(0, CH));
        bytes += CH; buf = buf.subarray(CH);
        if (bytes > MAX_BYTES) throw new Error('LINK_TOO_BIG: this video file is too large. Your quota was refunded in full.');
      }
    }
  } finally {
    clearTimeout(timer);
    try { await reader.cancel(); } catch {}
  }
  return { done: false, bytes, total };
}

/* Entry point from runner.enqueue (link projects) and daytona.pollJob
 * (stage='import' continuation). Returns 'started' when the render
 * sandbox has been launched, 'importing' when more polls are needed.
 * Throws with a user-facing message on failure (caller refunds). */
async function startOrContinue(job, project, budgetMs) {
  const ref = job.id + ':import';
  const metaRef = job.id + ':importmeta';
  let meta = null;
  const metaChunk = await blobs.getChunk(metaRef, 0);
  if (metaChunk) { try { meta = JSON.parse(metaChunk.toString()); } catch {} }
  if (meta && meta.webFailed) return 'web-failed';
  try {
  return await startOrContinueInner(job, project, budgetMs, ref, metaRef, meta);
  } catch (e) {
    if (/LINK_TOO_LONG|Not enough quota/.test(String(e && e.message))) throw e;
    console.log('[ytimport] web import failed, sandbox fallback:', String(e && e.message).slice(0, 300));
    await blobs.putChunk(metaRef, 0, Buffer.from(JSON.stringify(
      { webFailed: true, webLog: String(e && e.message).slice(0, 300) }))).catch(() => {});
    await blobs.deleteRef(ref).catch(() => {});
    await blobs.deleteRef(job.id + ':importaudio').catch(() => {});
    return 'web-failed';
  }
}
async function startOrContinueInner(job, project, budgetMs, ref, metaRef, meta) {
  if (!meta) {
    await db.run("UPDATE jobs SET status='running', stage='import', started_at=COALESCE(started_at,?) WHERE id=?",
      [new Date().toISOString(), job.id]);
    await db.run("UPDATE projects SET status='processing' WHERE id=?", [project.id]);
    const got = await resolve(project.source_url, true);
    console.log('[ytimport] resolved via', got.via, 'duration', got.duration, 'height', got.height);
    console.log('[ytimport] resolve log:', (got.log || []).join(' | '));
    if (got.duration && got.duration > MAX_MINUTES * 60) {
      throw new Error(`LINK_TOO_LONG: link import supports videos up to ${MAX_MINUTES} minutes for now. Please upload the file instead. Your quota was refunded in full.`);
    }
    if (got.duration && job.quota_minutes === 0) {
      const minutes = Math.max(1, Math.ceil(got.duration / 60));
      const charged = await quota.charge(job.user_id, job.id, minutes);
      if (!charged) throw new Error('Not enough quota for this video (' + minutes + ' minutes needed).');
      await db.run('UPDATE jobs SET quota_minutes=? WHERE id=?', [minutes, job.id]);
      job.quota_minutes = minutes;
    }
    meta = { url: got.url, audioUrl: got.audioUrl || null, total: null, audioTotal: null, duration: got.duration, via: got.via };
    await blobs.putChunk(metaRef, 0, Buffer.from(JSON.stringify(meta)));
    if (got.duration) await db.run('UPDATE projects SET duration_seconds=? WHERE id=?', [got.duration, project.id]);
  }
  const dl = await downloadChunked(ref, meta, budgetMs || 40000);
  if (dl.total && dl.total !== meta.total) {
    meta.total = dl.total;
    await blobs.putChunk(metaRef, 0, Buffer.from(JSON.stringify(meta)));
  }
  console.log('[ytimport] download', dl.bytes, '/', dl.total, 'done=', dl.done);
  if (!dl.done) return 'importing';
  if (meta.audioUrl) {
    const audioMeta = { url: meta.audioUrl, total: meta.audioTotal };
    const adl = await downloadChunked(job.id + ':importaudio', audioMeta, budgetMs || 40000);
    if (adl.total && adl.total !== meta.audioTotal) {
      meta.audioTotal = adl.total;
      await blobs.putChunk(metaRef, 0, Buffer.from(JSON.stringify(meta)));
    }
    console.log('[ytimport] audio download', adl.bytes, '/', adl.total, 'done=', adl.done);
    if (!adl.done) return 'importing';
  }
  if (!meta.duration && job.quota_minutes === 0) {
    // Duration unknown from resolver: charge 1 minute minimum now; the
    // engine reports real duration later but quota stays honest-small
    // rather than blocking the user. (Cobalt path only.)
    const charged = await quota.charge(job.user_id, job.id, 1);
    if (!charged) throw new Error('Not enough quota for this video.');
    await db.run('UPDATE jobs SET quota_minutes=1 WHERE id=?', [job.id]);
    job.quota_minutes = 1;
  }
  await db.run("UPDATE projects SET source_type='upload', source_path=? WHERE id=?", ['blob:' + ref, project.id]);
  await blobs.deleteRef(metaRef);
  project.source_type = 'upload';
  project.source_path = 'blob:' + ref;
  const daytona = require('./daytona');
  await daytona.startJob(job, project);
  return 'started';
}

module.exports = { resolve, videoId, startOrContinue, MAX_MINUTES };
