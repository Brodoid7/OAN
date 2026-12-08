const { EmbedBuilder, Events, PermissionFlagsBits: P } = require('discord.js');
const db = require('./db');
const { log } = require('./util');

const DAY = 86400000, WEEK = 7 * DAY, RETENTION = 30 * DAY;
const DANGEROUS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers', 'MentionEveryone'];
const MASK = DANGEROUS.reduce((bits, name) => bits | (P[name] || 0n), 0n);
const permissionNames = bits => DANGEROUS.filter(name => P[name] && (bits & P[name])).map(name => name.replace(/([A-Z])/g, ' $1').trim());

const inRange = (events, since, type) => events.filter(event => event.at >= since && (!type || event.type === type));

function peakJoins(events, windowMs) {
  const joins = events.filter(event => event.type === 'join').map(event => event.at).sort((a, b) => a - b);
  let peak = 0, start = 0;
  for (let end = 0; end < joins.length; end++) {
    while (joins[end] - joins[start] >= windowMs) start++;
    peak = Math.max(peak, end - start + 1);
  }
  return peak;
}

function summary(guild) {
  const cfg = db.guild(guild.id).security, now = Date.now(), since = now - WEEK;
  const events = inRange(cfg.events, since);
  const joins = events.filter(event => event.type === 'join');
  const members = joins.filter(event => !event.bot), bots = joins.filter(event => event.bot);
  const leaves = events.filter(event => event.type === 'leave');
  const flagged = events.filter(event => event.type === 'flagged_join').length;
  const globalBans = events.filter(event => event.type === 'globalban_block').length;
  const raidActions = events.filter(event => event.type === 'raid_action').length;
  const changes = events.filter(event => event.type === 'security_change');
  const young = members.filter(event => event.accountAgeDays < 7).length;
  const age7to30 = members.filter(event => event.accountAgeDays >= 7 && event.accountAgeDays < 30).length;
  const older30 = members.filter(event => event.accountAgeDays >= 30).length;
  const youngPct = members.length ? Math.round(young / members.length * 100) : 0;
  const peak = peakJoins(events, cfg.joinWindow * 1000);
  const reasons = [];
  let score = 1;
  if (peak >= cfg.joinThreshold) {
    score += 2;
    reasons.push(`join spike: ${peak} joins in ${cfg.joinWindow} seconds`);
    if (peak >= cfg.joinThreshold * 2) { score++; reasons.push('spike was at least twice the alert threshold'); }
  }
  if (members.length >= 5 && youngPct >= 50) { score++; reasons.push(`${youngPct}% of new human members have accounts under 7 days old`); }
  if (flagged + globalBans) { score += 2; reasons.push(`${flagged} flagged join(s) and ${globalBans} global-ban block(s)`); }
  if (raidActions >= 3) { score++; reasons.push(`${raidActions} anti-raid action(s)`); }
  if (changes.length >= 3) { score++; reasons.push(`${changes.length} dangerous permission changes`); }
  score = Math.min(5, score);
  if (!reasons.length) reasons.push('no notable join spikes or recorded security events');

  return { cfg, members, bots, leaves, flagged, globalBans, raidActions, young, age7to30, older30, youngPct, peak, changes, score, reasons };
}

function reportEmbed(guild) {
  const s = summary(guild);
  const details = [
    `**Member joins:** ${s.members.length}  •  **Bot joins:** ${s.bots.length}  •  **Departures:** ${s.leaves.length}  •  **Net growth:** ${s.members.length + s.bots.length - s.leaves.length}`,
    `**Human account age:** under 7d: ${s.young}  •  7–30d: ${s.age7to30}  •  30d+: ${s.older30}`,
    `**Flagged joins:** ${s.flagged}  •  **Global-ban blocks:** ${s.globalBans}`,
    `**Anti-raid actions:** ${s.raidActions}`,
    `**Dangerous permission changes:** ${s.changes.length}`,
    `**Peak join burst:** ${s.peak} in ${s.cfg.joinWindow} seconds`,
    '',
    `**Raid threat level: ${s.score}/5**`,
    s.reasons.map(reason => `• ${reason}`).join('\n'),
  ].join('\n');
  return new EmbedBuilder().setColor(s.score >= 4 ? 'Red' : s.score >= 3 ? 'Orange' : 'Green')
    .setTitle(`🛡️ Weekly Security Pulse — ${guild.name}`)
    .setDescription(`${details}\n\n*Advisory signal only; it is not proof of a raid. Tracking begins when this feature is active; older activity is unavailable.*`)
    .setFooter({ text: 'Reporting period: last 7 days' }).setTimestamp();
}

