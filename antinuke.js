const { AuditLogEvent: A, EmbedBuilder, Events } = require('discord.js');
const db = require('./db');
const { isWhitelisted, log } = require('./util');

module.exports = client => {
  const hits = new Map();

  async function punish(guild, uid, reason) {
    const cfg = db.guild(guild.id).antinuke;
    let result;
    try {
      if (cfg.punishment === 'ban') { await guild.members.ban(uid, { reason: `Anti-nuke: ${reason}` }); result = 'Banned'; }
      else if (cfg.punishment === 'kick') { await (await guild.members.fetch(uid)).kick(`Anti-nuke: ${reason}`); result = 'Kicked'; }
      else { await (await guild.members.fetch(uid)).roles.set([], `Anti-nuke: ${reason}`); result = 'Roles stripped'; }
    } catch (e) { result = `Failed (${e.message}) — check my role position!`; }
    const embed = new EmbedBuilder().setColor('Red').setTitle('🚨 Anti-Nuke triggered')
      .addFields({ name: 'User', value: `<@${uid}> (${uid})` }, { name: 'Reason', value: reason }, { name: 'Result', value: result }).setTimestamp();
    log(guild, embed);
    (await guild.fetchOwner().catch(() => null))?.send({ embeds: [embed] }).catch(() => {});
  }

  async function watch(guild, type, label, targetId) {
    const cfg = db.guild(guild.id).antinuke;
    if (!cfg.enabled) return;
    const logs = await guild.fetchAuditLogs({ type, limit: 6 }).catch(() => null);
    const e = logs?.entries.find(x => Date.now() - x.createdTimestamp < 10000 && (!targetId || x.targetId === targetId));
    if (!e?.executor) return;
    const uid = e.executor.id;
    await guild.members.fetch(uid).catch(() => null);   // so role-based whitelist can be checked
    if (uid === client.user.id || isWhitelisted(guild, uid)) return;
    const key = guild.id + uid, now = Date.now();
    const arr = (hits.get(key) || []).filter(t => now - t < cfg.window * 1000);
    arr.push(now); hits.set(key, arr);
    if (arr.length >= cfg.limit) { hits.delete(key); punish(guild, uid, label); }
  }

  client.nukePunish = punish;
  client.on(Events.ChannelDelete, c => c.guild && watch(c.guild, A.ChannelDelete, 'Mass channel deletion', c.id));
  client.on(Events.ChannelCreate, c => c.guild && watch(c.guild, A.ChannelCreate, 'Mass channel creation', c.id));
  client.on(Events.GuildRoleDelete, r => watch(r.guild, A.RoleDelete, 'Mass role deletion', r.id));
  client.on(Events.GuildRoleCreate, r => watch(r.guild, A.RoleCreate, 'Mass role creation', r.id));
  client.on(Events.GuildBanAdd, b => watch(b.guild, A.MemberBanAdd, 'Mass banning', b.user.id));
  client.on(Events.GuildMemberRemove, m => watch(m.guild, A.MemberKick, 'Mass kicking', m.id));
  client.on(Events.WebhooksUpdate, c => c.guild && watch(c.guild, A.WebhookCreate, 'Webhook spam'));

  // ---- New-bot quarantine: a bot that joins gets NO permissions until a trusted user approves it ----
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function quarantine(m) {
    const cfg = db.guild(m.guild.id).antinuke;
    cfg.pending ??= {};
    const logs = await m.guild.fetchAuditLogs({ type: A.BotAdd, limit: 5 }).catch(() => null);
    const by = logs?.entries.find(x => x.targetId === m.id)?.executor;
    let member = m, role = null;
    for (let n = 0; n < 5 && !role; n++) {                // the bot's own role is created with it — wait for it
      member = await m.guild.members.fetch({ user: m.id, force: true }).catch(() => member);
      role = member.roles.botRole;
      if (!role) await sleep(1500);
    }
    cfg.pending[m.id] = { name: m.user.tag, addedBy: by?.id || null, roleId: role?.id || null,
      perms: role ? role.permissions.bitfield.toString() : '0', at: Date.now() };
    db.save();
    const notes = [];
    try {
      if (role && role.permissions.bitfield !== 0n) { await role.setPermissions(0n, 'Anti-nuke: new bot quarantined'); notes.push('Its permissions were removed.'); }
      const extra = member.roles.cache.filter(r => !r.managed && r.id !== m.guild.id);
      if (extra.size) { await member.roles.remove(extra, 'Anti-nuke: new bot quarantined'); notes.push('Extra roles were removed.'); }
      if (!notes.length) notes.push('It has no permissions.');
    } catch (e) { notes.push(`⚠️ Could not restrict it: ${e.message}. Move my role above the bot's role.`); }
    log(m.guild, new EmbedBuilder().setColor('Orange').setTitle('🤖 New bot quarantined')
      .addFields({ name: 'Bot', value: `${m.user} (${m.id})` }, { name: 'Added by', value: by ? `${by} (${by.id})` : 'Unknown' },
        { name: 'Status', value: notes.join('\n') }, { name: 'To allow it', value: `\`/antinuke bot approve bot:@${m.user.username}\`` }).setTimestamp());
  }

  client.botGate = {
    async approve(guild, botId) {
      const cfg = db.guild(guild.id).antinuke, p = cfg.pending?.[botId];
      if (!p) throw new Error('That bot is not waiting for approval.');
      delete cfg.pending[botId]; db.save();               // removed first so the role-guard below doesn't undo it
      try {
        const role = p.roleId && (guild.roles.cache.get(p.roleId) || await guild.roles.fetch(p.roleId).catch(() => null));
        if (role && BigInt(p.perms) !== 0n) await role.setPermissions(BigInt(p.perms), 'Anti-nuke: bot approved');
      } catch (e) { cfg.pending[botId] = p; db.save(); throw new Error(`Could not restore its permissions (${e.message}). Move my role above the bot's role.`); }
      return p;
    },
    async deny(guild, botId) {
      const cfg = db.guild(guild.id).antinuke;
      if (!cfg.pending?.[botId]) throw new Error('That bot is not waiting for approval.');
      await guild.members.kick(botId, 'Anti-nuke: bot denied').catch(e => { throw new Error(`Could not remove it (${e.message}).`); });
      delete cfg.pending[botId]; db.save();
    },
  };

  client.on(Events.GuildMemberAdd, async m => {
    const cfg = db.guild(m.guild.id).antinuke;
    if (!m.user.bot || m.id === client.user.id || !cfg.enabled) return;
    if (cfg.botQuarantine !== false) return quarantine(m).catch(e => console.error('Quarantine failed:', e));
    // (quarantine switched off) old behaviour: remove bots added by non-whitelisted users
    const logs = await m.guild.fetchAuditLogs({ type: A.BotAdd, limit: 5 }).catch(() => null);
    const e = logs?.entries.find(x => x.targetId === m.id);
    if (!e?.executor || isWhitelisted(m.guild, e.executor.id)) return;
    await m.kick('Anti-nuke: unauthorised bot').catch(() => {});
    punish(m.guild, e.executor.id, `Added unauthorised bot ${m.user.tag}`);
  });

  // A quarantined bot can't regain permissions through its role or through extra roles
  client.on(Events.GuildRoleUpdate, async (_, role) => {
    const botId = role.tags?.botId;
    if (!botId || !db.guild(role.guild.id).antinuke.pending?.[botId] || role.permissions.bitfield === 0n) return;
    await role.setPermissions(0n, 'Anti-nuke: bot not approved yet').catch(() => {});
    log(role.guild, new EmbedBuilder().setColor('Orange').setTitle('🤖 Quarantined bot tried to gain permissions')
      .setDescription(`<@${botId}> — permissions removed again. Use \`/antinuke bot approve\` to allow it.`));
  });
  client.on(Events.GuildMemberUpdate, async (_, m) => {
    if (!m.user.bot || !db.guild(m.guild.id).antinuke.pending?.[m.id]) return;
    const extra = m.roles.cache.filter(r => !r.managed && r.id !== m.guild.id);
    if (extra.size) await m.roles.remove(extra, 'Anti-nuke: bot not approved yet').catch(() => {});
  });
  client.on(Events.GuildMemberRemove, m => {
    const cfg = db.guild(m.guild.id).antinuke;
    if (cfg.pending?.[m.id]) { delete cfg.pending[m.id]; db.save(); }
  });
};
