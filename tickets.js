const { ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { isStaff, staffRoleIds, log } = require('./util');

const pad = n => String(n).padStart(4, '0');

async function transcript(channel) {
  const all = []; let before;
  for (let n = 0; n < 5; n++) {                                   // up to 500 messages
    const batch = await channel.messages.fetch({ limit: 100, before }).catch(() => null);
    if (!batch?.size) break;
    const arr = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    all.push(...arr); before = arr[0].id;                         // oldest message in this batch
    if (batch.size < 100) break;
  }
  all.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const lines = all.map(m => `[${new Date(m.createdTimestamp).toISOString()}] ${m.author.tag}: ${m.content}${m.attachments.size ? ' ' + m.attachments.map(a => a.url).join(' ') : ''}`);
  return Buffer.from(lines.join('\n') || '(no messages)', 'utf8');
}

async function closeTicket(client, channel, closer, reason) {
  const t = db.guild(channel.guild.id).tickets, info = t.open[channel.id];
  if (!info) return false;
  delete t.open[channel.id]; db.save();
  const file = new AttachmentBuilder(await transcript(channel), { name: `ticket-${pad(info.num)}.txt` });
  const embed = new EmbedBuilder().setColor('Grey').setTitle(`🎫 Ticket #${info.num} closed`).setTimestamp()
    .addFields({ name: 'Opened by', value: `<@${info.userId}>`, inline: true }, { name: 'Closed by', value: `${closer}`, inline: true },
      { name: 'Claimed by', value: info.claimedBy ? `<@${info.claimedBy}>` : 'Nobody', inline: true }, { name: 'Reason', value: reason || 'No reason given' });
  channel.guild.channels.cache.get(t.logChannel)?.send({ embeds: [embed], files: [file] }).catch(() => {});
  (await client.users.fetch(info.userId).catch(() => null))?.send({ content: `Your ticket in **${channel.guild.name}** was closed. Here is the transcript.`, files: [file] }).catch(() => {});
  await channel.send('🔒 This ticket will be deleted in 5 seconds…').catch(() => {});
  setTimeout(() => channel.delete().catch(() => {}), 5000);
  return true;
}

async function requestClose(client, channel, by) {
  const info = db.guild(channel.guild.id).tickets.open[channel.id];
  if (!info) return null;
  await channel.send({
    content: `<@${info.userId}>`, allowedMentions: { users: [info.userId] },
    embeds: [new EmbedBuilder().setColor('Orange').setTitle('🔒 Close requested')
      .setDescription(`${by} would like to close this ticket. If your issue is resolved, press **Close** below. If you still need help, just reply here.`)],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('ticket_close').setLabel('Close ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger))],
  }).catch(() => {});
  const user = await client.users.fetch(info.userId).catch(() => null);
  const dm = await user?.send(`📩 **${channel.guild.name}** — staff would like to close your ticket #${info.num}.\nIf your issue is solved, you can close it here: https://discord.com/channels/${channel.guild.id}/${channel.id}\nIf you still need help, just reply in the ticket.`)
    .then(() => true).catch(() => false);
  return { dm: !!dm };
}

module.exports = client => {
  client.on(Events.InteractionCreate, async i => {
    if (!i.isButton() || !i.guild || !i.customId.startsWith('ticket_')) return;
    const t = db.guild(i.guildId).tickets;

    if (i.customId === 'ticket_open') {
      if (!t.category) return i.reply({ content: 'Tickets are not set up yet — ask an admin to run `/setup`.', ephemeral: true });
      const mine = Object.entries(t.open).find(([, x]) => x.userId === i.user.id);
      if (mine) return i.reply({ content: `You already have an open ticket: <#${mine[0]}>`, ephemeral: true });
      const num = ++t.counter;
      const ch = await i.guild.channels.create({
        name: styled(i.guild, 'text', 'ticket', '🎫', [pad(num), i.user.username]), type: ChannelType.GuildText, parent: t.category, topic: `Ticket #${num} • ${i.user.id}`,
        permissionOverwrites: [
          { id: i.guild.id, deny: ['ViewChannel'] },
          { id: i.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles'] },
          { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ManageChannels', 'EmbedLinks'] },
          ...staffRoleIds(i.guild).map(id => ({ id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles'] })),
        ],
      }).catch(() => null);
      if (!ch) { t.counter--; return i.reply({ content: 'I could not create your ticket (missing permissions).', ephemeral: true }); }
      t.open[ch.id] = { userId: i.user.id, num, claimedBy: null, at: Date.now() }; db.save();
      await ch.send({
        content: `${i.user}`, allowedMentions: { users: [i.user.id] },
        embeds: [new EmbedBuilder().setColor('Blue').setTitle(`🎫 Ticket #${num}`).setDescription('Thanks for opening a ticket. Please describe your issue and a member of staff will be with you shortly.')],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('ticket_claim').setLabel('Claim').setEmoji('✋').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('ticket_closereq').setLabel('Request close').setEmoji('📩').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('ticket_close').setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Danger))],
      }).catch(() => {});
      return i.reply({ content: `🎫 Your ticket: ${ch}`, ephemeral: true });
    }

    const info = t.open[i.channelId];
    if (!info) return i.reply({ content: 'This is not an open ticket.', ephemeral: true });
    if (i.customId === 'ticket_claim') {
      if (!isStaff(i.member)) return i.reply({ content: 'Staff only.', ephemeral: true });
      if (info.claimedBy) return i.reply({ content: `Already claimed by <@${info.claimedBy}>.`, ephemeral: true });
      info.claimedBy = i.user.id; db.save();
      return i.reply({ content: `✋ ${i.user} has claimed this ticket.`, allowedMentions: { parse: [] } });
    }
    if (i.customId === 'ticket_closereq') {
      if (!isStaff(i.member)) return i.reply({ content: 'Staff only.', ephemeral: true });
      const r = await requestClose(client, i.channel, i.user);
      return i.reply({ content: r?.dm ? '📩 Close request sent — the member was also notified by DM.' : '📩 Close request posted, but the member has DMs closed.', ephemeral: true });
    }
    if (i.customId === 'ticket_close') {
      if (!isStaff(i.member) && i.user.id !== info.userId) return i.reply({ content: 'Only staff or the ticket owner can close this.', ephemeral: true });
      await i.reply({ content: 'Closing…', ephemeral: true });
      closeTicket(client, i.channel, i.user, '').catch(console.error);
    }
  });
  client.closeTicket = (channel, closer, reason) => closeTicket(client, channel, closer, reason);
  client.requestTicketClose = (channel, by) => requestClose(client, channel, by);
};
