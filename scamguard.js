// Scam and compromised-account detection: scam wording + links, lookalike domains, mass pings, and the same message
// spread across several channels. Deletes every copy and times out (or bans) the account.
const { EmbedBuilder, Events } = require('discord.js');
const db = require('./db');
const { isStaff, isWhitelisted, log } = require('./util');

const SAFE = ['discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discord.media', 'discord.new', 'discordstatus.com', 'discord.gift', 'steampowered.com', 'steamcommunity.com', 'steamstatic.com', 'store.steampowered.com'];
const LOOKALIKE = /d[i1l]s[ck]o?r[dcl]|disc[o0]rd|discrod|dlscord|discorcl|discord-?(gift|nitro|app|gifts|free)|(gift|nitro|free)-?discord|stearn|steamcommunnity|steam-?(comm|gift|nitro|trade)|nitro/i;
const SCAM_WORDS = /(free\s*nitro|nitro\s*(gift|giveaway|for\s*free)|gift\s*from|claim\s*(your|ur)|airdrop|wallet|crypto|giveaway|steam\s*gift|(you|u)\s*(have\s*)?(been\s*)?(gifted|selected|won)|verify\s*(your\s*)?account|account\s*(will\s*be\s*)?(banned|disabled)|limited\s*time|trade\s*offer|case\s*opening|scan\s*(the\s*)?qr|\$\s?\d{2,}\s*(usd|gift|bonus)|click\s*(here|the\s*link))/i;
const FILE_EXT = /\.(png|jpe?g|gif|webp|mp4|mov|webm|txt|js|json|pdf|zip|mp3|wav|md|html?|css|py|rar|exe)$/i;
const HOST_RE = /\b(?:https?:\/\/|www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[\/?#]\S*)?/gi;

const hostsIn = t => [...new Set([...String(t).matchAll(HOST_RE)].map(m => m[1].toLowerCase()).filter(h => !FILE_EXT.test(h)))];
const base = h => h.split('.').slice(-2).join('.');
const isSafe = (h, allow) => [...SAFE, ...allow].some(d => h === d || h.endsWith('.' + d));
const lookalike = (h, allow) => !isSafe(h, allow) && LOOKALIKE.test(h);

module.exports = client => {
  const seen = new Map();                         // userId -> [{ ch, key, t, msg }]
  const acted = new Map();

  client.on(Events.MessageCreate, async msg => {
    if (!msg.guild || msg.author.bot || !msg.member) return;
    const g = db.guild(msg.guildId), cfg = g.scam;
    if (!cfg.enabled || isStaff(msg.member) || isWhitelisted(msg.guild, msg.author.id)) return;
    if ((acted.get(msg.guildId + msg.author.id) || 0) > Date.now()) return;
    const text = msg.content || '', allow = [...(cfg.allowDomains || []), ...(g.automod?.link?.allow || [])];
    const hosts = hostsIn(text).filter(h => !isSafe(h, allow) || LOOKALIKE.test(h)), link = hostsIn(text).length > 0;
    let score = 0; const why = [];

    if (link && SCAM_WORDS.test(text)) { score += 45; why.push('scam wording together with a link'); }
    const fake = hostsIn(text).find(h => lookalike(h, allow));
    if (fake) { score += 70; why.push(`lookalike link (${fake})`); }
    if (link && /@(everyone|here)/.test(text)) { score += 20; why.push('mass ping with a link'); }

    // the same message in several channels in a minute
    const key = (hostsIn(text).sort().join(',') || text.toLowerCase().replace(/\s+/g, ' ').trim()).slice(0, 160);
    const list = (seen.get(msg.author.id) || []).filter(e => Date.now() - e.t < 60000);
    list.push({ ch: msg.channelId, key, t: Date.now(), msg }); seen.set(msg.author.id, list);
    if (key.length > 8) {
      const chans = new Set(list.filter(e => e.key === key).map(e => e.ch)).size;
      if (chans >= 3) { score += 60; why.push(`the same message in ${chans} channels`); }
      else if (chans === 2 && link) { score += 30; why.push('the same link in 2 channels'); }
    }
    if (score) {
      if (Date.now() - msg.author.createdTimestamp < 7 * 86400000) { score += 15; why.push('account is under a week old'); }
      if (msg.member.joinedTimestamp && Date.now() - msg.member.joinedTimestamp < 86400000) { score += 10; why.push('joined in the last 24 hours'); }
    }
    if (score < 60) return;

    acted.set(msg.guildId + msg.author.id, Date.now() + 60000);
    const copies = list.filter(e => e.key === key || e.msg.id === msg.id).map(e => e.msg);
    await Promise.allSettled(copies.map(m => m.delete()));
    let result;
    try {
      if (cfg.action === 'ban') { await msg.guild.members.ban(msg.author.id, { reason: 'Scam guard', deleteMessageSeconds: 3600 }); result = '🔨 Banned (last hour of messages deleted)'; }
      else if (cfg.action === 'kick') { await msg.member.kick('Scam guard'); result = '👢 Kicked'; }
      else {
        await msg.author.send({ embeds: [new EmbedBuilder().setColor('Red').setTitle(`⚠️ Your account was restricted in ${msg.guild.name}`)
          .setDescription('You posted something that looks like a scam, which usually means the account has been **compromised**.\n\n**What to do now:**\n• Change your Discord password\n• Turn on two-factor authentication\n• Remove any apps you do not recognise (User Settings → Authorized Apps)\n• Contact the staff team when your account is secure')] }).catch(() => {});
        await msg.member.timeout((cfg.timeoutDays || 28) * 86400000, 'Scam guard'); result = `🔇 Timed out for ${cfg.timeoutDays || 28} days`;
      }
    } catch (e) { result = `⚠️ Could not apply the action (${e.message})`; }
    cfg.caught++; db.save();
    log(msg.guild, new EmbedBuilder().setColor('DarkRed').setTitle('🚨 Scam guard — possible compromised account')
      .addFields({ name: 'User', value: `${msg.author} (${msg.author.id})`, inline: true }, { name: 'Score', value: String(score), inline: true }, { name: 'Messages removed', value: String(copies.length), inline: true },
        { name: 'Why', value: why.map(x => `• ${x}`).join('\n') }, { name: 'Action', value: result }, { name: 'Message', value: '```' + (text.replace(/```/g, "'''").slice(0, 300) || '(no text)') + '```' }).setTimestamp());
  });
  setInterval(() => { const now = Date.now(); for (const [k, v] of seen) { const l = v.filter(e => now - e.t < 60000); l.length ? seen.set(k, l) : seen.delete(k); } for (const [k, t] of acted) if (t < now) acted.delete(k); }, 30000).unref();
};
module.exports.hostsIn = hostsIn; module.exports.lookalike = lookalike;
