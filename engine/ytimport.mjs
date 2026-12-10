/* YouTube link import inside the Daytona sandbox (egress to YouTube
 * proven 10/12; Vercel IPs get LOGIN_REQUIRED even with PO token).
 * PO Token (BotGuard via bgutils-js) + VISIONOS/ANDROID_VR Innertube.
 * Downloads adaptive video (<=720p avc1) + audio to input.mp4 /
 * input-audio.m4a; worker.py merges. Writes import-meta.json. */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

/* curl transport: Node fetch gets ECONNRESET from sandbox egress
 * intermittently; curl proved reliable there. */
import { execFile } from 'child_process';
function curlFetch(url, opts = {}) {
  return new Promise((resolve, reject) => {
    /* Small mint/player calls: fail fast, withRetry above handles
     * backoff (nested curl retries made one mint take >10 min).
     * Downloads pass opts.big for a long window. */
    const args = ['-sS', '-L', '--connect-timeout', '10', ...(opts.extra || []),
      '--max-time', String(opts.maxTime || (opts.big ? 300 : 25)),
      '--retry', opts.big ? '2' : '0', '--retry-all-errors', '--retry-delay', '2', '-D', '-'];
    if (opts.method === 'POST') args.push('-X', 'POST');
    for (const [k, v] of Object.entries(opts.headers || {})) args.push('-H', k + ': ' + v);
    if (opts.body) args.push('--data-binary', opts.body);
    args.push(url);
    execFile('curl', args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err && !stdout?.length) return reject(Object.assign(
        new Error('curl ' + String(stderr || err.message).replace(/\s+/g, ' ').slice(0, 120)),
        { cause: { code: 'CURL:' + String(stderr||'').slice(0,80) } }));
      let buf = Buffer.from(stdout);
      let head = '';
      while (true) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) break;
        head = buf.subarray(0, sep).toString();
        buf = buf.subarray(sep + 4);
        if (!/^HTTP\/[\d.]+ \d+/.test(buf.toString('latin1', 0, 20))) break;
      }
      const body = buf;
      const status = Number((head.match(/HTTP\/[\d.]+ (\d+)/) || [])[1]) || 0;
      const setCookies = [...head.matchAll(/^set-cookie:\s*(.+)$/gim)].map(m => m[1].trim());
      resolve({
        status, ok: status >= 200 && status < 300,
        headers: { getSetCookie: () => setCookies,
          get: (n) => (head.match(new RegExp('^' + n + ':\\s*(.+)$', 'im')) || [])[1]?.trim() || null },
        text: async () => body.toString(),
        json: async () => JSON.parse(body.toString()),
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
      });
    });
  });
}
const nativeFetch = globalThis.fetch;
const fetch = curlFetch;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/* Sandbox egress resets google/youtube hosts intermittently; every
 * mint step retries with backoff instead of failing the whole job. */
async function withRetry(label, fn, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(i); }
    catch (e) { last = e; console.log(label, 'try', i, 'failed', String(e.message||e).slice(0,80));
      if (i < tries - 1) await sleep(Math.min(20000, 1500 * 2 ** i) + Math.random() * 1000); }
  }
  throw new Error(label + ': ' + String(last?.message || last).slice(0, 100));
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

