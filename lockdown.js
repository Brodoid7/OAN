// Server lockdown: stops @everyone talking in public channels, pauses invites, announces it, and restores everything afterwards.
// Also has a TEST mode that only announces and reports — it changes nothing.
const { ChannelType, EmbedBuilder, PermissionFlagsBits: P, Events } = require('discord.js');
const db = require('./db');
const { staffRoleIds, log } = require('./util');

const LOCK = P.SendMessages | P.AddReactions | P.SendMessagesInThreads | P.CreatePublicThreads | P.CreatePrivateThreads;   // taken from @everyone
const STAFF_ALLOW = P.SendMessages | P.AddReactions;                                                                         // given to staff roles
const TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum];

module.exports = client => {
  const state = guild => db.guild(guild.id).lockdown;
  const when = ms => `<t:${Math.floor(ms / 1000)}:R>`;

  // ---------- announcements ----------
  const embeds = {
    manual: (reason, by, endsAt) => new EmbedBuilder().setColor('Red').setTitle('🔒 SERVER LOCKDOWN')
      .setDescription('A server lockdown is now in effect. Messaging is temporarily disabled in public channels while staff deal with an incident.\n\nYou do not need to do anything — please stay calm. Staff will lift the lockdown as soon as it is safe.')
      .addFields({ name: 'Reason', value: reason || 'Not given' }, { name: 'Started by', value: by ? `${by}` : 'Staff', inline: true }, { name: 'Expected end', value: endsAt ? when(endsAt) : 'When staff lift it', inline: true }).setTimestamp(),
    auto: (reason, endsAt) => new EmbedBuilder().setColor('DarkRed').setTitle('🚨 AUTOMATED SERVER LOCKDOWN — THIS IS NOT A TEST')
      .setDescription('**This is a real automated lockdown.** Our security system detected suspicious activity and locked the server automatically to protect it. Messaging is paused in public channels.\n\nThis is not a drill. You do not need to do anything — staff have been alerted and are reviewing the situation.')
      .addFields({ name: 'Trigger', value: reason || 'Suspicious activity' }, { name: 'Expected end', value: endsAt ? when(endsAt) : 'When staff lift it' }).setTimestamp(),
    test: minutes => new EmbedBuilder().setColor('Blue').setTitle('🧪 LOCKDOWN TEST — THIS IS ONLY A TEST')
      .setDescription('**This is a test of the lockdown system.** No channels have been locked and nothing has changed for you — you can keep chatting normally.\n\nStaff are checking that announcements and permissions work correctly. In a real lockdown you will see a different message that says it is a **real automated lockdown**.')
      .addFields({ name: 'What to do', value: 'Nothing. Carry on as normal.' }, { name: 'Test ends', value: when(Date.now() + minutes * 60000) }).setTimestamp(),
    testDone: () => new EmbedBuilder().setColor('Green').setTitle('✅ LOCKDOWN TEST COMPLETE').setDescription('The lockdown test has finished. Nothing was locked or changed. Thank you for your patience.').setTimestamp(),
    lifted: () => new EmbedBuilder().setColor('Green').setTitle('🔓 LOCKDOWN LIFTED').setDescription('The lockdown has ended and messaging is back to normal. Thank you for your patience.').setTimestamp(),
  };

  async function announce(guild, embed) {
    const l = state(guild), ch = l.channel && guild.channels.cache.get(l.channel);
    if (!ch) return false;
    const everyone = l.pingRole === guild.id;
    await ch.send({ content: l.pingRole ? (everyone ? '@everyone' : `<@&${l.pingRole}>`) : undefined,
      allowedMentions: { parse: everyone ? ['everyone'] : [], roles: l.pingRole && !everyone ? [l.pingRole] : [] }, embeds: [embed] }).catch(() => {});
    return true;
  }

  // ---------- which channels get locked ----------
  const targets = guild => {
    const l = state(guild), skip = new Set([l.channel, ...l.exempt, ...db.guild(guild.id).honeypot.channels, db.guild(guild.id).welcome.verifyChannel].filter(Boolean));
    return [...guild.channels.cache.values()].filter(c => TYPES.includes(c.type) && !skip.has(c.id)
      && c.permissionsFor(guild.roles.everyone)?.has([P.ViewChannel, P.SendMessages]));
  };
  const entries = ch => ch.permissionOverwrites.cache.map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));

  async function lockChannel(guild, ch, saved, staffIds) {
    const next = entries(ch), ids = [guild.roles.everyone.id, ...staffIds];
    saved[ch.id] = Object.fromEntries(ids.map(id => { const o = ch.permissionOverwrites.cache.get(id); return [id, o ? { allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() } : null]; }));
    const upd = (id, fn) => { let e = next.find(x => x.id === id); if (!e) { e = { id, type: 0, allow: 0n, deny: 0n }; next.push(e); } fn(e); };
    upd(guild.roles.everyone.id, e => { e.allow &= ~LOCK; e.deny |= LOCK; });
    for (const id of staffIds) upd(id, e => { e.allow |= STAFF_ALLOW; e.deny &= ~STAFF_ALLOW; });
    await ch.permissionOverwrites.set(next, 'Lockdown');
  }
  async function unlockChannel(ch, orig) {
    let next = entries(ch);
    for (const [id, o] of Object.entries(orig)) {
      next = next.filter(x => x.id !== id);
      if (o) next.push({ id, type: 0, allow: BigInt(o.allow), deny: BigInt(o.deny) });
    }
    await ch.permissionOverwrites.set(next, 'Lockdown lifted');
  }
  const chunked = async (items, fn) => { const out = []; for (let n = 0; n < items.length; n += 8) out.push(...await Promise.allSettled(items.slice(n, n + 8).map(fn))); return out; };

  // ---------- start / end ----------
  async function start(guild, { auto = false, reason, by, minutes } = {}) {
    const l = state(guild);
    if (l.active) throw new Error('A lockdown is already active.');
    const staffIds = staffRoleIds(guild), chans = targets(guild), saved = {};
    const results = await chunked(chans, c => lockChannel(guild, c, saved, staffIds));
    const failed = results.filter(r => r.status === 'rejected').length;
    Object.assign(l, { active: true, isAuto: auto, reason: reason || null, startedBy: by?.id || null, startedAt: Date.now(), endsAt: minutes ? Date.now() + minutes * 60000 : null, saved });
    if (typeof guild.disableInvites === 'function' && !guild.features?.includes('INVITES_DISABLED')) l.invitesPaused = await guild.disableInvites(true).then(() => true).catch(() => false);
    client.antiraid?.setLock(guild.id, minutes || 60);                       // new joiners are removed while locked down
    db.save();
    await announce(guild, auto ? embeds.auto(reason, l.endsAt) : embeds.manual(reason, by, l.endsAt));
    log(guild, new EmbedBuilder().setColor('Red').setTitle(auto ? '🚨 Automated lockdown started' : '🔒 Lockdown started')
      .addFields({ name: 'Channels locked', value: `${chans.length - failed}/${chans.length}`, inline: true }, { name: 'Invites paused', value: l.invitesPaused ? 'Yes' : 'No', inline: true },
        { name: 'Reason', value: reason || 'Not given' }, { name: 'Started by', value: by ? `${by}` : 'Automatic' }, { name: 'Ends', value: l.endsAt ? when(l.endsAt) : 'When staff run `/lockdown end`' }).setTimestamp());
    return { locked: chans.length - failed, failed, total: chans.length };
  }

  async function end(guild, by) {
    const l = state(guild);
    if (!l.active) throw new Error('There is no active lockdown.');
    const saved = l.saved || {};
    const results = await chunked(Object.keys(saved), id => { const ch = guild.channels.cache.get(id); return ch ? unlockChannel(ch, saved[id]) : Promise.resolve(); });
    const failed = results.filter(r => r.status === 'rejected').length;
    if (l.invitesPaused && typeof guild.disableInvites === 'function') await guild.disableInvites(false).catch(() => {});
    Object.assign(l, { active: false, saved: {}, invitesPaused: false, endsAt: null });
    client.antiraid?.setLock(guild.id, 0);
    db.save();
    await announce(guild, embeds.lifted());
    log(guild, new EmbedBuilder().setColor('Green').setTitle('🔓 Lockdown lifted').setDescription(`${by ? `By ${by}` : 'Automatically (time ran out)'}${failed ? `\n⚠️ ${failed} channel(s) could not be restored — check their permissions.` : ''}`).setTimestamp());
    return { failed };
  }

  // ---------- test mode: announces and reports, changes nothing ----------
  async function test(guild, user, minutes = 2) {
    const l = state(guild), me = guild.members.me;
    if (!l.channel || !guild.channels.cache.get(l.channel)) throw new Error('No announcement channel yet — run `/lockdown setup` first.');
    const would = targets(guild);
    const report = {
      channels: would.length,
      manageChannels: me.permissions.has(P.ManageChannels) || me.permissions.has(P.Administrator),
      invites: typeof guild.disableInvites === 'function',
      staffRoles: staffRoleIds(guild).length,
    };
    await announce(guild, embeds.test(minutes));
    setTimeout(() => announce(guild, embeds.testDone()), minutes * 60000);
    log(guild, new EmbedBuilder().setColor('Blue').setTitle('🧪 Lockdown test started').setDescription(`Run by ${user}. Nothing was locked.`)
      .addFields({ name: 'Channels that would be locked', value: String(report.channels), inline: true }, { name: 'Manage Channels permission', value: report.manageChannels ? '✅' : '❌ missing', inline: true },
        { name: 'Can pause invites', value: report.invites ? '✅' : '❌ not supported by this discord.js version', inline: true }, { name: 'Staff roles allowed to keep talking', value: String(report.staffRoles), inline: true }).setTimestamp());
    return report;
  }

  // Auto-end when time runs out (also survives bot restarts)
  const sweep = async () => { for (const guild of client.guilds.cache.values()) { const l = state(guild); if (l.active && l.endsAt && l.endsAt <= Date.now()) await end(guild, null).catch(e => console.error('Auto-unlock failed:', e.message)); } };
  client.once(Events.ClientReady, () => setInterval(sweep, 30000));
  client.lockdown = { start, end, test, targets, announce };
};
