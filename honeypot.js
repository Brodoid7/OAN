// Honeypot: a trap channel. Anyone who posts in it has the message deleted, gets a DM, is banned, and the event is logged.
const { ChannelType, EmbedBuilder, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { isStaff, isWhitelisted, staffRoleIds, log, record } = require('./util');

// The warning shown in the honeypot channel
const trapEmbed = () => new EmbedBuilder().setColor('Red').setTitle('⚠️ STOP · DO NOT POST IN THIS CHANNEL ⚠️')
  .setDescription('This channel is a trap. Anyone who posts here is removed from the server automatically, with no warning, no appeal timer, and no exceptions for staff.')
  .addFields(
    { name: '⚠️ Why this channel exists', value: 'Honeypot channels are invisible to real members who read the rules. They exist to catch **compromised accounts**, **scrapers**, and **raid bots** that blast every visible channel the moment they get in.' },
    { name: '❌ What happens if you post', value: '> Your message is deleted instantly.\n> Your account is **banned** from the server.\n> The event is logged to the security audit trail.\n> Server staff are notified.' },
    { name: '✅ If you are a real member', value: 'Simply do not send anything here. Go back to a normal channel and carry on. You will never be asked to post in this channel by legitimate staff.' },
    { name: '❓ If you were told to post here', value: 'Someone is trying to get you banned. Report the message that sent you here to a moderator immediately.' })
  .setFooter({ text: 'Honeypot' });

// The DM sent to someone who triggers it
const banEmbed = name => new EmbedBuilder().setColor('Red').setTitle('🔨 You Have Been Banned')
  .setDescription(`You were automatically banned from **${name}** because you sent a message in the server's honeypot channel.`)
  .addFields(
    { name: '🪤 Why did this happen?', value: 'The honeypot channel is specifically designed to detect bots, compromised accounts, raiders, and automated activity.' },
    { name: '📋 What happened?', value: '🗑️ Your message was detected and removed\n🔨 Your account was automatically banned\n📝 The incident was recorded in the security logs\n🚫 No further action is required from you' })
  .setFooter({ text: `If you believe this was a mistake, please contact the ${name} moderation team through the server's official support/automations.` });

module.exports = client => {
  const nameOf = guild => db.guild(guild.id).honeypot.name || guild.name;

  async function sendLog(guild, embed, h) {
    const ch = guild.channels.cache.get(h.logChannel);
    if (ch) record(guild.id, embed);
    const ping = h.pingRole ? `<@&${h.pingRole}>` : undefined;
    if (ch) return ch.send({ content: ping, allowedMentions: { roles: h.pingRole ? [h.pingRole] : [] }, embeds: [embed] }).catch(() => {});
    log(guild, embed);                                           // fall back to the main security log (records itself)
  }

  async function trigger(msg, { test = false } = {}) {
    const guild = msg.guild, h = db.guild(guild.id).honeypot, user = msg.author;
    const content = msg.content || '', files = msg.attachments?.size || 0;
    if (!test) await msg.delete().catch(() => {});
    const dm = await user.send({ embeds: [banEmbed(nameOf(guild))] }).then(() => true).catch(() => false);
    let result;
    if (test) result = '🧪 Test only — nobody was banned';
    else {
      try {
        await guild.members.ban(user.id, { reason: `Honeypot: posted in #${msg.channel.name}`, deleteMessageSeconds: Math.min(h.purgeHours, 168) * 3600 });
        h.caught++; result = '🔨 Banned';
      } catch (e) {
        result = `⚠️ Could not ban (${e.message}). Their role is probably above mine.`;
        const m = msg.member;
        if (m?.moderatable) { await m.timeout(28 * 24 * 3600 * 1000, 'Honeypot').then(() => { result += ' Timed out for 28 days instead.'; }).catch(() => {}); }
      }
      db.save();
    }
    const age = Math.floor(user.createdTimestamp / 1000);
    await sendLog(guild, new EmbedBuilder().setColor(test ? 'Blue' : 'Red').setTitle(`🪤 Honeypot ${test ? 'test' : 'triggered'}`)
      .addFields({ name: 'User', value: `${user} (${user.id})`, inline: true }, { name: 'Channel', value: `<#${msg.channelId}>`, inline: true },
        { name: 'Account created', value: `<t:${age}:R>`, inline: true },
        { name: 'Message', value: '```' + (content ? content.replace(/```/g, "'''").slice(0, 500) : '(no text)') + '```' + (files ? `\n📎 ${files} attachment(s)` : '') },
        { name: 'Result', value: result }, { name: 'DM', value: dm ? 'Delivered' : 'Closed / failed', inline: true }).setTimestamp(), h);
  }

  client.on(Events.MessageCreate, async msg => {
    if (!msg.guild || msg.author.bot) return;
    const h = db.guild(msg.guildId).honeypot;
    if (!h.enabled || !h.channels.includes(msg.channelId)) return;
    if (msg.author.id === msg.guild.ownerId) return;                                   // the owner can't be banned
    if (h.exemptStaff && msg.member && (isStaff(msg.member) || isWhitelisted(msg.guild, msg.author.id))) return;
    trigger(msg).catch(e => console.error('Honeypot error:', e));
  });

  // Posts the warning in a channel and registers it as a trap
  async function arm(guild, channel, warn) {
    const h = db.guild(guild.id).honeypot;
    if (!h.channels.includes(channel.id)) h.channels.push(channel.id);
    await channel.send({ embeds: [trapEmbed()] }).catch(() => warn.push(`Could not post the warning in ${channel}.`));
    db.save();
  }

  async function setup(guild, { channel, logChannel, pingRole, name }) {
    const g = db.guild(guild.id), h = g.honeypot, me = guild.members.me, made = [], warn = [];
    const bot = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages'] };
    const staff = staffRoleIds(guild).map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory'] }));
    let trap = channel;
    if (!trap) {
      trap = await guild.channels.create({ name: styled(guild, 'text', 'do not post', '⛔'), type: ChannelType.GuildText, position: 0, topic: 'HONEYPOT — do not post here. You will be banned.', reason: 'Honeypot setup',
        permissionOverwrites: [{ id: guild.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] }, bot] }).catch(e => { warn.push(`Could not create the honeypot channel: ${e.message}`); return null; });
      if (trap) made.push(`${trap}`);
    }
    let logCh = logChannel || (h.logChannel && guild.channels.cache.get(h.logChannel));
    if (!logCh) {
      logCh = await guild.channels.create({ name: styled(guild, 'text', 'honeypot logs', '🪤'), type: ChannelType.GuildText, reason: 'Honeypot setup',
        permissionOverwrites: [{ id: guild.id, deny: ['ViewChannel'] }, bot, ...staff] }).catch(e => { warn.push(`Could not create the log channel: ${e.message}`); return null; });
      if (logCh) made.push(`${logCh}`);
    }
    if (logCh) h.logChannel = logCh.id;
    if (pingRole) h.pingRole = pingRole.id;
    if (name) h.name = name;
    h.enabled = true;
    if (trap) await arm(guild, trap, warn);
    const need = ['BanMembers', 'ManageMessages'];
    const missing = me.permissions.has('Administrator') ? [] : need.filter(p => !me.permissions.has(p));
    if (missing.length) warn.push(`I'm missing permissions: ${missing.join(', ')}`);
    db.save();
    return { trap, logCh, made, warn };
  }

  client.honeypot = {
    setup, arm,
    test: (guild, user, channel) => trigger({ guild, author: user, channelId: channel.id, channel, content: 'This is a test message', attachments: { size: 0 }, member: null }, { test: true }),
    banEmbed, trapEmbed,
  };
};