function writeStatus(obj) {
  const tmp = path.join(HERE, 'status.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, path.join(HERE, 'status.json'));
}

async function mintPoToken(contentBinding) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!DOCTYPE html><html><head><title></title></head><body></body></html>',
    { url: 'https://www.youtube.com/', referrer: 'https://www.youtube.com/', userAgent: UA });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    location: dom.window.location, origin: dom.window.origin });
  if (!Reflect.has(globalThis, 'navigator'))
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
  const { BotGuardClient } = await import('bgutils-js/botguard');
  const { WebPoMinter } = await import('bgutils-js/webpo');
  const { buildURL, getHeaders, parseLooseJSON } = await import('bgutils-js/utils');
  let html = ''; /* www.youtube.com is connection-reset from sandbox
   * egress; att/get via youtubei.googleapis.com below is the path. */
  const ytcfg = html.match(/ytcfg\.set\((\{.+?\})\);/s);
  if (ytcfg) { try { const o = { config_: JSON.parse(ytcfg[1]) }; globalThis.yt = o; globalThis.window.yt = o; } catch {} }
  let challenge = null;
  const att = html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
  if (att) { const bg = (parseLooseJSON(att[1]) || {}).R; if (bg?.bgChallenge?.program) challenge = bg.bgChallenge; }
  if (!challenge) {
    let lastAtt = '';
    for (let i = 0; i < 6 && !challenge; i++) {
      if (i) await sleep(Math.min(20000, 2000 * 2 ** i) + Math.random() * 1000);
      const bgHeaders = getHeaders();
      delete bgHeaders['content-type']; // duplicate case-variant header
      // makes youtubei parse the JSON body as JSPB protobuf -> 400
      let r;
      try { r = await fetch('https://youtubei.googleapis.com/youtubei/v1/att/get?prettyPrint=false', {
        method: 'POST', headers: { ...bgHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20260817.01.00', hl: 'en', gl: 'US' } },
          engagementType: 'ENGAGEMENT_TYPE_UNBOUND' }) }); }
      catch (e) { lastAtt = 'att/get ' + String(e.message||e).slice(0,80); continue; }
      const attJson = await r.json().catch(() => ({}));
      challenge = attJson.bgChallenge;
      lastAtt = 'att/get http=' + r.status + ' ' +
        String(attJson.error?.message || Object.keys(attJson).join(',')).slice(0, 80);
    }
    if (!challenge) throw new Error(lastAtt);
  }
  const { program, globalName } = challenge;
  const iurl = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  /* Interpreter lives on www.google.com (reset-prone in sandbox). */
  const interpJs = await withRetry('interpreter', async () => {
    const r = await fetch('https:' + iurl, { headers: { 'user-agent': UA } });
    const t = await r.text();
    if (!r.ok || t.length < 10000) throw new Error('http=' + r.status + ' len=' + t.length);
    return t;
  });
  new Function(interpJs)();
  const bgClient = await BotGuardClient.create({ program, globalName, globalObject: globalThis });
  const webPoSignalOutput = [];
  const botguardResponse = await bgClient.snapshot({ webPoSignalOutput });
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
    await withRetry('GenerateIT', async () => {
      const it = await fetch(buildURL('GenerateIT'), { method: 'POST', headers: getHeaders(),
        body: JSON.stringify(['O43z0dpjhgX20SCx4KAo', botguardResponse]) });
      const j = await it.json().catch(() => null);
      if (!it.ok || !Array.isArray(j) || (!j[0] && !j[3])) throw new Error('http=' + it.status);
      return j;
    });
  /* att/get challenge (the only one reachable from sandbox egress;
   * www.youtube.com homepage is reset there) yields no integrity
   * token, only a websafe fallback token. That fallback works as the
   * player poToken directly (proven 10/12), and it is minted on the
   * same egress that spends it. */
  if (!integrityToken) { console.log('using websafe fallback token len=' + websafeFallbackToken.length);
    return websafeFallbackToken; }
  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken }, webPoSignalOutput);
  return minter.mintAsWebsafeString(contentBinding);
}

const CLIENTS = [
  { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
    osName: 'visionOS', osVersion: '26.5.23O471', cn: 101, ua: UA },
  { clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3',
    androidSdkVersion: 32, osName: 'Android', osVersion: '12L', cn: 28,
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' },
];

/* YT_COOKIES: raw Cookie header or Netscape export (values never logged). */
function accountCookies() {
  const raw = process.env.YT_COOKIES || '';
  if (!raw.trim()) return null;
  const pairs = [];
  if (/\t/.test(raw) || /\n/.test(raw.trim())) {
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
  const ok = pairs.filter(([n, v]) => n && v && !/[\s;]/.test(n));
  return ok.length ? { header: ok.map(([n, v]) => n + '=' + v).join('; '), count: ok.length } : null;
}
const causeOf = (e) => String(e?.message || e?.cause?.code || e).slice(0, 110);

/* visitorData for THIS egress IP: youtubei player returns it in
 * responseContext even when unplayable. PO token must bind it. */
async function fetchVisitorData(id) {
  return withRetry('visitorData', async () => {
    const r = await fetch('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB',
        clientVersion: '2.20260817.01.00', hl: 'en', gl: 'US' } }, videoId: id }) });
    const vd = (await r.json().catch(() => ({})))?.responseContext?.visitorData || '';
    if (!vd) throw new Error('no visitorData http=' + r.status);
    return vd;
  }, 4);
}

