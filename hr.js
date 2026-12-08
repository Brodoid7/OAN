// Staff management (Birb-style): infractions, promotions, suspensions and investigations, with full history and logging.
const { EmbedBuilder, AttachmentBuilder, ChannelType, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { isAdmin, isWhitelisted, staffRoleIds, WHITELIST_ROLES, log, record } = require('./util');

const pad = n => String(n).padStart(4, '0');
const UNITS = { m: 60000, h: 3600000, d: 86400000, w: 604800000 };
const parseDuration = s => {
  if (/^(perm|permanent|indef\w*)$/i.test(s)) return null;
  const m = String(s).trim().match(/^(\d{1,3})\s*([mhdw])$/i);
  if (!m) throw new Error('Duration must look like `30m`, `12h`, `3d`, `2w` — or `permanent`.');
  const ms = Number(m[1]) * UNITS[m[2].toLowerCase()];
  if (ms < 60000 || ms > 90 * UNITS.d) throw new Error('Duration must be between 1 minute and 90 days (or `permanent`).');
  return ms;
};

module.exports = client => {
  const H = guild => db.guild(guild.id).hr;
  const canManage = member => !!member && (isAdmin(member) || isWhitelisted(member.guild, member.id) || member.roles.cache.some(r => H(member.guild).managerRoles.includes(r.id)));
  const giveable = (guild, id) => { const r = guild.roles.cache.get(id); return !!r && !r.managed && r.position < guild.members.me.roles.highest.position; };
  const staffSet = guild => [...new Set([...H(guild).ladder, ...db.guild(guild.id).staff, ...WHITELIST_ROLES, ...H(guild).managerRoles])];

  async function post(guild, key, embed) {
    record(guild.id, embed);
    const ch = guild.channels.cache.get(H(guild).channels[key]);
    return ch?.send({ embeds: [embed] }).catch(() => null);
  }
  const dm = async (user, embed) => user.send({ embeds: [embed] }).then(() => true).catch(() => false);
  const ladderIndex = (guild, member) => { const l = H(guild).ladder; let top = -1; l.forEach((id, n) => { if (member.roles.cache.has(id)) top = n; }); return top; };
  const memberOf = async (guild, id) => guild.members.fetch(id).catch(() => null);

  // ---------- infractions ----------
  async function infract(guild, by, user, { type, reason, notes }) {
    const h = H(guild), rec = { id: ++h.counter, kind: 'infraction', type, userId: user.id, by: by.id, reason, notes: notes || null, at: Date.now(), revoked: false };
    h.records.push(rec);
    const strikes = h.records.filter(r => r.kind === 'infraction' && r.userId === user.id && !r.revoked && r.type === 'Strike').length;
    const member = await memberOf(guild, user.id);
    let effect = '';
    if (member && type === 'Demotion') {
      const idx = ladderIndex(guild, member), l = h.ladder;
      if (idx < 0) effect = 'No ladder rank to remove.';
      else { try { await member.roles.remove(l[idx], 'Infraction: demotion'); if (idx > 0 && giveable(guild, l[idx - 1])) await member.roles.add(l[idx - 1], 'Infraction: demotion'); effect = idx > 0 ? `Moved down to <@&${l[idx - 1]}>.` : `Removed <@&${l[idx]}>.`; } catch (e) { effect = `⚠️ Could not change roles (${e.message}).`; } }
    }
    if (member && type === 'Termination') {
      const rm = staffSet(guild).filter(id => member.roles.cache.has(id) && giveable(guild, id));
      try { if (rm.length) await member.roles.remove(rm, 'Infraction: termination'); effect = rm.length ? `Removed ${rm.length} staff role(s).` : 'No staff roles to remove.'; } catch (e) { effect = `⚠️ Could not remove roles (${e.message}).`; }
    }
    db.save();
    const embed = new EmbedBuilder().setColor(type === 'Termination' ? 'DarkRed' : type === 'Notice' ? 'Yellow' : 'Orange').setTitle(`⚠️ Infraction #${rec.id} — ${type}`)
      .addFields({ name: 'Staff member', value: `<@${user.id}> (${user.tag || user.username})`, inline: true }, { name: 'Issued by', value: `<@${by.id}>`, inline: true }, { name: 'Active strikes', value: String(strikes), inline: true },
        { name: 'Reason', value: reason }, ...(notes ? [{ name: 'Notes', value: notes }] : []), ...(effect ? [{ name: 'Effect', value: effect }] : [])).setTimestamp();
    await post(guild, 'infractions', embed);
    const delivered = await dm(user, new EmbedBuilder().setColor('Orange').setTitle(`⚠️ You received a staff ${type.toLowerCase()} — ${guild.name}`).addFields({ name: 'Reason', value: reason }, { name: 'Active strikes', value: String(strikes) })
      .setFooter({ text: `Infraction #${rec.id}. If you think this is a mistake, speak to management.` }));
    return { rec, strikes, effect, delivered };
  }
  async function revoke(guild, id, by) {
    const rec = H(guild).records.find(r => r.id === id && r.kind === 'infraction');
    if (!rec) throw new Error(`There is no infraction #${id}.`);
    if (rec.revoked) throw new Error('That infraction is already revoked.');
    rec.revoked = true; rec.revokedBy = by.id; db.save();
    await post(guild, 'infractions', new EmbedBuilder().setColor('Green').setTitle(`✅ Infraction #${id} revoked`).setDescription(`<@${rec.userId}>'s ${rec.type} was revoked by <@${by.id}>.`).setTimestamp());
    return rec;
  }

  // ---------- promotions ----------
  async function promote(guild, by, user, { role, reason }) {
    const h = H(guild), member = await memberOf(guild, user.id);
    if (!member) throw new Error('That person is not in the server.');
    const idx = ladderIndex(guild, member), next = role ? role.id : h.ladder[idx + 1];
    if (!next) throw new Error(h.ladder.length ? 'They are already at the top of the ladder.' : 'No promotion ladder is set — use `/hr ladder` or pick a `role`.');
    if (!giveable(guild, next)) throw new Error('I cannot give that role (it is above my role or managed).');
    const from = idx >= 0 ? h.ladder[idx] : null;
    await member.roles.add(next, 'Promotion');
    if (from && from !== next && h.ladder.includes(next) && h.ladder.indexOf(next) > idx) await member.roles.remove(from, 'Promotion').catch(() => {});
    const rec = { id: ++h.counter, kind: 'promotion', userId: user.id, by: by.id, from, to: next, reason, at: Date.now() };
    h.records.push(rec); db.save();
    await post(guild, 'promotions', new EmbedBuilder().setColor('Green').setTitle(`🎉 Promotion #${rec.id}`)
      .setDescription(`Congratulations <@${user.id}>!${from ? `\n<@&${from}> ➜ <@&${next}>` : `\nPromoted to <@&${next}>`}`).addFields({ name: 'Reason', value: reason }, { name: 'Promoted by', value: `<@${by.id}>` }).setTimestamp());
    const delivered = await dm(user, new EmbedBuilder().setColor('Green').setTitle(`🎉 You were promoted — ${guild.name}`).setDescription(`You are now <@&${next}>.`).addFields({ name: 'Reason', value: reason }));
    return { rec, to: next, from, delivered };
  }

  // ---------- suspensions ----------
  async function suspend(guild, by, user, { ms, reason }) {
    const h = H(guild);
    if (h.suspensions[user.id]) throw new Error('They are already suspended.');
    const member = await memberOf(guild, user.id);
    if (!member) throw new Error('That person is not in the server.');
    const remove = staffSet(guild).filter(id => member.roles.cache.has(id) && giveable(guild, id));
    if (!remove.length && !h.suspendedRole) throw new Error('They have no staff roles to remove, and no suspended role is set.');
    await member.roles.remove(remove, 'Staff suspension');
    if (h.suspendedRole && giveable(guild, h.suspendedRole)) await member.roles.add(h.suspendedRole, 'Staff suspension').catch(() => {});
    const rec = { id: ++h.counter, kind: 'suspension', userId: user.id, by: by.id, reason, at: Date.now(), endsAt: ms ? Date.now() + ms : null };
    h.records.push(rec); h.suspensions[user.id] = { roles: remove, recId: rec.id, endsAt: rec.endsAt, reason, by: by.id }; db.save();
    await post(guild, 'suspensions', new EmbedBuilder().setColor('Red').setTitle(`⛔ Suspension #${rec.id}`)
      .addFields({ name: 'Staff member', value: `<@${user.id}>`, inline: true }, { name: 'By', value: `<@${by.id}>`, inline: true }, { name: 'Ends', value: rec.endsAt ? `<t:${Math.floor(rec.endsAt / 1000)}:R>` : 'Until lifted', inline: true },
        { name: 'Reason', value: reason }, { name: 'Roles removed', value: remove.length ? remove.map(r => `<@&${r}>`).join(' ') : 'none' }).setTimestamp());
    const delivered = await dm(user, new EmbedBuilder().setColor('Red').setTitle(`⛔ You have been suspended — ${guild.name}`)
      .addFields({ name: 'Reason', value: reason }, { name: 'Duration', value: rec.endsAt ? `Until <t:${Math.floor(rec.endsAt / 1000)}:F>` : 'Until management lifts it' }, { name: 'What this means', value: 'Your staff roles have been removed for the duration of the suspension.' }));
    return { rec, removed: remove.length, delivered };
  }
  async function unsuspend(guild, userId, by) {
    const h = H(guild), s = h.suspensions[userId];
    if (!s) throw new Error('They are not suspended.');
    delete h.suspensions[userId]; db.save();
    const member = await memberOf(guild, userId);
    let restored = 0;
    if (member) {
      const back = s.roles.filter(id => giveable(guild, id));
      if (back.length) { await member.roles.add(back, 'Suspension ended').catch(() => {}); restored = back.length; }
      if (h.suspendedRole) await member.roles.remove(h.suspendedRole, 'Suspension ended').catch(() => {});
    }
    await post(guild, 'suspensions', new EmbedBuilder().setColor('Green').setTitle('✅ Suspension lifted')
      .setDescription(`<@${userId}> — ${by ? `lifted by <@${by.id}>` : 'the suspension ran out'}. ${restored} role(s) restored.`).setTimestamp());
    const user = await client.users.fetch(userId).catch(() => null);
    if (user) await dm(user, new EmbedBuilder().setColor('Green').setTitle(`✅ Your suspension has ended — ${guild.name}`).setDescription('Your staff roles have been restored. Welcome back.'));
    return { restored };
  }
  const sweep = async () => { for (const guild of client.guilds.cache.values()) for (const [uid, s] of Object.entries(H(guild).suspensions)) if (s.endsAt && s.endsAt <= Date.now()) await unsuspend(guild, uid, null).catch(e => console.error('Auto-unsuspend failed:', e.message)); };
  client.once(Events.ClientReady, () => setInterval(sweep, 60000));

  // ---------- investigations ----------
  async function openInvestigation(guild, by, user, reason) {
    const h = H(guild), id = ++h.invCounter, me = guild.members.me;
    const mgrRoles = [...new Set([...h.managerRoles, ...WHITELIST_ROLES])].filter(r => guild.roles.cache.has(r));
    const ch = await guild.channels.create({ name: styled(guild, 'text', 'investigation', '🔎', [pad(id)]), type: ChannelType.GuildText, parent: h.investCategory || undefined, topic: `Investigation #${id} — confidential`,
      permissionOverwrites: [{ id: guild.id, deny: ['ViewChannel'] }, { id: me.id, allow: ['ViewChannel', 'SendMessages', 'ManageChannels', 'EmbedLinks'] }, { id: by.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
        ...mgrRoles.map(r => ({ id: r, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] }))], reason: 'Investigation opened' }).catch(e => { throw new Error(`I could not create the case channel (${e.message}).`); });
    const rec = { id, kind: 'investigation', userId: user.id, by: by.id, reason, status: 'open', channelId: ch.id, notes: [], at: Date.now() };
    h.investigations[id] = rec; h.records.push({ id: ++h.counter, kind: 'investigation', userId: user.id, by: by.id, reason, at: rec.at, caseId: id }); db.save();
    const embed = new EmbedBuilder().setColor('Purple').setTitle(`🔎 Investigation #${id} opened`)
      .addFields({ name: 'Subject', value: `<@${user.id}> (${user.tag || user.username})`, inline: true }, { name: 'Opened by', value: `<@${by.id}>`, inline: true }, { name: 'Reason', value: reason }).setTimestamp();
    await ch.send({ embeds: [embed.setFooter({ text: 'Confidential — keep discussion in this channel. Add notes with /investigation note.' })] }).catch(() => {});
    await post(guild, 'investigations', embed);
    return { rec, channel: ch };
  }
  async function transcript(channel) {
    const all = []; let before;
    for (let n = 0; n < 5; n++) {
      const batch = await channel.messages.fetch({ limit: 100, before }).catch(() => null);
      if (!batch?.size) break;
      const arr = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      all.push(...arr); before = arr[0].id; if (batch.size < 100) break;
    }
    all.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    return Buffer.from(all.map(m => `[${new Date(m.createdTimestamp).toISOString()}] ${m.author.tag}: ${m.content}${m.embeds?.length ? ' [embed]' : ''}`).join('\n') || '(no messages)', 'utf8');
  }
  async function addNote(guild, id, by, text) {
    const rec = H(guild).investigations[id];
    if (!rec || rec.status !== 'open') throw new Error(`There is no open investigation #${id}.`);
    rec.notes.push({ by: by.id, text, at: Date.now() }); db.save();
    await guild.channels.cache.get(rec.channelId)?.send({ embeds: [new EmbedBuilder().setColor('Purple').setTitle(`📝 Note by ${by.username || by.tag}`).setDescription(text).setTimestamp()] }).catch(() => {});
    return rec;
  }
  async function closeInvestigation(guild, id, by, outcome, summary) {
    const h = H(guild), rec = h.investigations[id];
    if (!rec || rec.status !== 'open') throw new Error(`There is no open investigation #${id}.`);
    Object.assign(rec, { status: 'closed', outcome, summary, closedBy: by.id, closedAt: Date.now() }); db.save();
    const ch = guild.channels.cache.get(rec.channelId);
    const file = ch ? new AttachmentBuilder(await transcript(ch), { name: `investigation-${pad(id)}.txt` }) : null;
    const embed = new EmbedBuilder().setColor(outcome === 'Substantiated' ? 'Red' : 'Green').setTitle(`🔎 Investigation #${id} closed — ${outcome}`)
      .addFields({ name: 'Subject', value: `<@${rec.userId}>`, inline: true }, { name: 'Closed by', value: `<@${by.id}>`, inline: true }, { name: 'Notes recorded', value: String(rec.notes.length), inline: true }, { name: 'Summary', value: summary }).setTimestamp();
    record(guild.id, embed);
    await guild.channels.cache.get(h.channels.investigations)?.send({ embeds: [embed], files: file ? [file] : [] }).catch(() => {});
    if (ch) { await ch.send('🔒 Investigation closed. This channel will be deleted in 10 seconds.').catch(() => {}); setTimeout(() => ch.delete().catch(() => {}), 10000); }
    return rec;
  }

  // ---------- profile ----------
  function profile(guild, userId) {
    const h = H(guild), mine = h.records.filter(r => r.userId === userId);
    return { infractions: mine.filter(r => r.kind === 'infraction'), promotions: mine.filter(r => r.kind === 'promotion'), suspensions: mine.filter(r => r.kind === 'suspension'),
      investigations: Object.values(h.investigations).filter(r => r.userId === userId), suspended: h.suspensions[userId] || null };
  }

  // ---------- setup ----------
  async function setup(guild, { managerRole, suspendedRole }) {
    const h = H(guild), me = guild.members.me, made = [], warn = [];
    if (managerRole && !h.managerRoles.includes(managerRole.id)) h.managerRoles.push(managerRole.id);
    if (suspendedRole) h.suspendedRole = suspendedRole.id;
    const bot = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageChannels'] };
    const mgr = [...new Set([...h.managerRoles, ...WHITELIST_ROLES])].filter(r => guild.roles.cache.has(r));
    const hidden = [{ id: guild.id, deny: ['ViewChannel'] }, bot, ...mgr.map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'] }))];
    const ensure = async (key, name, type, perms, parent) => {
      const have = key === 'investCategory' ? (h.investCategory && guild.channels.cache.get(h.investCategory)) : (h.channels[key] && guild.channels.cache.get(h.channels[key]));
      if (have) return have;
      try { const c = await guild.channels.create({ name, type, parent, permissionOverwrites: perms, reason: 'Staff management setup' }); if (key === 'investCategory') h.investCategory = c.id; else h.channels[key] = c.id; made.push(`${c}`); return c; }
      catch (e) { warn.push(`Could not create **${name}**: ${e.message}`); return null; }
    };
    const cat = await ensure('hrCategory', styled(guild, 'category', 'Staff Management', '🗂️'), ChannelType.GuildCategory, hidden);
    const parent = cat?.id;
    await ensure('infractions', styled(guild, 'text', 'infractions', '⚠️'), ChannelType.GuildText, hidden, parent);
    await ensure('suspensions', styled(guild, 'text', 'suspensions', '⛔'), ChannelType.GuildText, hidden, parent);
    await ensure('investigations', styled(guild, 'text', 'investigation logs', '🔎'), ChannelType.GuildText, hidden, parent);
    const staffView = [{ id: guild.id, deny: ['ViewChannel'] }, bot, ...staffRoleIds(guild).map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory'] })), ...mgr.map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'] }))];
    await ensure('promotions', styled(guild, 'text', 'promotions', '🎉'), ChannelType.GuildText, staffView, parent);
    await ensure('investCategory', styled(guild, 'category', 'Investigations', '🔎'), ChannelType.GuildCategory, hidden);
    if (!mgr.length) warn.push('No manager role is set, so only admins can see these channels. Run `/hr setup manager_role:@Management`.');
    db.save();
    return { made, warn };
  }

  client.hr = { canManage, infract, revoke, promote, suspend, unsuspend, openInvestigation, addNote, closeInvestigation, profile, setup, parseDuration, sweep };
};
