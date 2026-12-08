// Bulletin board: staff post notices as embeds in one channel; notices can expire automatically
const { EmbedBuilder, Events } = require('discord.js');
const db = require('./db');

module.exports = client => {
  const noticeEmbed = p => {
    const e = new EmbedBuilder().setColor(p.color || 'Blue').setTitle(`📌 ${p.title}`).setDescription(p.text)
      .setFooter({ text: `Notice #${p.id} • Posted by ${p.byName}` }).setTimestamp(p.at);
    if (p.expiresAt) e.addFields({ name: 'Expires', value: `<t:${Math.floor(p.expiresAt / 1000)}:R>` });
    return e;
  };
  const channelOf = guild => {
    const b = db.guild(guild.id).bulletin;
    const ch = b.channel && guild.channels.cache.get(b.channel);
    if (!ch) throw new Error('No bulletin board channel yet — an admin needs to run `/bulletin setup` (or `/setup`).');
    return ch;
  };

  async function post(guild, user, { title, text, color, days, roleId }) {
    const ch = channelOf(guild), b = db.guild(guild.id).bulletin, id = ++b.counter;
    const p = { id, title, text, color: color || 'Blue', by: user.id, byName: user.username || user.tag, at: Date.now(), expiresAt: days ? Date.now() + days * 86400000 : null };
    const msg = await ch.send({ content: roleId ? `<@&${roleId}>` : undefined, allowedMentions: { roles: roleId ? [roleId] : [] }, embeds: [noticeEmbed(p)] });
    p.messageId = msg.id; b.posts[id] = p; db.save();
    return { p, ch };
  }
  async function edit(guild, id, { title, text }) {
    const b = db.guild(guild.id).bulletin, p = b.posts[id];
    if (!p) throw new Error(`There is no notice #${id}.`);
    if (title) p.title = title;
    if (text) p.text = text;
    const msg = await guild.channels.cache.get(b.channel)?.messages.fetch(p.messageId).catch(() => null);
    if (!msg) throw new Error('I could not find the original message (was it deleted?).');
    await msg.edit({ embeds: [noticeEmbed(p)] });
    db.save(); return p;
  }
  async function remove(guild, id) {
    const b = db.guild(guild.id).bulletin, p = b.posts[id];
    if (!p) throw new Error(`There is no notice #${id}.`);
    const msg = await guild.channels.cache.get(b.channel)?.messages.fetch(p.messageId).catch(() => null);
    await msg?.delete().catch(() => {});
    delete b.posts[id]; db.save(); return p;
  }
  async function sweep() {
    for (const guild of client.guilds.cache.values()) {
      const b = db.guild(guild.id).bulletin;
      for (const p of Object.values(b.posts)) if (p.expiresAt && p.expiresAt <= Date.now()) await remove(guild, p.id).catch(() => {});
    }
  }
  client.bulletin = { post, edit, remove, sweep, noticeEmbed };
  client.once(Events.ClientReady, () => setInterval(sweep, 10 * 60 * 1000));
};
