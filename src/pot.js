'use strict';
const { getDispatcher } = require('./agent');
/* PO Token (BotGuard) minting, minimal port of the bgutil provider
 * flow (Brainicism/bgutil-ytdlp-pot-provider, GPL-3.0; bgutils-js MIT).
 * Datacenter IPs get LOGIN_REQUIRED from Innertube without a PO token
 * bound to the session visitorData; with it, VISIONOS/ANDROID_VR
 * clients return stream formats (proven live 10/12). No cookies, no
 * account. Minter is cached in-process; serverless cold starts mint
 * fresh (a few seconds). */
let minterPromise = null;
let domReady = false;

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

async function ensureDom() {
  if (domReady) return;
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
    userAgent: UA,
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
  });
  if (!Reflect.has(globalThis, 'navigator')) {
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
  }
  domReady = true;
}

async function buildMinter() {
  await ensureDom();
  const { BotGuardClient } = await import('bgutils-js/botguard');
  const { WebPoMinter } = await import('bgutils-js/webpo');
  const { buildURL, getHeaders, parseLooseJSON } = await import('bgutils-js/utils');

  // Homepage challenge: self-consistent (ytcfg, ytAtN) pair.
  const page = await fetch('https://www.youtube.com', {
    headers: { accept: '*/*', 'accept-language': 'en-US,en;q=0.7', 'user-agent': UA }, dispatcher: getDispatcher(), signal: AbortSignal.timeout(20000),
  });
  const html = await page.text();
  const ytcfgMatch = html.match(/ytcfg\.set\((\{.+?\})\);/s);
  if (ytcfgMatch) {
    try {
      const ytObj = { config_: JSON.parse(ytcfgMatch[1]) };
      globalThis.yt = ytObj;
      if (globalThis.window) globalThis.window.yt = ytObj;
    } catch {}
  }
  let challenge = null;
  const attMatch = html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
  if (attMatch) {
    const bg = (parseLooseJSON(attMatch[1]) || {}).R;
    if (bg && bg.bgChallenge && bg.bgChallenge.program) challenge = bg.bgChallenge;
  }
  if (!challenge) {
    const att = await fetch('https://www.youtube.com/youtubei/v1/att/get?prettyPrint=false', {
      method: 'POST',
      headers: { ...getHeaders(), 'Content-Type': 'application/json' }, dispatcher: getDispatcher(), signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20260817.01.00' } },
        engagementType: 'ENGAGEMENT_TYPE_UNBOUND',
      }),
    });
    challenge = (await att.json()).bgChallenge;
  }
  if (!challenge) throw new Error('no BotGuard challenge');

  const { program, globalName } = challenge;
  const interpreterUrl = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  const interpreterJS = await (await fetch('https:' + interpreterUrl, { dispatcher: getDispatcher(), signal: AbortSignal.timeout(20000) })).text();
  new Function(interpreterJS)();

  const bgClient = await BotGuardClient.create({ program, globalName, globalObject: globalThis });
  const webPoSignalOutput = [];
  const botguardResponse = await bgClient.snapshot({ webPoSignalOutput });
  const itResp = await fetch(buildURL('GenerateIT'), {
    method: 'POST',
    headers: getHeaders(), dispatcher: getDispatcher(), signal: AbortSignal.timeout(20000),
    body: JSON.stringify(['O43z0dpjhgX20SCx4KAo', botguardResponse]),
  });
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = await itResp.json();
  if (!integrityToken) throw new Error('empty integrity token');
  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput
  );
  return { minter, expiry: Date.now() + Math.min(estimatedTtlSecs || 3600, 6 * 3600) * 1000 };
}

/* Mint a PO token bound to contentBinding (the session visitorData). */
async function mintPoToken(contentBinding) {
  if (!minterPromise) minterPromise = buildMinter().catch(e => { minterPromise = null; throw e; });
  const { minter, expiry } = await minterPromise;
  if (Date.now() > expiry) {
    minterPromise = null;
    return mintPoToken(contentBinding);
  }
  return minter.mintAsWebsafeString(contentBinding);
}

module.exports = { mintPoToken };
