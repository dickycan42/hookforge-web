'use strict';
/* Tiny rule-based text Hook Score (HookForge text side).
 * Honest foundation: instant heuristic analysis — question/number/length/
 * direct address/curiosity words. The clip engine's scores come from the
 * real HookClip pipeline; this analyzer covers the text-hook tool. */
function analyzeHook(text) {
  const s = String(text || '').trim();
  let score = 30;
  const tips = [];
  if (!s) return { score: 0, tips };
  const lower = s.toLowerCase();
  const words = s.split(/\s+/).filter(Boolean);
  const hasQ = s.includes('?');
  const hasNum = /\d/.test(s);
  const power = ['ternyata', 'rahasia', 'jangan', 'stop', 'salah', 'gagal', 'gratis', 'cara', 'kenapa', 'bagaimana', 'buktikan', 'wajib',
    'how', 'why', 'secret', 'never', 'mistake', 'failed', 'free', 'proven', 'nobody', 'truth'];
  const hasPower = power.some((w) => new RegExp('\\b' + w + '\\b').test(lower));
  const hasYou = /\b(kamu|anda|you|your)\b/.test(lower);
  if (hasQ) { score += 15; tips.push('hook_tip_question'); } else tips.push('hook_tip_no_question');
  if (hasNum) { score += 15; tips.push('hook_tip_number'); } else tips.push('hook_tip_no_number');
  if (s.length >= 40 && s.length <= 110) { score += 15; tips.push('hook_tip_len_good'); }
  else if (s.length < 40) tips.push('hook_tip_len_short');
  else { score += 5; tips.push('hook_tip_len_long'); }
  if (hasYou) { score += 10; tips.push('hook_tip_you'); }
  if (hasPower) { score += 15; tips.push('hook_tip_power'); }
  if (words.length >= 6) score += 5;
  if (s.length > 3 && s === s.toUpperCase()) score -= 10;
  return { score: Math.max(0, Math.min(100, Math.round(score))), tips };
}
module.exports = { analyzeHook };
