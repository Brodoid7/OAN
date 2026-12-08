// Ban appeals: a banned person presses the Appeal button (in an appeals server, or from a DM with the bot), fills in a short
// form, staff get it with Accept / Deny buttons, and an accepted appeal unbans them and DMs the result.
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, AuditLogEvent, ChannelType, Events } = require('discord.js');
const db = require('./db');
const { isStaff, isAdmin, isWhitelisted, staffRoleIds, log } = require('./util');
const { styled } = require('./style');

const canUnban = m => !!m && (isAdmin(m) || isWhitelisted(m.guild, m.id) || m.permissions.has('BanMembers'));
const panelRow = () => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('appeal_start').setLabel('Submit a ban appeal').setEmoji('📨').setStyle(ButtonStyle.Primary));

module.exports = client => {
  const cool = new Map();

  // Servers (that take appeals through me) where this person is banned
  async function bannedIn(userId) {
    const out = [];
    for (const guild of client.guilds.cache.values()) {
      const a = db.guild(guild.id).appeals;
      if (!a.channel || !a.open) continue;
      const ban = await guild.bans.fetch({ user: userId, force: true }).catch(() => null);
      if (ban) out.push({ guild, ban });
    }
    return out;
  }
  const blocker = (a, userId) => {
    if (Object.values(a.items).some(x => x.userId === userId && x.status === 'pending')) return 'You already have an appeal waiting for review.';
    if ((a.cooldowns[userId] || 0) > Date.now()) return `You can appeal again <t:${Math.floor(a.cooldowns[userId] / 1000)}:R>.`;
    return null;
  };
  const form = gid => new ModalBuilder().setCustomId(`appeal_form:${gid}`).setTitle('Ban appeal').addComponents(
    ...[['q1', 'Why were you banned? (in your own words)', 500, true], ['q2', 'Why should we unban you?', 800, true], ['q3', 'Anything else we should know?', 500, false]].map(([id, label, max, req]) =>
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Paragraph).setRequired(req).setMaxLength(max))));

  async function start(i) {
    const found = await bannedIn(i.user.id);
    if (!found.length) return i.reply({ content: "I couldn't find a ban for you in any server that takes appeals through me. If you were banned somewhere else, please contact that server's staff.", ephemeral: true });
    const notes = [], ready = [];
    for (const f of found) { const b = blocker(db.guild(f.guild.id).appeals, i.user.id); b ? notes.push(`**${f.guild.name}** — ${b}`) : ready.push(f); }
    if (!ready.length) return i.reply({ content: notes.join('\n'), ephemeral: true });
    if (ready.length === 1) return i.showModal(form(ready[0].guild.id));
    return i.reply({ content: 'You are banned in more than one server. Which appeal is this for?', ephemeral: true, components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('appeal_pick').setPlaceholder('Choose a server').addOptions(ready.slice(0, 25).map(f => ({ label: f.guild.name.slice(0, 100), value: f.guild.id }))))] });
  }

  const formEmbed = (it, state) => new EmbedBuilder().setColor(state === 'accepted' ? 'Green' : state === 'denied' ? 'Red' : 'Orange')
    .setTitle(`📨 Ban appeal #${it.id}${state ? ` — ${state.toUpperCase()}` : ''}`)
    .addFields({ name: 'User', value: `<@${it.userId}> (${it.userTag}) • \`${it.userId}\``, inline: false },
      { name: 'Ban reason', value: (it.banReason || 'No reason given').slice(0, 500) }, { name: 'Banned by', value: it.bannedBy ? `<@${it.bannedBy}>` : 'unknown', inline: true },
      { name: 'Account created', value: `<t:${Math.floor(it.created / 1000)}:R>`, inline: true },
      { name: 'Why they were banned (their words)', value: it.answers.q1.slice(0, 1000) }, { name: 'Why we should unban them', value: it.answers.q2.slice(0, 1000) },
      ...(it.answers.q3 ? [{ name: 'Anything else', value: it.answers.q3.slice(0, 1000) }] : []),
      ...(it.reason ? [{ name: 'Decision reason', value: it.reason }] : []), ...(it.by ? [{ name: 'Decided by', value: `<@${it.by}>` }] : [])).setTimestamp();

  async function submit(i, gid) {
    const guild = client.guilds.cache.get(gid), a = guild && db.guild(gid).appeals;
    if (!guild || !a?.open) return i.reply({ content: 'Appeals are closed for that server.', ephemeral: true });
    const ban = await guild.bans.fetch({ user: i.user.id, force: true }).catch(() => null);
    if (!ban) return i.reply({ content: 'You are not banned from that server any more.', ephemeral: true });
    const b = blocker(a, i.user.id); if (b) return i.reply({ content: b, ephemeral: true });
    let by = null;
    try { const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd, limit: 100 }); by = [...logs.entries.values()].find(x => x.targetId === i.user.id)?.executor?.id || null; } catch {}
    const it = { id: ++a.counter, userId: i.user.id, userTag: i.user.tag, created: i.user.createdTimestamp, banReason: ban.reason, bannedBy: by, status: 'pending', at: Date.now(),
      answers: { q1: i.fields.getTextInputValue('q1'), q2: i.fields.getTextInputValue('q2'), q3: i.fields.getTextInputValue('q3') || '' } };
    const msg = await guild.channels.cache.get(a.channel)?.send({ embeds: [formEmbed(it)], components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`appeal_accept:${gid}:${it.id}`).setLabel('Accept & unban').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`appeal_deny:${gid}:${it.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger))] }).catch(() => null);
    if (!msg) { a.counter--; return i.reply({ content: "I couldn't send your appeal to the staff — please contact them another way.", ephemeral: true }); }
    it.messageId = msg.id; a.items[it.id] = it; db.save();
    return i.reply({ content: `✅ Your appeal (#${it.id}) was sent to the **${guild.name}** staff. I'll DM you with the decision — make sure your DMs are open.`, ephemeral: true });
  }

  async function editForm(guild, it, state) {
    const a = db.guild(guild.id).appeals;
    const msg = await guild.channels.cache.get(a.channel)?.messages.fetch(it.messageId).catch(() => null);
    await msg?.edit({ embeds: [formEmbed(it, state)], components: [] }).catch(() => {});
  }
  async function decide(guild, it, staff, accepted, reason) {
    const a = db.guild(guild.id).appeals;
    Object.assign(it, { status: accepted ? 'accepted' : 'denied', by: staff.id, reason: reason || null, decidedAt: Date.now() });
    let unbanned = true;
    if (accepted) await guild.bans.remove(it.userId, `Appeal #${it.id} accepted by ${staff.tag || staff.id}`).catch(e => { if (!/Unknown Ban/i.test(e.message)) unbanned = false; });
    else if (a.cooldownDays > 0) a.cooldowns[it.userId] = Date.now() + a.cooldownDays * 86400000;
    if (accepted && !unbanned) { it.status = 'pending'; return { error: true }; }
    db.save();
    const user = await client.users.fetch(it.userId).catch(() => null);
    const dm = await user?.send({ embeds: [new EmbedBuilder().setColor(accepted ? 'Green' : 'Red').setTitle(accepted ? `✅ Your appeal was accepted — ${guild.name}` : `Your appeal was not accepted — ${guild.name}`)
      .setDescription(accepted ? `You have been unbanned.${a.invite ? `\nYou can rejoin here: ${a.invite}` : ''}\nPlease follow the rules this time.` : `Thank you for taking the time to appeal. Unfortunately it was **denied**.${a.cooldownDays > 0 ? `\nYou can appeal again <t:${Math.floor(a.cooldowns[it.userId] / 1000)}:R>.` : ''}`)
      .addFields(...(reason ? [{ name: 'Reason', value: reason }] : []))] }).then(() => true).catch(() => false);
    await editForm(guild, it, it.status);
    log(guild, new EmbedBuilder().setColor(accepted ? 'Green' : 'Red').setTitle(`📨 Appeal #${it.id} ${accepted ? 'accepted' : 'denied'}`).setDescription(`<@${it.userId}> — by <@${staff.id}>. DM ${dm ? 'delivered' : 'failed'}.`).setTimestamp());
    return { dm };
  }
  const authStaff = async (userId, gid, needUnban) => {
    const guild = client.guilds.cache.get(gid), m = guild && await guild.members.fetch(userId).catch(() => null);
    return m && isStaff(m) && (!needUnban || canUnban(m)) ? { guild, m } : null;
  };

  client.on(Events.InteractionCreate, async i => {
    const cid = i.customId; if (!cid || !cid.startsWith('appeal_')) return;
    try {
      if (i.isButton() && cid === 'appeal_start') return start(i);
      if (i.isStringSelectMenu() && cid === 'appeal_pick') return i.showModal(form(i.values[0]));
      if (i.isModalSubmit() && cid.startsWith('appeal_form:')) return submit(i, cid.split(':')[1]);
      const [kind, gid, id] = cid.split(':');
      if (i.isButton() && (kind === 'appeal_accept' || kind === 'appeal_deny')) {
        const ctx = await authStaff(i.user.id, gid, kind === 'appeal_accept'); if (!ctx) return i.reply({ content: kind === 'appeal_accept' ? '⛔ You need permission to unban members to accept an appeal.' : 'Staff only.', ephemeral: true });
        const it = db.guild(gid).appeals.items[id]; if (!it || it.status !== 'pending') return i.reply({ content: 'That appeal has already been handled.', ephemeral: true });
        if (kind === 'appeal_deny') return i.showModal(new ModalBuilder().setCustomId(`appeal_denyreason:${gid}:${id}`).setTitle('Deny appeal').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Reason (sent to the user)').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500))));
        await i.deferReply({ ephemeral: true });
        const r = await decide(ctx.guild, it, i.user, true);
        return i.editReply(r.error ? '❌ I could not unban them — check my Ban Members permission.' : `✅ Appeal accepted and ${it.userTag} unbanned. DM ${r.dm ? 'delivered' : 'failed (their DMs are closed)'}.`);
      }
      if (i.isModalSubmit() && kind === 'appeal_denyreason') {
        const ctx = await authStaff(i.user.id, gid, false); if (!ctx) return i.reply({ content: 'Staff only.', ephemeral: true });
        const it = db.guild(gid).appeals.items[id]; if (!it || it.status !== 'pending') return i.reply({ content: 'That appeal has already been handled.', ephemeral: true });
        await i.deferReply({ ephemeral: true });
        const r = await decide(ctx.guild, it, i.user, false, i.fields.getTextInputValue('reason'));
        return i.editReply(`❌ Appeal denied. DM ${r.dm ? 'delivered' : 'failed (their DMs are closed)'}.`);
      }
    } catch (e) { console.error('Appeals error:', e); (i.deferred || i.replied ? i.followUp : i.reply).call(i, { content: '⚠️ Something went wrong.', ephemeral: true }).catch(() => {}); }
  });

  // A banned person DMs the bot "appeal": answer with the button
  client.on(Events.MessageCreate, async msg => {
    if (msg.guild || msg.author.bot || db.isBlacklisted(msg.author.id) || !/\b(appeal|unban(?:ned)?)\b/i.test(msg.content || '')) return;
    if ((cool.get(msg.author.id) || 0) > Date.now()) return; cool.set(msg.author.id, Date.now() + 5000);
    const found = await bannedIn(msg.author.id);
    if (!found.length) return msg.reply("I couldn't find a ban for you in any server that takes appeals through me. If you were banned somewhere else, contact that server's staff.");
    return msg.reply({ content: `I found a ban for you in **${found.map(f => f.guild.name).join(', ')}**. Press the button to start your appeal.`, components: [panelRow()] });
  });

  async function setup(guild, { cooldownDays, invite, channel }) {
    const a = db.guild(guild.id).appeals, me = guild.members.me, made = [], warn = [];
    if (cooldownDays !== null && cooldownDays !== undefined) a.cooldownDays = cooldownDays;
    if (invite) a.invite = invite;
    a.open = true;
    let ch = channel || (a.channel && guild.channels.cache.get(a.channel));
    if (!ch) {
      ch = await guild.channels.create({ name: styled(guild, 'text', 'ban appeals', '📨'), type: ChannelType.GuildText, topic: 'Ban appeals waiting for review', reason: 'Appeals setup',
        permissionOverwrites: [{ id: guild.id, deny: ['ViewChannel'] }, { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages'] },
          ...staffRoleIds(guild).map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'] }))] }).catch(e => { warn.push(`Could not create the appeals channel: ${e.message}`); return null; });
      if (ch) made.push(`${ch}`);
    }
    if (ch) a.channel = ch.id;
    db.save(); return { made, warn };
  }
  client.appeals = { setup, panelRow, bannedIn };
};