async function resolve(id) {
  const log = [];
  const acct = accountCookies();
  log.push(acct ? 'cookies:x' + acct.count : 'cookies:none');
  /* Order matters (live 10/12): a PO token minted on Vercel and spent
   * from the sandbox egress gets LOGIN_REQUIRED — mint and spend must
   * share one egress. So sandbox-minted (bound to sandbox-fetched
   * visitorData) goes first; web-minted HF_POT/HF_VD is fallback, then
   * both again with the spare-account cookies. */
  let sbPot = null, sbVd = '';
  const attempts = [
    { name: 'sb', cookies: '', mint: true },
    ...(process.env.HF_POT ? [{ name: 'web', cookies: '', mint: false }] : []),
    ...(acct ? [{ name: 'sb+ck', cookies: acct.header, mint: true }] : []),
    ...(acct && process.env.HF_POT ? [{ name: 'web+ck', cookies: acct.header, mint: false }] : []),
  ];
  for (const att of attempts) {
    let vd, poToken;
    if (att.mint) {
      if (!sbPot) {
        try {
          sbVd = await fetchVisitorData(id).catch(() => '');
          sbPot = await mintPoToken(sbVd || id);
          log.push('sb mint len=' + sbPot.length + ' vd=' + sbVd.length);
        } catch (e) { log.push('sb mint: ' + causeOf(e)); sbPot = ''; }
      }
      if (!sbPot) continue;
      vd = sbVd; poToken = sbPot;
    } else {
      vd = process.env.HF_VD || ''; poToken = process.env.HF_POT;
    }
    for (const c of CLIENTS) {
      const { ua, cn, ...client } = c;
      try {
        const r = await withRetry('player ' + c.clientName, async () => {
          const rr = await fetch('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': ua,
              'X-YouTube-Client-Name': String(cn), 'X-YouTube-Client-Version': c.clientVersion,
              ...(vd ? { 'X-Goog-Visitor-Id': vd } : {}), Cookie: att.cookies },
            body: JSON.stringify({
              context: { client: { ...client, userAgent: ua, hl: 'en', gl: 'US',
                ...(vd ? { visitorData: vd } : {}) } },
              videoId: id, serviceIntegrityDimensions: { poToken },
              playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } } }) });
          if (rr.status >= 500) throw new Error('http=' + rr.status);
          return rr;
        }, 4);
        const d = await r.json().catch(() => ({}));
        const sd = d.streamingData || {};
        const adaptive = (sd.adaptiveFormats || []).filter(f => f.url);
        const muxed = (sd.formats || []).filter(f => f.url);
        const st = d.playabilityStatus?.status || '';
        console.log(att.name, c.clientName, r.status, st, 'adaptive', adaptive.length, 'muxed', muxed.length);
        log.push(`${att.name}/${c.clientName}:${st || r.status}/a${adaptive.length}`);
        if (st !== 'OK') continue;
        const dur = Number(d.videoDetails?.lengthSeconds) || null;
        const vids = adaptive.filter(f => /^video\//.test(f.mimeType || '') && (f.height || 0) <= 720)
          .sort((a, b) => (b.height || 0) - (a.height || 0));
        const auds = adaptive.filter(f => /^audio\//.test(f.mimeType || ''))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        const avc = vids.find(f => /avc1/.test(f.mimeType)) || vids[0];
        const mp4a = auds.find(f => /mp4a/.test(f.mimeType)) || auds[0];
        if (avc && mp4a) return { url: avc.url, audioUrl: mp4a.url, duration: dur, via: att.name + '/' + c.clientName, height: avc.height, pot: poToken };
        if (muxed.length) { muxed.sort((a, b) => (b.height || 0) - (a.height || 0));
          return { url: muxed[0].url, duration: dur, via: att.name + '/' + c.clientName + '-muxed', height: muxed[0].height, pot: poToken }; }
      } catch (e) { log.push(`${att.name}/${c.clientName}:${causeOf(e)}`); }
    }
  }
  throw new Error('[' + log.join(' | ').slice(0, 280) + '] YouTube refused this video');
}