module.exports = client => {
  function track(guild, type, details = {}) {
    const cfg = db.guild(guild.id).security;
    if (!cfg.enabled) return;
    const now = Date.now();
    cfg.events = cfg.events.filter(event => event.at >= now - RETENTION);
    cfg.events.push({ type, at: now, ...details });
    if (cfg.events.length > 3000) cfg.events.splice(0, cfg.events.length - 3000);
    db.save();

    if (type !== 'join' || !cfg.alerts) return;
    const recent = cfg.events.filter(event => event.type === 'join' && now - event.at < cfg.joinWindow * 1000);
    if (recent.length < cfg.joinThreshold || now - cfg.lastAlertAt < 60 * 60 * 1000) return;
    cfg.lastAlertAt = now;
    db.save();
    log(guild, new EmbedBuilder().setColor('Orange').setTitle('⚠️ Security join-spike alert')
      .setDescription(`${recent.length} member/bot joins in ${cfg.joinWindow} seconds. This is a signal for staff to review, not proof of a raid.`)
      .setTimestamp());
  }

  function alertPermissionChange(guild, role, permissions) {
    const cfg = db.guild(guild.id).security;
    track(guild, 'security_change', { permissions: permissions.join(', ') });
    if (cfg.enabled && cfg.alerts)
      log(guild, new EmbedBuilder().setColor('Orange').setTitle('⚠️ Dangerous permissions added')
        .setDescription(`${role} was granted: **${permissions.join(', ')}**. Review the security log for any automatic response.`)
        .setTimestamp());
  }

  client.security = { track, report: reportEmbed };
  client.on(Events.GuildMemberAdd, member => track(member.guild, 'join', {
    bot: member.user.bot,
    accountAgeDays: Math.max(0, Math.floor((Date.now() - member.user.createdTimestamp) / DAY)),
  }));
  client.on(Events.GuildMemberRemove, member => track(member.guild, 'leave', { bot: member.user.bot }));
  client.on(Events.GuildRoleUpdate, (oldRole, newRole) => {
    const added = newRole.permissions.bitfield & ~oldRole.permissions.bitfield & MASK;
    if (added) alertPermissionChange(newRole.guild, newRole, permissionNames(added));
  });
  client.on(Events.GuildRoleCreate, role => {
    const added = role.permissions.bitfield & MASK;
    if (added) alertPermissionChange(role.guild, role, permissionNames(added));
  });

  async function weeklyDigest() {
    for (const guild of client.guilds.cache.values()) {
      const cfg = db.guild(guild.id).security;
      if (!cfg.enabled || !cfg.weeklyDigest) continue;
      if (!cfg.nextDigestAt) { cfg.nextDigestAt = Date.now() + WEEK; db.save(); continue; }
      if (Date.now() < cfg.nextDigestAt) continue;
      const channel = db.guild(guild.id).logChannel && guild.channels.cache.get(db.guild(guild.id).logChannel);
      if (!channel) continue;
      try {
        await channel.send({ embeds: [reportEmbed(guild)] });
        cfg.nextDigestAt = Date.now() + WEEK;
        db.save();
      } catch (error) {
        console.error(`Could not send security digest for ${guild.id}:`, error.message);
      }
    }
  }
  client.once(Events.ClientReady, () => {
    weeklyDigest().catch(error => console.error('Security digest failed:', error));
    const timer = setInterval(() => weeklyDigest().catch(error => console.error('Security digest failed:', error)), 60 * 60 * 1000);
    timer.unref();
  });
};