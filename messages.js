const { Events, EmbedBuilder } = require('discord.js');
const db = require('./db');

module.exports = client => {
  const cooldown = new Map();
  const tmp = (p, ms = 6000) => p.then(m => setTimeout(() => m.delete().catch(() => {}), ms)).catch(() => {});

  client.on(Events.MessageCreate, async msg => {
    if (msg.author.bot || !msg.guild || db.isBlacklisted(msg.author.id)) return;
    const g = db.guild(msg.guildId);
    if (g.honeypot.enabled && g.honeypot.channels.includes(msg.channelId)) return;   // the honeypot module handles these

    // AFK
    if (g.afk[msg.author.id]) {
      delete g.afk[msg.author.id]; db.save();
      tmp(msg.reply(`👋 Welcome back ${msg.author}, I removed your AFK.`));
    }
    for (const u of msg.mentions.users.values())
      if (g.afk[u.id] && u.id !== msg.author.id)
        msg.reply({ content: `💤 **${u.username}** is AFK: ${g.afk[u.id].reason} (<t:${Math.floor(g.afk[u.id].since / 1000)}:R>)`, allowedMentions: { parse: [] } }).catch(() => {});

    // Auto-reply (plain text, or a small embed that points to a channel)
    const norm = x => x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
    const text = norm(msg.content);
    for (const [n, r] of g.autoresponses.entries()) {
      const parts = r.trigger.split('|').map(norm).filter(Boolean);
      if (!parts.some(t => (r.exact ? text === t : text.includes(t)))) continue;
      const key = `${msg.channelId}:${n}`;
      if ((cooldown.get(key) || 0) > Date.now()) break;
      cooldown.set(key, Date.now() + 30000);
      const target = r.channelId ? `<#${r.channelId}>` : null;
      const body = target && r.response.includes('{channel}') ? r.response.replace(/\{channel\}/g, target) : r.response + (target ? `\n\n➡️ ${target}` : '');
      const payload = (r.embed || r.title || r.channelId)
        ? { embeds: [new EmbedBuilder().setColor('Blue').setTitle(r.title || '💡 Looking for something?').setDescription(body)] }
        : { content: body };
      msg.reply({ ...payload, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
      break;
    }
  });
};