async function download(url, dest, pot) {
  const acct = accountCookies();
  /* googlevideo resets from some sandbox egress IPs (live 10/12:
   * resolve OK, probe reset on every retry, while another sandbox
   * downloaded fine). Probe several transports once each; whichever
   * answers 206 carries the chunks. If all reset, fail fast so the
   * web side restarts the job in a fresh sandbox (new egress IP). */
  let manifestUrl = url;
  try { const u = new URL(url); u.hostname = 'manifest.googlevideo.com'; manifestUrl = u.toString(); } catch {}
  const variants = [
    { name: 'curl-ck', url, headers: { 'User-Agent': UA, Referer: 'https://www.youtube.com/',
      ...(acct ? { Cookie: acct.header } : {}) } },
    { name: 'curl-plain', url, headers: { 'User-Agent': UA } },
    { name: 'curl-h1v4', url, headers: { 'User-Agent': UA }, extra: ['--http1.1', '-4'] },
    { name: 'node', url, headers: { 'User-Agent': UA }, node: true },
    ...(pot ? [{ name: 'curl-pot', url: url + '&pot=' + encodeURIComponent(pot),
      headers: { 'User-Agent': UA } }] : []),
    { name: 'curl-manifest', url: manifestUrl, headers: { 'User-Agent': UA } },
  ];
  async function ranged(v, range, maxTime) {
    if (v.node) {
      const r = await nativeFetch(v.url, { headers: { ...v.headers, Range: range },
        signal: AbortSignal.timeout((maxTime || 60) * 1000) });
      const buf = Buffer.from(await r.arrayBuffer());
      return { status: r.status, total: Number((r.headers.get('content-range') || '').split('/')[1]) || 0, buf };
    }
    const r = await fetch(v.url, { big: true, maxTime: maxTime || 300, extra: v.extra,
      headers: { ...v.headers, Range: range } });
    return { status: r.status,
      total: Number((r.headers.get('content-range') || '').split('/')[1]) || 0,
      buf: Buffer.from(await r.arrayBuffer()) };
  }
  const fails = [];
  let chosen = null, total = 0, first = null;
  for (const v of variants) {
    try {
      const pr = await ranged(v, 'bytes=0-1023', 20);
      if ((pr.status === 206 || pr.status === 200) && pr.buf.length) {
        chosen = v; total = pr.total; first = pr.buf;
        console.log('download variant', v.name, 'probe', pr.status, 'total', total);
        break;
      }
      fails.push(v.name + ':http' + pr.status);
    } catch (e) {
      const m = String(e.message || e);
      fails.push(v.name + ':' + (/reset/i.test(m) ? 'reset' : /timed? ?out/i.test(m) ? 'timeout' : m.slice(0, 40)));
    }
  }
  if (!chosen) throw new Error('download-probe [' + fails.join(' ') + ']');
  if (!total) {
    if (first.length < 10000) throw new Error('download too small ' + first.length);
    fs.writeFileSync(dest, first);
    console.log('downloaded', dest, first.length, 'via', chosen.name);
    return first.length;
  }
  const CH = 2 * 1024 * 1024;
  const fd = fs.openSync(dest, 'w');
  let done = 0;
  try {
    for (let start = 0; start < total; start += CH) {
      const end = Math.min(total - 1, start + CH - 1);
      const buf = await withRetry('download-chunk@' + start, async () => {
        const r = await ranged(chosen, `bytes=${start}-${end}`, 120);
        if (r.status !== 206) throw new Error('chunk HTTP ' + r.status);
        if (r.buf.length !== end - start + 1) throw new Error('chunk len ' + r.buf.length);
        return r.buf;
      }, 5);
      fs.writeSync(fd, buf, 0, buf.length, start);
      done += buf.length;
    }
  } finally { fs.closeSync(fd); }
  console.log('downloaded', dest, done, 'of', total, 'via', chosen.name);
  return done;
}

const url = process.env.HF_YT_URL || '';
const m = url.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([\w-]{11})/);
if (!m) { writeStatus({ state: 'failed', error: 'LINK_INVALID' }); process.exit(1); }
try {
  writeStatus({ state: 'running', stage: 'import' });
  let got = null, lastErr = null;
  for (let i = 0; i < 2 && !got; i++) {
    try { got = await resolve(m[1]); }
    catch (e) { lastErr = e; console.log('resolve try', i, 'failed', e.message, e.cause?.code || '');
      await sleep(4000 * (i + 1)); }
  }
  if (!got) throw lastErr;
  if (got.duration && got.duration > 30 * 60) throw new Error('LINK_TOO_LONG over 30 minutes');
  await download(got.url, path.join(HERE, 'input.mp4'), got.pot);
  if (got.audioUrl) await download(got.audioUrl, path.join(HERE, 'input-audio.m4a'), got.pot);
  fs.writeFileSync(path.join(HERE, 'import-meta.json'),
    JSON.stringify({ duration: got.duration, via: got.via, height: got.height }));
  console.log('import done via', got.via, 'duration', got.duration);
} catch (e) {
  writeStatus({ state: 'failed', error: 'LINK_IMPORT_FAILED ' + String(e.message || e).slice(0, 320) + ' cause=' + String(e.cause?.code || e.cause?.message || '').slice(0, 60) });
  console.error('import failed', e.message, 'cause=', e.cause?.code, e.cause?.message, e.stack?.split('\n')[1]);
  process.exit(1);
}
