'use strict';
const { t } = require('./i18n');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function layout({ lang, title, user, csrf, quotaLeft, quotaTotal, body, extraHead }) {
  const L = (k, v) => t(lang, k, v);
  const langLinks = ['id', 'en'].map(l =>
    `<a class="langlink${l === lang ? ' active' : ''}" href="?lang=${l}">${l.toUpperCase()}</a>`).join(' · ');
  const nav = user
    ? `<a href="/dashboard">${L('nav_dashboard')}</a><a href="/hooks">${L('nav_hooks')}</a><a href="/quota">${L('nav_quota')}</a><a href="/account">${L('nav_account')}</a>
       <span class="quota-pill">${L('dash_quota_left', { left: quotaLeft, total: quotaTotal })}</span>
       <form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${csrf}"><button class="linkbtn" type="submit">${L('nav_logout')}</button></form>`
    : `<a href="/#how">${L('nav_how')}</a><a href="/#examples">${L('nav_examples')}</a><a href="/pricing">${L('nav_pricing')}</a>
       <a href="/login">${L('nav_login')}</a><a class="btn btn-sm" href="/signup">${L('nav_signup')}</a>`;
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — HookForge</title>
<link rel="stylesheet" href="/public/style.css">
${extraHead || ''}
</head>
<body>
<header class="topbar">
  <a class="brand" href="/">HookForge</a>
  <nav>${nav}</nav>
  <span class="langswitch">${langLinks}</span>
</header>
<main>${body}</main>
<footer>
  <div><strong>HookForge</strong> — ${L('tagline')}</div>
  <div><a href="/pricing">${L('footer_product')}</a> · <a href="/#faq">${L('footer_help')}</a> · <a href="/privacy">${L('footer_privacy')}</a> · <a href="/terms">${L('footer_terms')}</a></div>
  <div class="muted">${L('footer_rights')}</div>
</footer>
</body>
</html>`;
}

function scoreLabel(lang, score) {
  if (score >= 80) return t(lang, 'score_hot');
  if (score >= 60) return t(lang, 'score_good');
  return t(lang, 'score_ok');
}

function scoreBadge(lang, score) {
  const cls = score >= 80 ? 'hot' : score >= 60 ? 'good' : 'ok';
  return `<span class="score ${cls}">${Math.round(score)}<small>${t(lang, 'demo_score')} · ${scoreLabel(lang, score)}</small></span>`;
}

function statusText(lang, status) { return t(lang, 'status_' + status) || status; }

module.exports = { esc, layout, scoreBadge, statusText };
