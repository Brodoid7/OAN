// Ban lookup by DM: staff DM the bot "view user <ID / @mention / name>" and get the user's ban details with buttons
// (unban, details, note, message user, open profile). Only people who are staff in a server the bot is in get a reply.
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, AuditLogEvent, Events } = require('discord.js');
const db = require('./db');
const { isStaff, isAdmin, isWhitelisted, log } = require('./util');

const ID_RE = /\b(\d{17,20})\b/;
const WORDS = /\b(view|user|ban|banned|lookup|look up|info|profile|unban|check|find|search)\b/gi;
const HELP = () => new EmbedBuilder().setColor('Blue').setTitle('🔎 Ban lookup').setDescription(
  'Send me a user and I will show their ban details with options to unban, add a note, message them and more.\n\n' +
  '**Examples**\n`view user 123456789012345678`\n`view user @someone ban`\n`view user username`\n\nI only answer staff members, and only for servers you are staff in.');

module.exports = client => {
  const cool = new Map(), staffCache = new Map();
  const canUnban = m => isAdmin(m) || isWhitelisted(m.guild, m.id) || m.permissions.has('BanMembers');

  // Servers (with the bot in them) where this person is staff
  async function staffGuilds(userId) {
    const c = staffCache.get(userId);
    if (c && c.t > Date.now() - 60000) return c.list;
    const list = [];
    for (const guild of client.guilds.cache.values()) {
      const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
      if (member && isStaff(member)) list.push({ guild, member });
    }
    staffCache.set(userId, { t: Date.now(), list }); return list;
  }
  async function auth(userId, guildId, needUnban) {
    const guild = client.guilds.cache.get(guildId); if (!guild) return null;
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || !isStaff(member) || (needUnban && !canUnban(member))) return null;
    return { guild, member };
  }

  async function banInfo(guild, uid) {
    try {
      const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd, limit: 100 });
      const e = [...logs.entries.values()].find(x => x.targetId === uid);
      return e ? { by: e.executor?.id, at: e.createdTimestamp } : null;
    } catch { return null; }
  }
  const globalLines = uid => {
    const g = db.data.global, out = [];
    if (g.bans[uid]) out.push(`🌐 Global ban: ${g.bans[uid].reason}`);
    if (g.flags[uid]) out.push(`🚩 Flagged: ${g.flags[uid].reason}`);
    if (g.blacklist[uid]) out.push('🚫 Blacklisted from this bot');
    return out;
  };

  async function lookup(mine, uid) {
    const user = await client.users.fetch(uid, { force: true }).catch(() => null);
    if (!user) throw new Error('I could not find a Discord user with that ID.');
    const bans = [];
    for (const { guild, member } of mine) { const ban = await guild.bans.fetch({ user: uid, force: true }).catch(() => null); if (ban) bans.push({ guild, member, ban }); }
    return { user, bans };
  }

  // Builds the message (embed + buttons) for one user, focused on one server's ban
  async function render({ user, bans }, pick = 0) {
    const sel = bans[pick], e = new EmbedBuilder().setColor(sel ? 'Red' : 'Green').setTitle(`🔎 ${user.username}${user.bot ? ' (bot)' : ''}`).setThumbnail(user.displayAvatarURL?.() || null)
      .addFields({ name: 'User', value: `<@${user.id}> • \`${user.id}\``, inline: true }, { name: 'Account created', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: true },
        { name: 'Status', value: bans.length ? `🔨 Banned in **${bans.length}** of your server(s)` : '✅ Not banned in any server you manage', inline: false });
    if (sel) {
      const info = await banInfo(sel.guild, user.id), g = db.guild(sel.guild.id), notes = (g.banNotes?.[user.id] || []).slice(-3);
      e.addFields({ name: `Server: ${sel.guild.name}`, value: `**Reason:** ${sel.ban.reason || 'No reason given'}\n**Banned by:** ${info?.by ? `<@${info.by}>` : 'unknown'}${info ? ` • <t:${Math.floor(info.at / 1000)}:R>` : ''}` });
      const warns = g.warnings?.[user.id]?.length || 0;
      if (warns) e.addFields({ name: 'Warnings in this server', value: String(warns), inline: true });
      if (notes.length) e.addFields({ name: 'Staff notes', value: notes.map(n => `• ${n.text.slice(0, 150)} — <@${n.by}>`).join('\n') });
    }
    const gl = globalLines(user.id); if (gl.length) e.addFields({ name: 'Global status', value: gl.join('\n') });

    const rows = [];
    if (bans.length > 1) rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`bl_guild:${user.id}`).setPlaceholder('Switch server')
      .addOptions(bans.map((b, n) => ({ label: b.guild.name.slice(0, 100), value: String(n), default: n === pick })))));
    const btns = [];
    if (sel && canUnban(sel.member)) btns.push(new ButtonBuilder().setCustomId(`bl_unban:${sel.guild.id}:${user.id}`).setLabel('Unban').setEmoji('🔓').setStyle(ButtonStyle.Success));
    btns.push(new ButtonBuilder().setCustomId(`bl_details:${user.id}`).setLabel('Full profile').setEmoji('👤').setStyle(ButtonStyle.Secondary));
    if (sel) btns.push(new ButtonBuilder().setCustomId(`bl_note:${sel.guild.id}:${user.id}`).setLabel('Add note').setEmoji('📝').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`bl_msg:${sel.guild.id}:${user.id}`).setLabel('Message user').setEmoji('✉️').setStyle(ButtonStyle.Secondary));
    btns.push(new ButtonBuilder().setLabel('Open profile / add friend').setStyle(ButtonStyle.Link).setURL(`https://discord.com/users/${user.id}`));
    rows.push(new ActionRowBuilder().addComponents(btns.slice(0, 5)));
    return { embeds: [e], components: rows };
  }

  // ---------- the DM conversation ----------
  client.on(Events.MessageCreate, async msg => {
    if (msg.guild || msg.author.bot || db.isBlacklisted(msg.author.id)) return;
    const text = (msg.content || '').trim(); if (!text) return;
    const mine = await staffGuilds(msg.author.id);
    if (!mine.length) return;                                                    // not staff anywhere: stay silent
    if ((cool.get(msg.author.id) || 0) > Date.now()) return;
    cool.set(msg.author.id, Date.now() + 2000);
    if (/^(help|\?|commands|hi|hello)$/i.test(text)) return msg.reply({ embeds: [HELP()] });
    try {
      let uid = text.match(ID_RE)?.[1];
      if (!uid) {
        const q = text.replace(WORDS, '').replace(/[<@!>]/g, '').trim().toLowerCase();
        if (q.length < 2) return msg.reply({ embeds: [HELP()] });
        const found = new Map();
        for (const { guild } of mine) {
          const bans = await guild.bans.fetch().catch(() => null);
          for (const b of bans?.values?.() || []) if ([b.user.username, b.user.globalName, b.user.tag].some(n => n && n.toLowerCase().includes(q))) found.set(b.user.id, b.user);
        }
        if (!found.size) return msg.reply(`I couldn't find a banned user matching **${q}** in your servers. Try their ID.`);
        if (found.size > 1) return msg.reply({ content: `**${found.size}** banned users match — pick one:`, components: [new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder().setCustomId('bl_pick').setPlaceholder('Choose a user').addOptions([...found.values()].slice(0, 25).map(u => ({ label: `${u.username}`.slice(0, 100), description: u.id, value: u.id }))))] });
        uid = [...found.keys()][0];
      }
      const data = await lookup(mine, uid);
      return msg.reply(await render(data));
    } catch (e) { return msg.reply(`❌ ${e.message}`); }
  });

  // ---------- buttons, menus and forms ----------
  const modal = (id, title, label, style = TextInputStyle.Paragraph, required = true) => new ModalBuilder().setCustomId(id).setTitle(title)
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('text').setLabel(label).setStyle(style).setRequired(required).setMaxLength(500)));
  const deny = i => i.reply({ content: '⛔ You are not allowed to do that in that server.', ephemeral: true });

  client.on(Events.InteractionCreate, async i => {
    const cid = i.customId; if (i.guild || !cid || !cid.startsWith('bl_')) return;
    const [kind, a, b] = cid.split(':');
    try {
      if (i.isStringSelectMenu() && kind === 'bl_pick') {
        const mine = await staffGuilds(i.user.id); if (!mine.length) return deny(i);
        return i.update({ content: '', ...(await render(await lookup(mine, i.values[0]))) });
      }
      if (i.isStringSelectMenu() && kind === 'bl_guild') {
        const mine = await staffGuilds(i.user.id); if (!mine.length) return deny(i);
        return i.update(await render(await lookup(mine, a), Number(i.values[0])));
      }
      if (i.isButton() && kind === 'bl_details') {
        const mine = await staffGuilds(i.user.id); if (!mine.length) return deny(i);
        const user = await client.users.fetch(a, { force: true }), flags = user.flags?.toArray?.() || [];
        const bans = [], other = [];
        for (const { guild } of mine) { const ban = await guild.bans.fetch({ user: a, force: true }).catch(() => null); if (ban) bans.push(`**${guild.name}** — ${ban.reason || 'no reason'}`); else if (await guild.members.fetch(a).catch(() => null)) other.push(guild.name); }
        const warns = mine.map(({ guild }) => [guild.name, db.guild(guild.id).warnings?.[a]?.length || 0]).filter(x => x[1]);
        const hr = mine.map(({ guild }) => [guild.name, db.guild(guild.id).hr.records.filter(r => r.userId === a && r.kind === 'infraction').length]).filter(x => x[1]);
        const card = new EmbedBuilder().setColor('Blue').setTitle(`👤 ${user.username} — full profile`).setThumbnail(user.displayAvatarURL?.({ size: 256 }) || null)
          .addFields({ name: 'ID', value: `\`${user.id}\``, inline: true }, { name: 'Created', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:F>`, inline: true }, { name: 'Bot account', value: user.bot ? 'Yes' : 'No', inline: true },
            { name: 'Badges', value: flags.length ? flags.join(', ') : 'none' }, { name: 'Banned in', value: bans.join('\n') || 'none of your servers' },
            { name: 'Currently a member of', value: other.join(', ') || 'none of your servers' }, { name: 'Warnings', value: warns.map(x => `${x[0]}: ${x[1]}`).join('\n') || 'none' },
            { name: 'Staff infractions', value: hr.map(x => `${x[0]}: ${x[1]}`).join('\n') || 'none' }, { name: 'Global status', value: globalLines(a).join('\n') || 'clear' });
        const banner = user.bannerURL?.({ size: 512 }); if (banner) card.setImage(banner);
        return i.reply({ embeds: [card] });
      }
      if (i.isButton() && kind === 'bl_unban') { if (!(await auth(i.user.id, a, true))) return deny(i); return i.showModal(modal(`bl_unbanreason:${a}:${b}`, 'Unban user', 'Reason for the unban', TextInputStyle.Paragraph, false)); }
      if (i.isButton() && kind === 'bl_note') { if (!(await auth(i.user.id, a))) return deny(i); return i.showModal(modal(`bl_notetext:${a}:${b}`, 'Add a staff note', 'Note')); }
      if (i.isButton() && kind === 'bl_msg') { if (!(await auth(i.user.id, a))) return deny(i); return i.showModal(modal(`bl_msgtext:${a}:${b}`, 'Message the user', 'Message (sent from the bot)')); }

      if (i.isModalSubmit() && kind === 'bl_unbanreason') {
        const ctx = await auth(i.user.id, a, true); if (!ctx) return deny(i);
        const reason = (i.fields.getTextInputValue('text') || '').trim() || 'No reason given';
        await ctx.guild.bans.remove(b, `Unbanned by ${i.user.tag} via DM: ${reason}`).catch(e => { throw new Error(`I could not unban them (${e.message}).`); });
        log(ctx.guild, new EmbedBuilder().setColor('Green').setTitle('🔓 User unbanned (DM lookup)').setDescription(`<@${b}> (${b}) was unbanned by <@${i.user.id}>.\n**Reason:** ${reason}`).setTimestamp());
        staffCache.delete(i.user.id);
        await i.reply(`🔓 Unbanned \`${b}\` from **${ctx.guild.name}**.`);
        return i.message?.edit?.({ components: [] }).catch(() => {});
      }
      if (i.isModalSubmit() && kind === 'bl_notetext') {
        const ctx = await auth(i.user.id, a); if (!ctx) return deny(i);
        const g = db.guild(a); (g.banNotes ??= {})[b] ??= []; g.banNotes[b].push({ by: i.user.id, text: i.fields.getTextInputValue('text'), at: Date.now() }); db.save();
        return i.reply('📝 Note saved.');
      }
      if (i.isModalSubmit() && kind === 'bl_msgtext') {
        const ctx = await auth(i.user.id, a); if (!ctx) return deny(i);
        const user = await client.users.fetch(b).catch(() => null);
        const ok = await user?.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle(`Message from ${ctx.guild.name} staff`).setDescription(i.fields.getTextInputValue('text')).setTimestamp()] }).then(() => true).catch(() => false);
        log(ctx.guild, new EmbedBuilder().setColor('Blue').setTitle('✉️ Staff message sent to a banned user').setDescription(`By <@${i.user.id}> to <@${b}> — ${ok ? 'delivered' : 'failed'}.`).setTimestamp());
        return i.reply(ok ? '✉️ Message delivered.' : "⚠️ I couldn't deliver it — they probably don't accept DMs from me (they no longer share a server with the bot).");
      }
    } catch (e) { (i.replied || i.deferred ? i.followUp : i.reply).call(i, { content: `❌ ${e.message}`, ephemeral: false }).catch(() => {}); }
  });
};
