'use strict';
const strings = require('./strings');

const SUPPORTED = ['id', 'en'];

function fromAcceptLanguage(header) {
  if (!header) return 'en';
  const parts = String(header).split(',').map(s => s.trim().split(';')[0].toLowerCase());
  for (const p of parts) {
    if (p === 'id' || p.startsWith('id-')) return 'id';
    if (p === 'en' || p.startsWith('en-')) return 'en';
  }
  return 'en';
}

/* Priority: logged-in user's saved preference > cookie > Accept-Language. */
function resolveLang(req, user) {
  if (user && SUPPORTED.includes(user.lang)) return user.lang;
  const cookie = (req.cookies && req.cookies.hf_lang) || '';
  if (SUPPORTED.includes(cookie)) return cookie;
  return fromAcceptLanguage(req.headers['accept-language']);
}

function t(lang, key, vars) {
  let s = (strings[lang] && strings[lang][key]) || strings.en[key] || key;
  if (vars) for (const k of Object.keys(vars)) s = s.replaceAll('{' + k + '}', String(vars[k]));
  return s;
}

module.exports = { SUPPORTED, resolveLang, t, fromAcceptLanguage };
