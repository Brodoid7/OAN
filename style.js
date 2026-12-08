// Channel styling: looks at how the server's own channels are named (emoji, separators, fonts, capitals) and names
// everything the bot creates the same way, so the new channels blend in.
const { ChannelType } = require('discord.js');
const db = require('./db');

const PICTO = /\p{Extended_Pictographic}/u;
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
const SMALL = { a: 'ᴀ', b: 'ʙ', c: 'ᴄ', d: 'ᴅ', e: 'ᴇ', f: 'ғ', g: 'ɢ', h: 'ʜ', i: 'ɪ', j: 'ᴊ', k: 'ᴋ', l: 'ʟ', m: 'ᴍ', n: 'ɴ', o: 'ᴏ', p: 'ᴘ', q: 'ǫ', r: 'ʀ', s: 's', t: 'ᴛ', u: 'ᴜ', v: 'ᴠ', w: 'ᴡ', x: 'x', y: 'ʏ', z: 'ᴢ' };
const SMALL_SET = new Set(Object.entries(SMALL).filter(([k, v]) => k !== v).map(([, v]) => v));
const toSmall = s => [...s.toLowerCase()].map(c => SMALL[c] || c).join('');
const toFull = s => [...s].map(c => /[a-zA-Z]/.test(c) ? String.fromCharCode(c.charCodeAt(0) + 0xFEE0) : c).join('');
const isFull = c => (c >= '\uFF21' && c <= '\uFF3A') || (c >= '\uFF41' && c <= '\uFF5A');

const parts = n => { const m = String(n).match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su); return { pre: m[1], core: m[2], post: m[3] }; };
const mostCommon = arr => { const c = new Map(); for (const x of arr) c.set(x, (c.get(x) || 0) + 1); return [...c.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 0]; };

function analyse(names, category) {
  if (names.length < 2) return null;
  const P = names.map(parts), total = P.length;
  const useEmoji = P.filter(p => PICTO.test(p.pre)).length / total >= 0.5;
  const [sep, sepN] = mostCommon(P.filter(p => p.pre).map(p => p.pre.replace(EMOJI_RE, '')).filter(Boolean));
  const usesSep = sepN / total >= 0.4;
  const cnt = { '-': 0, _: 0, '・': 0, ' ': 0 };
  for (const p of P) for (const k of Object.keys(cnt)) cnt[k] += p.core.split(k).length - 1;
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  const wordSep = top[1] ? top[0] : category ? ' ' : '-';
  let letters = 0, small = 0, full = 0;
  for (const p of P) for (const c of p.core) if (/\p{L}/u.test(c)) { letters++; if (SMALL_SET.has(c)) small++; else if (isFull(c)) full++; }
  const votes = { upper: 0, lower: 0, title: 0 };                      // vote per name: ALL CAPS, all lower, or Title Case
  for (const p of P) { const c = p.core; if (c === c.toUpperCase() && c === c.toLowerCase()) continue; votes[c === c.toUpperCase() ? 'upper' : c === c.toLowerCase() ? 'lower' : 'title']++; }
  const font = !letters ? 'plain' : small / letters >= 0.35 ? 'small' : full / letters >= 0.35 ? 'full' : 'plain';
  const caseMode = Object.entries(votes).sort((a, b) => b[1] - a[1])[0][1] ? Object.entries(votes).sort((a, b) => b[1] - a[1])[0][0] : (category ? 'title' : 'lower');
  const [pre, preN] = mostCommon(P.map(p => p.pre).filter(Boolean)), [post, postN] = mostCommon(P.map(p => p.post).filter(Boolean));
  return { useEmoji, sep, usesSep, wordSep, font, caseMode, pre: preN / total >= 0.4 ? pre : '', post: postN / total >= 0.4 ? post : '' };
}

const DEFAULT = {
  text: { useEmoji: false, sep: '', usesSep: false, wordSep: '-', font: 'plain', caseMode: 'lower', pre: '', post: '' },
  voice: { useEmoji: false, sep: '', usesSep: false, wordSep: ' ', font: 'plain', caseMode: 'title', pre: '', post: '' },
  category: { useEmoji: true, sep: ' ', usesSep: true, wordSep: ' ', font: 'plain', caseMode: 'title', pre: '', post: '' },
};

// Looks at the server's channels (ignoring ones the bot made itself) and works out the naming style
function scan(guild) {
  const g = db.guild(guild.id);
  const mine = new Set(JSON.stringify([g.setup, g.apps, g.tickets, g.bulletin, g.lockdown, g.welcome, g.honeypot, g.partnership, g.hr.channels, g.hr.investCategory, g.logChannel]).match(/\d{17,20}/g) || []);
  const names = types => [...guild.channels.cache.values()].filter(c => types.includes(c.type) && !mine.has(c.id)).map(c => c.name);
  const text = analyse(names([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum]), false);
  const voice = analyse(names([ChannelType.GuildVoice, ChannelType.GuildStageVoice]), true);
  const category = analyse(names([ChannelType.GuildCategory]), true);
  return {
    text: text || DEFAULT.text,
    voice: voice || (text ? { ...text, wordSep: ' ', caseMode: 'title' } : DEFAULT.voice),
    category: category || (text && text.useEmoji ? { ...DEFAULT.category, font: text.font, sep: ' ' } : DEFAULT.category),
    scannedAt: Date.now(),
  };
}
const refresh = guild => { const g = db.guild(guild.id); g.setup.style = scan(guild); db.save(); return g.setup.style; };
const getStyle = guild => db.guild(guild.id).setup.style || refresh(guild);

// styled(guild, 'text' | 'voice' | 'category', 'security logs', '📜', optionalExtraParts)
function styled(guild, kind, text, emoji = '', extra = []) {
  const st = getStyle(guild)[kind] || DEFAULT[kind];
  const mode = kind === 'text' ? 'lower' : st.caseMode;
  const word = w => { const x = mode === 'upper' ? w.toUpperCase() : mode === 'lower' ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase(); return st.font === 'small' ? toSmall(x) : st.font === 'full' ? toFull(x) : x; };
  const core = [text.trim().split(/\s+/).map(word).join(st.wordSep), ...[].concat(extra).filter(Boolean)].join(st.wordSep);
  let pre = '';
  if (kind === 'category') pre = st.useEmoji && emoji ? emoji + (st.sep || ' ') : st.pre || '';
  else if (st.useEmoji && emoji) pre = emoji + st.sep;
  else if (st.usesSep) pre = st.sep;
  const out = `${pre}${core}${kind === 'category' ? st.post : ''}`.slice(0, 100);
  return out || text;
}

module.exports = { styled, refresh, scan, getStyle };
