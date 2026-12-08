const { EmbedBuilder } = require('discord.js');
const { applyWarning } = require('./warns');
const ladderCool = new Map();
const { isStaff, isWhitelisted, log } = require('./util');

const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite|discord\.me|discord\.io|dsc\.gg|invite\.gg)\/[\w-]+/i;
const TLDS = 'com|net|org|edu|gov|co\.uk|org\.uk|uk|io|gg|xyz|me|tv|info|ly|app|dev|ru|cn|tk|ml|ga|cf|gq|top|site|online|club|link|live|store|shop|biz|us|eu|de|fr|nl|to|cc|ws|vip|cam|xxx|porn|sex|adult|gl|st|ca|au|jp|tech|cloud|ai|lol|wtf|blog|media|network|space|digital|click|icu|pw';
const SCHEME_RE = /\b(?:https?:\/\/|www\.)([^\s\/?#<>()\[\]"'|]+)/gi;           // anything with http(s):// or www. is a link, whatever the ending
const BARE_RE = new RegExp(`(?<![@\\w.-])((?:[a-z0-9-]+\\.)+(?:${TLDS}))(?![a-z0-9-])`, 'gi'); // bare domains like evil.xyz (not emails)
const cleanHost = h => h.toLowerCase().replace(/^.*@/, '').replace(/:\d+$/, '').replace(/[.,;:!?)\]]+$/, '');
const findHosts = c => [...new Set([...c.matchAll(SCHEME_RE)].map(m => cleanHost(m[1])).concat([...c.matchAll(BARE_RE)].map(m => cleanHost(m[1]))))].filter(Boolean);
const NSFW_DOMAINS = ['pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com', 'youporn.com', 'onlyfans.com',
  'chaturbate.com', 'rule34.xxx', 'e621.net', 'nhentai.net', 'hentaihaven.xxx', 'fansly.com', 'spankbang.com', 'eporner.com'];
const NSFW_TLDS = ['xxx', 'porn', 'sex', 'adult'];

const norm = s => s.toLowerCase()
  .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
  .replace(/[@4]/g, 'a').replace(/0/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/[$5]/g, 's').replace(/7/g, 't');
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text, words) => {
  const list = words.map(w => esc(w.toLowerCase().trim())).filter(Boolean);
  if (!list.length) return false;
  return new RegExp(`(?:^|[^a-z])(?:${list.join('|')})(?:s|es|ed|ing|er|ers|y)?(?=[^a-z]|$)`).test(text);
};
const hostMatches = (host, d) => host === d || host.endsWith('.' + d);

const spamLog = new Map();

function detect(msg, a, opts = {}) {
  const c = msg.content || '';

  if (a.spam.enabled && !opts.edit) {
    const key = msg.guildId + msg.author.id, now = Date.now();
    const arr = (spamLog.get(key) || []).filter(t => now - t < a.spam.seconds * 1000);
    arr.push(now); spamLog.set(key, arr);
    if (arr.length >= a.spam.messages) { spamLog.delete(key); return 'Spamming'; }
  }
  if (!c) return null;

  if ((a.invite.enabled || a.link.enabled) && INVITE_RE.test(c)) return 'Discord invite links';

  const hosts = findHosts(c);
  const n = norm(c);
  if (a.nsfw.enabled) {
    if (hosts.some(h => NSFW_DOMAINS.some(d => hostMatches(h, d)) || NSFW_TLDS.includes(h.split('.').pop()))) return 'NSFW links';
    if (hasWord(n, a.nsfw.words)) return 'NSFW content';
  }
  if (a.link.enabled && hosts.some(h => !a.link.allow.some(d => hostMatches(h, d)))) return 'Links';
  if (a.swear.enabled && hasWord(n, a.swear.words)) return 'Profanity';
  if (a.caps.enabled && c.length >= a.caps.minLength) {
    const letters = c.replace(/[^a-z]/gi, '');
    if (letters.length >= a.caps.minLength && letters.replace(/[^A-Z]/g, '').length / letters.length >= a.caps.percent / 100) return 'Excessive caps';
  }
  return null;
}

exports.detect = detect;
exports.hasWord = hasWord;
exports.norm = norm;

exports.check = async (msg, g, opts = {}) => {
  const a = g.automod, m = msg.member;
  if (!a || !m || !['link', 'invite', 'swear', 'nsfw', 'spam', 'caps'].some(k => a[k]?.enabled)) return false;
  if (isStaff(m) || isWhitelisted(msg.guild, msg.author.id)) return false;
  // Channel, its category, or (for threads/forum posts) the parent channel and that channel's category
  const where = [msg.channelId, msg.channel.parentId, msg.channel.parent?.parentId].filter(Boolean);
  if (a.bypassUsers?.includes(msg.author.id)) return false;
  if (where.some(id => a.bypassChannels.includes(id)) || m.roles.cache.some(r => a.bypassRoles.includes(r.id))) return false;

  const reason = detect(msg, a, opts);
  if (!reason) return false;

  if (reason === 'Spamming') {
    const recent = await msg.channel.messages.fetch({ limit: 20 }).catch(() => null);
    const mine = recent?.filter(x => x.author.id === msg.author.id && Date.now() - x.createdTimestamp < (a.spam.seconds + 5) * 1000);
    if (mine?.size) await msg.channel.bulkDelete(mine, true).catch(() => {});
  }
  await msg.delete().catch(() => {});
  // Violations count as warnings on the ladder (3 warnings -> 3 timeouts -> 3 kicks -> ban). One warning per user per minute.
  const filter = { 'Links': 'link', 'Discord invite links': 'invite', 'Profanity': 'swear', 'NSFW content': 'nsfw', 'NSFW links': 'nsfw', 'Spamming': 'spam', 'Excessive caps': 'caps' }[reason];
  const lad = a.ladder || { enabled: true, skip: ['caps'] };
  let warned = null;
  if (lad.enabled !== false && !(lad.skip || []).includes(filter)) {
    const ck = msg.guildId + msg.author.id;
    if ((ladderCool.get(ck) || 0) < Date.now()) {
      ladderCool.set(ck, Date.now() + 60000);
      warned = await applyWarning(msg.guild, msg.author, { reason: `Auto-mod: ${reason}`, by: msg.guild.members.me.id, byLabel: 'Auto-mod', member: m, source: 'automod' }).catch(e => { console.error('Ladder warning failed:', e.message); return null; });
    }
  } else if (a.timeoutMin > 0 && m.moderatable) m.timeout(a.timeoutMin * 60000, `Auto-mod: ${reason}`).catch(() => {});
  msg.channel.send(`🚫 ${msg.author}, that isn't allowed here (${reason}).${warned ? ` ⚠️ Warning ${warned.n}/${warned.total}.` : ''}`).then(w => setTimeout(() => w.delete().catch(() => {}), 6000)).catch(() => {});
  if (reason === 'Profanity' && a.swearDisconnect && m.voice?.channel) m.voice.disconnect('Auto-mod: profanity').catch(() => {});

  const e = new EmbedBuilder().setColor('Orange').setTitle('🛡️ Auto-mod').setTimestamp()
    .addFields({ name: 'User', value: `${msg.author} (${msg.author.id})`, inline: true }, { name: 'Channel', value: `${msg.channel}`, inline: true }, { name: 'Reason', value: reason }, ...(warned ? [{ name: 'Ladder', value: `${warned.step.name} (${warned.n}/${warned.total})` }] : []));
  if (reason !== 'Spamming' && msg.content) e.addFields({ name: 'Message', value: '```' + msg.content.replace(/```/g, "'''").slice(0, 500) + '```' });
  log(msg.guild, e);
  return true;
};
