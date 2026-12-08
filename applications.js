const { ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { isStaff, staffRoleIds } = require('./util');

module.exports = client => {
  const active = new Set();

  client.on(Events.InteractionCreate, async i => {
    if (!i.isButton() || !i.guild) return;
    if (i.customId === 'app_start') return start(i);
    if (/^app_(accept|deny):/.test(i.customId)) return review(i);
  });

  async function start(i) {
    const a = db.guild(i.guildId).apps, key = i.guildId + i.user.id;
    if (!a.open || !a.questions.length || !a.category)
      return i.reply({ content: 'Applications are closed or not set up.', ephemeral: true });
    if (active.has(key)) return i.reply({ content: 'You already have an application in progress.', ephemeral: true });
    active.add(key);
    const ch = await i.guild.channels.create({
      name: styled(i.guild, 'text', 'app', '📝', [i.user.username]), type: ChannelType.GuildText, parent: a.category,
      permissionOverwrites: [
        { id: i.guild.id, deny: ['ViewChannel'] },
        { id: i.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
        { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ManageChannels'] },
        ...staffRoleIds(i.guild).map(id => ({ id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] })),
      ],
    }).catch(() => null);
    if (!ch) { active.delete(key); return i.reply({ content: 'Could not create your application channel.', ephemeral: true }); }
    await i.reply({ content: `📝 Your application: ${ch}`, ephemeral: true });

    const answers = [], questions = [...a.questions];
    try {
      for (const [n, q] of questions.entries()) {
        await ch.send(`**Question ${n + 1}/${questions.length}:** ${q}`);
        const col = await ch.awaitMessages({ filter: m => m.author.id === i.user.id, max: 1, time: 15 * 60000, errors: ['time'] });
        const m = col.first();
        answers.push((m.content + (m.attachments.size ? '\n' + m.attachments.map(x => x.url).join('\n') : '')).slice(0, 1000) || '*(empty)*');
      }
    } catch {
      await ch.send('⌛ Timed out — application cancelled.').catch(() => {});
      active.delete(key); return setTimeout(() => ch.delete().catch(() => {}), 5000);
    }
    await ch.send('✅ Application submitted! This channel will close shortly.');

    const embeds = [];
    for (let s = 0; s < questions.length; s += 4) {
      const e = new EmbedBuilder().setColor('Blue');
      if (s === 0) e.setTitle(`📋 Application — ${i.user.tag}`).setDescription(`${i.user} (${i.user.id})`).setThumbnail(i.user.displayAvatarURL());
      questions.slice(s, s + 4).forEach((q, k) => e.addFields({ name: `Q${s + k + 1}: ${q}`.slice(0, 256), value: answers[s + k] }));
      embeds.push(e);
    }
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`app_accept:${i.user.id}`).setLabel('Accept').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`app_deny:${i.user.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger));
    const out = i.guild.channels.cache.get(a.logChannel);
    for (let s = 0; s < embeds.length; s += 10) {
      const last = s + 10 >= embeds.length;
      await out?.send({ embeds: embeds.slice(s, s + 10), components: last ? [row] : [] }).catch(() => {});
    }
    active.delete(key);
    setTimeout(() => ch.delete().catch(() => {}), 8000);
  }

  async function review(i) {
    if (!isStaff(i.member)) return i.reply({ content: 'Staff only.', ephemeral: true });
    const [action, uid] = i.customId.split(':'), accept = action === 'app_accept';
    await i.update({ components: [] });
    await i.followUp(`${accept ? '✅ Accepted' : '❌ Denied'} by ${i.user} — <@${uid}>`);
    (await client.users.fetch(uid).catch(() => null))?.send(`Your application in **${i.guild.name}** was **${accept ? 'accepted 🎉' : 'denied'}**.`).catch(() => {});
    const role = db.guild(i.guildId).apps.acceptRole;
    if (accept && role) {
      const member = await i.guild.members.fetch(uid).catch(() => null);
      if (!member) await i.followUp({ content: '⚠️ The applicant has left the server, so I couldn\'t give them the role.', ephemeral: true });
      else await member.roles.add(role, 'Application accepted')
        .then(() => i.followUp({ content: `✅ Gave <@${uid}> the <@&${role}> role.`, allowedMentions: { parse: [] } }))
        .catch(e => i.followUp({ content: `⚠️ I couldn't give the role (${e.message}). Move my role above <@&${role}>.`, ephemeral: true }));
    } else if (accept) await i.followUp({ content: 'ℹ️ No accept role is set — use `/apps acceptrole` to give accepted applicants a role automatically.', ephemeral: true });
  }
};
