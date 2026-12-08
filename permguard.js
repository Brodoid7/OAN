// Dangerous-permission guard: reverts anyone (or any role) being handed powerful permissions by someone who isn't trusted.
const { EmbedBuilder, PermissionFlagsBits: P, AuditLogEvent: A, Events } = require('discord.js');
const db = require('./db');
const { isWhitelisted, log } = require('./util');

const DANGEROUS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers', 'MentionEveryone'];
const MASK = DANGEROUS.reduce((m, n) => m | (P[n] || 0n), 0n);
const namesOf = bits => DANGEROUS.filter(n => P[n] && (bits & P[n])).map(n => n.replace(/([A-Z])/g, ' $1').trim());
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = client => {
  const cfgOf = guild => db.guild(guild.id).permguard;

  // Who did it? (audit log entries appear a moment after the event)
  async function who(guild, type, targetId) {
    for (let n = 0; n < 2; n++) {
      await sleep(n ? 1200 : 600);
      const logs = await guild.fetchAuditLogs({ type, limit: 6 }).catch(() => null);
      const e = logs?.entries.find(x => x.targetId === targetId && Date.now() - x.createdTimestamp < 15000);
      if (e?.executor) return e.executor;
    }
    return null;
  }
  const trusted = (guild, exec) => exec && (exec.id === client.user.id || isWhitelisted(guild, exec.id));

  async function report(guild, title, lines, exec) {
    const cfg = cfgOf(guild);
    let result = '';
    if (exec && cfg.punish && client.nukePunish) { await client.nukePunish(guild, exec.id, 'Handed out dangerous permissions'); result = 'The person responsible was punished (same as anti-nuke).'; }
    else if (!exec) result = 'I could not tell who did it from the audit log.';
    log(guild, new EmbedBuilder().setColor('Red').setTitle(`🛡️ ${title}`).setDescription(lines.join('\n') + (result ? `\n${result}` : '')).setTimestamp());
  }

  client.on(Events.GuildRoleUpdate, async (oldR, newR) => {
    const cfg = cfgOf(newR.guild);
    if (!cfg.enabled || newR.managed) return;
    const added = newR.permissions.bitfield & ~oldR.permissions.bitfield & MASK;
    if (!added || cfg.allowRoles.includes(newR.id)) return;
    const exec = await who(newR.guild, A.RoleUpdate, newR.id);
    if (trusted(newR.guild, exec)) return;
    await newR.setPermissions(oldR.permissions.bitfield, 'Permission guard: reverted').catch(() => {});
    await report(newR.guild, 'Dangerous permission blocked', [`Role <@&${newR.id}> was given: **${namesOf(added).join(', ')}**.`, 'The change was reverted.'], exec);
  });

  client.on(Events.GuildRoleCreate, async role => {
    const cfg = cfgOf(role.guild);
    if (!cfg.enabled || role.managed) return;
    const bad = role.permissions.bitfield & MASK;
    if (!bad || cfg.allowRoles.includes(role.id)) return;
    const exec = await who(role.guild, A.RoleCreate, role.id);
    if (trusted(role.guild, exec)) return;
    await role.setPermissions(0n, 'Permission guard: new role had dangerous permissions').catch(() => {});
    await report(role.guild, 'Dangerous role blocked', [`A new role <@&${role.id}> was created with: **${namesOf(bad).join(', ')}**.`, 'Its permissions were removed.'], exec);
  });

  client.on(Events.GuildMemberUpdate, async (oldM, newM) => {
    const cfg = cfgOf(newM.guild);
    if (!cfg.enabled || oldM.partial || newM.id === client.user.id) return;
    const gained = newM.roles.cache.filter(r => !oldM.roles.cache.has(r.id) && !r.managed && r.id !== newM.guild.id && (r.permissions.bitfield & MASK) && !cfg.allowRoles.includes(r.id));
    const list = [...(gained.values?.() || gained)];
    if (!list.length) return;
    const exec = await who(newM.guild, A.MemberRoleUpdate, newM.id);
    if (trusted(newM.guild, exec)) return;
    await newM.roles.remove(list.map(r => r.id), 'Permission guard: dangerous role given by an untrusted user').catch(() => {});
    await report(newM.guild, 'Dangerous role blocked', [`<@${newM.id}> was given ${list.map(r => `<@&${r.id}> (${namesOf(r.permissions.bitfield & MASK).join(', ')})`).join(', ')}.`, 'The role was taken back.'], exec);
  });
};
module.exports.DANGEROUS = DANGEROUS;
