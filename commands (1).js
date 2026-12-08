const { SlashCommandBuilder: S, EmbedBuilder, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { styled, refresh: refreshStyle } = require('./style');
const db = require('./db');
const { isStaff, isAdmin, isWhitelisted, staffRoleIds, WHITELIST_ROLES, log } = require('./util');
const music = require('./music');

const cmds = [];
const add = (data, perm, run) => cmds.push({ data: data.setDMPermission(false), perm, run });
const ok = (i, t) => i.reply({ content: t, ephemeral: true });
const ID = /^\d{17,20}$/;
const idOpt = (s, req = true) => s.addStringOption(o => o.setName('user_id').setDescription('Discord user ID').setRequired(req));

// ---------- Security ----------
add(new S().setName('antinuke').setDescription('Anti-nuke settings')
  .addSubcommand(s => s.setName('status').setDescription('View settings'))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn on/off').addBooleanOption(o => o.setName('enabled').setDescription('Enabled').setRequired(true)))
  .addSubcommand(s => s.setName('set').setDescription('Change thresholds')
    .addIntegerOption(o => o.setName('limit').setDescription('Actions allowed before punishment').setMinValue(1))
    .addIntegerOption(o => o.setName('window').setDescription('Time window in seconds').setMinValue(1))
    .addStringOption(o => o.setName('punishment').setDescription('Punishment').addChoices({ name: 'Ban', value: 'ban' }, { name: 'Kick', value: 'kick' }, { name: 'Strip roles', value: 'strip' })))
  .addSubcommandGroup(grp => grp.setName('bot').setDescription('New-bot approval (bots get no permissions until approved)')
    .addSubcommand(s => s.setName('approve').setDescription('Give a quarantined bot its permissions').addUserOption(o => o.setName('bot').setDescription('The bot').setRequired(true)))
    .addSubcommand(s => s.setName('deny').setDescription('Remove a quarantined bot from the server').addUserOption(o => o.setName('bot').setDescription('The bot').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('Bots waiting for approval'))
    .addSubcommand(s => s.setName('toggle').setDescription('Turn new-bot quarantine on/off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))),
'admin', async i => {
  if (i.options.getSubcommandGroup(false) === 'bot') {
    const cfg = db.guild(i.guildId).antinuke, gsub = i.options.getSubcommand();
    if (!isWhitelisted(i.guild, i.user.id)) return ok(i, '⛔ Only the server owner and whitelisted users can manage bot approvals.');
    cfg.pending ??= {};
    if (gsub === 'list') return ok(i, Object.entries(cfg.pending).map(([id, p]) => `<@${id}> (${p.name}) — added by ${p.addedBy ? `<@${p.addedBy}>` : 'unknown'}`).join('\n') || 'No bots are waiting for approval.');
    if (gsub === 'toggle') { cfg.botQuarantine = i.options.getBoolean('enabled'); db.save(); return ok(i, `🤖 New-bot quarantine **${cfg.botQuarantine ? 'ON' : 'OFF'}**.`); }
    const bot = i.options.getUser('bot');
    await i.deferReply({ ephemeral: true });
    try {
      if (gsub === 'approve') {
        await i.client.botGate.approve(i.guild, bot.id);
        log(i.guild, new EmbedBuilder().setColor('Green').setTitle('🤖 Bot approved').setDescription(`${bot} was approved by ${i.user}.`).setTimestamp());
        return i.editReply(`✅ ${bot} approved — its permissions have been restored.`);
      }
      await i.client.botGate.deny(i.guild, bot.id);
      log(i.guild, new EmbedBuilder().setColor('Red').setTitle('🤖 Bot denied').setDescription(`${bot.tag} was removed by ${i.user}.`).setTimestamp());
      return i.editReply(`🚫 ${bot.tag} was removed from the server.`);
    } catch (e) { return i.editReply('❌ ' + e.message); }
  }
  const g = db.guild(i.guildId).antinuke, sub = i.options.getSubcommand();
  if (sub === 'toggle') g.enabled = i.options.getBoolean('enabled');
  if (sub === 'set') {
    for (const k of ['limit', 'window']) { const v = i.options.getInteger(k); if (v) g[k] = v; }
    const p = i.options.getString('punishment'); if (p) g.punishment = p;
  }
  db.save();
  ok(i, `🛡️ Anti-nuke **${g.enabled ? 'ON' : 'OFF'}** — ${g.limit} actions / ${g.window}s → **${g.punishment}**\n🤖 New-bot quarantine: **${g.botQuarantine === false ? 'OFF' : 'ON'}** (${Object.keys(g.pending || {}).length} waiting)`);
});

add(new S().setName('antiraid').setDescription('Anti-raid settings')
  .addSubcommand(s => s.setName('set').setDescription('Configure')
    .addBooleanOption(o => o.setName('enabled').setDescription('Enabled'))
    .addIntegerOption(o => o.setName('joins').setDescription('Joins that trigger a raid').setMinValue(2))
    .addIntegerOption(o => o.setName('window').setDescription('Seconds').setMinValue(1))
    .addIntegerOption(o => o.setName('min_age').setDescription('Minimum account age in days (0 = off)').setMinValue(0))
    .addStringOption(o => o.setName('action').setDescription('Action').addChoices({ name: 'Kick', value: 'kick' }, { name: 'Ban', value: 'ban' })))
  .addSubcommand(s => s.setName('lockdown').setDescription('Manual lockdown: new joiners are removed')
    .addIntegerOption(o => o.setName('minutes').setDescription('Minutes (0 to end)').setRequired(true).setMinValue(0))),
'admin', async i => {
  const g = db.guild(i.guildId).antiraid;
  if (i.options.getSubcommand() === 'lockdown') {
    const m = i.options.getInteger('minutes'); i.client.antiraid.setLock(i.guildId, m);
    return ok(i, m ? `🔒 Lockdown for ${m} min.` : '🔓 Lockdown ended.');
  }
  const map = { enabled: i.options.getBoolean('enabled'), joins: i.options.getInteger('joins'), window: i.options.getInteger('window'), minAge: i.options.getInteger('min_age'), action: i.options.getString('action') };
  for (const [k, v] of Object.entries(map)) if (v !== null) g[k] = v;
  db.save(); ok(i, `🛡️ Anti-raid **${g.enabled ? 'ON' : 'OFF'}** — ${g.joins} joins/${g.window}s, min age ${g.minAge}d, action ${g.action}`);
});

add(new S().setName('antiping').setDescription('Anti-ping / mass-mention protection')
  .addSubcommand(s => s.setName('toggle').setDescription('Enable/disable').addBooleanOption(o => o.setName('enabled').setDescription('Enabled').setRequired(true)))
  .addSubcommand(s => s.setName('protect').setDescription('Protect a user from pings').addUserOption(o => o.setName('user').setDescription('User').setRequired(true)))
  .addSubcommand(s => s.setName('unprotect').setDescription('Remove protection').addUserOption(o => o.setName('user').setDescription('User').setRequired(true)))
  .addSubcommand(s => s.setName('set').setDescription('Mention limit & timeout')
    .addIntegerOption(o => o.setName('max_mentions').setDescription('Mentions per message allowed').setMinValue(2))
    .addIntegerOption(o => o.setName('timeout_min').setDescription('Timeout minutes (0 = none)').setMinValue(0))),
'admin', async i => {
  const g = db.guild(i.guildId).antiping, sub = i.options.getSubcommand(), u = i.options.getUser('user');
  if (sub === 'toggle') g.enabled = i.options.getBoolean('enabled');
  if (sub === 'protect' && !g.protected.includes(u.id)) g.protected.push(u.id);
  if (sub === 'unprotect') g.protected = g.protected.filter(x => x !== u.id);
  if (sub === 'set') {
    const a = i.options.getInteger('max_mentions'), b = i.options.getInteger('timeout_min');
    if (a) g.maxMentions = a; if (b !== null) g.timeoutMin = b;
  }
  db.save(); ok(i, `Anti-ping **${g.enabled ? 'ON' : 'OFF'}** • protected: ${g.protected.map(x => `<@${x}>`).join(' ') || 'none'} • max ${g.maxMentions} mentions • timeout ${g.timeoutMin}m`);
});

// ---------- Staff / whitelist ----------
function listCmd(name, key, desc, perm, roles) {
  const withTarget = s => { s.addUserOption(o => o.setName('user').setDescription('User')); if (roles) s.addRoleOption(o => o.setName('role').setDescription('Role')); return s; };
  add(new S().setName(name).setDescription(desc)
    .addSubcommand(s => withTarget(s.setName('add').setDescription('Add')))
    .addSubcommand(s => withTarget(s.setName('remove').setDescription('Remove')))
    .addSubcommand(s => s.setName('list').setDescription('List')), perm, async i => {
    const list = db.guild(i.guildId)[key], sub = i.options.getSubcommand();
    if (sub === 'list') return ok(i, list.length ? list.map(id => i.guild.roles.cache.has(id) ? `<@&${id}>` : `<@${id}>`).join('\n') : 'Nobody yet.');
    const role = i.options.getRole('role'), id = role?.id || i.options.getUser('user')?.id;
    if (!id) return ok(i, 'Pick a user' + (roles ? ' or role' : '') + '.');
    const idx = list.indexOf(id);
    if (sub === 'add' && idx < 0) list.push(id);
    if (sub === 'remove' && idx >= 0) list.splice(idx, 1);
    db.save(); ok(i, `✅ ${sub === 'add' ? 'Added' : 'Removed'} ${role ? `<@&${id}>` : `<@${id}>`}.`);
  });
}
listCmd('whitelist', 'whitelist', 'Whitelist of trusted users/roles — server owner only', 'guildowner', true);
listCmd('staff', 'staff', 'Bot staff users/roles', 'admin', true);

// ---------- Global systems (bot owner or global moderator role) ----------

add(new S().setName('gban').setDescription('Global ban system (bot owner or global moderator role)')
  .addSubcommand(s => idOpt(s.setName('add').setDescription('Global ban in every opted-in server')).addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true)))
  .addSubcommand(s => idOpt(s.setName('remove').setDescription('Lift a global ban')))
  .addSubcommand(s => idOpt(s.setName('check').setDescription('Check a user')))
  .addSubcommand(s => s.setName('list').setDescription('List global bans')),
'globalmod', async i => {
  const sub = i.options.getSubcommand(), bans = db.data.global.bans, id = i.options.getString('user_id');
  if (sub === 'list') return ok(i, Object.entries(bans).map(([k, v]) => `<@${k}> (${k}) — ${v.reason}`).join('\n') || 'No global bans.');
  if (!ID.test(id)) return ok(i, 'Invalid user ID.');
  if (sub === 'check') return ok(i, bans[id] ? `🌐 Globally banned: ${bans[id].reason}` : 'Not globally banned.');
  await i.deferReply({ ephemeral: true });
  let n = 0;
  if (sub === 'add') {
    const reason = i.options.getString('reason');
    bans[id] = { reason, by: i.user.id, at: Date.now() }; db.save();
    for (const g of i.client.guilds.cache.values())
      if (db.guild(g.id).globalban && await g.members.ban(id, { reason: `Global ban: ${reason}` }).then(() => 1).catch(() => 0)) n++;
    return i.editReply(`🌐 Globally banned \`${id}\` — banned in **${n}** server(s). They'll be auto-banned on join elsewhere.`);
  }
  delete bans[id]; db.save();
  for (const g of i.client.guilds.cache.values()) {
    const b = await g.bans.fetch(id).catch(() => null);
    if (b?.reason?.startsWith('Global ban') && await g.members.unban(id, 'Global ban lifted').then(() => 1).catch(() => 0)) n++;
  }
  i.editReply(`✅ Global ban lifted — unbanned in **${n}** server(s).`);
});

add(new S().setName('flag').setDescription('Flag system — alerts servers when a flagged user joins (bot owner or global moderator role)')
  .addSubcommand(s => idOpt(s.setName('add').setDescription('Flag a user')).addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true)))
  .addSubcommand(s => idOpt(s.setName('remove').setDescription('Unflag a user')))
  .addSubcommand(s => idOpt(s.setName('check').setDescription('Check a user')))
  .addSubcommand(s => s.setName('list').setDescription('List flags')),
'globalmod', async i => {
  const sub = i.options.getSubcommand(), flags = db.data.global.flags, id = i.options.getString('user_id');
  if (sub === 'list') return ok(i, Object.entries(flags).map(([k, v]) => `🚩 <@${k}> (${k}) — ${v.reason}`).join('\n') || 'No flags.');
  if (!ID.test(id)) return ok(i, 'Invalid user ID.');
  if (sub === 'add') { flags[id] = { reason: i.options.getString('reason'), by: i.user.id, at: Date.now() }; db.save(); return ok(i, `🚩 Flagged \`${id}\`.`); }
  if (sub === 'remove') { delete flags[id]; db.save(); return ok(i, `Unflagged \`${id}\`.`); }
  ok(i, flags[id] ? `🚩 Flagged: ${flags[id].reason}` : 'Not flagged.');
});

add(new S().setName('blacklist').setDescription('Bot blacklist — blocks a user from using the bot (bot owner or global moderator role)')
  .addSubcommand(s => idOpt(s.setName('add').setDescription('Blacklist')).addStringOption(o => o.setName('reason').setDescription('Reason')))
  .addSubcommand(s => idOpt(s.setName('remove').setDescription('Remove')))
  .addSubcommand(s => s.setName('list').setDescription('List')),
'globalmod', async i => {
  const sub = i.options.getSubcommand(), bl = db.data.global.blacklist, id = i.options.getString('user_id');
  if (sub === 'list') return ok(i, Object.entries(bl).map(([k, v]) => `<@${k}> — ${v.reason}`).join('\n') || 'Empty.');
  if (!ID.test(id)) return ok(i, 'Invalid user ID.');
  if (sub === 'add') bl[id] = { reason: i.options.getString('reason') || 'No reason', at: Date.now() }; else delete bl[id];
  db.save(); ok(i, `✅ Blacklist updated for \`${id}\`.`);
});

add(new S().setName('gbansync').setDescription('Opt this server in/out of the global ban list')
  .addBooleanOption(o => o.setName('enabled').setDescription('Enabled').setRequired(true)),
'admin', i => { db.guild(i.guildId).globalban = i.options.getBoolean('enabled'); db.save(); ok(i, `🌐 Global ban sync **${db.guild(i.guildId).globalban ? 'ON' : 'OFF'}**.`); });

add(new S().setName('setlog').setDescription('Set the security log channel')
  .addChannelOption(o => o.setName('channel').setDescription('Channel').addChannelTypes(ChannelType.GuildText).setRequired(true)),
'admin', i => { db.guild(i.guildId).logChannel = i.options.getChannel('channel').id; db.save(); ok(i, '✅ Log channel set.'); });

add(new S().setName('security').setDescription('Security reports, alerts, and tracking')
  .addSubcommand(s => s.setName('report').setDescription('View the last 7 days of security activity'))
  .addSubcommand(s => s.setName('config').setDescription('Configure security tracking and alerts')
    .addBooleanOption(o => o.setName('tracking').setDescription('Record join, leave, and security events'))
    .addBooleanOption(o => o.setName('alerts').setDescription('Alert staff about join spikes and dangerous permission changes'))
    .addBooleanOption(o => o.setName('weekly_digest').setDescription('Send a weekly report to the security log channel'))
    .addIntegerOption(o => o.setName('join_threshold').setDescription('Joins before a spike alert').setMinValue(2).setMaxValue(50))
    .addIntegerOption(o => o.setName('join_window').setDescription('Seconds used for spike alerts').setMinValue(5).setMaxValue(3600))),
'staff', async i => {
  const cfg = db.guild(i.guildId).security;
  if (i.options.getSubcommand() === 'report')
    return i.reply({ embeds: [i.client.security.report(i.guild)], ephemeral: true });
  if (!isAdmin(i.member)) return ok(i, '⛔ Only a server administrator can change security settings.');
  const tracking = i.options.getBoolean('tracking'), alerts = i.options.getBoolean('alerts');
  const weekly = i.options.getBoolean('weekly_digest'), threshold = i.options.getInteger('join_threshold');
  const window = i.options.getInteger('join_window');
  if (tracking !== null) cfg.enabled = tracking;
  if (alerts !== null) cfg.alerts = alerts;
  if (weekly !== null) {
    cfg.weeklyDigest = weekly;
    if (weekly && (!cfg.nextDigestAt || cfg.nextDigestAt < Date.now()))
      cfg.nextDigestAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  }
  if (threshold !== null) cfg.joinThreshold = threshold;
  if (window !== null) cfg.joinWindow = window;
  db.save();
  return ok(i, `🛡️ Security tracking **${cfg.enabled ? 'ON' : 'OFF'}** • spike alerts **${cfg.alerts ? 'ON' : 'OFF'}** (${cfg.joinThreshold} joins/${cfg.joinWindow}s) • weekly digest **${cfg.weeklyDigest ? 'ON' : 'OFF'}**. Configure \`/setlog\` for alerts and digests.`);
});

// ---------- Warn system: warn -> warn -> 5m timeout -> 30m timeout -> kick ----------
const { applyWarning } = require('./warns');
add(new S().setName('warn').setDescription('Warnings: 3 warnings → 3 timeouts → 3 kicks → ban')
  .addSubcommand(s => s.setName('add').setDescription('Warn a member (the ladder escalates automatically)')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true)))
  .addSubcommand(s => s.setName('list').setDescription('Show a member\'s warnings').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a warning (the latest unless you give a number)')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addIntegerOption(o => o.setName('number').setDescription('Warning number').setMinValue(1)))
  .addSubcommand(s => s.setName('clear').setDescription('Clear all of a member\'s warnings').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))),
'staff', async i => {
  const g = db.guild(i.guildId), u = i.options.getUser('user'), sub = i.options.getSubcommand();
  const list = (g.warnings[u.id] ??= []);
  if (sub === 'list') return ok(i, list.length ? list.map((w, k) => `**${k + 1}.** ${w.reason} — <@${w.by}> <t:${Math.floor(w.at / 1000)}:R>`).join('\n') : 'No warnings.');
  if (sub === 'clear') { g.warnings[u.id] = []; db.save(); return ok(i, `✅ Cleared all warnings for ${u}.`); }
  if (sub === 'remove') {
    const n = i.options.getInteger('number') || list.length;
    if (!list[n - 1]) return ok(i, 'There is no such warning.');
    list.splice(n - 1, 1); db.save(); return ok(i, `✅ Removed. ${u} now has ${list.length} warning(s).`);
  }
  // add
  if (u.bot) return ok(i, 'You can\'t warn a bot.');
  const m = await i.guild.members.fetch(u.id).catch(() => null);
  if (!m) return ok(i, 'That user is not in this server.');
  if (isStaff(m)) return ok(i, 'You can\'t warn staff members.');
  await i.deferReply();
  const r = await applyWarning(i.guild, u, { reason: i.options.getString('reason'), by: i.user.id, byLabel: i.user.tag, member: m });
  i.editReply({ embeds: [r.embed] });
});

// ---------- Bulletin board ----------
const BUL_COLOURS = [{ name: 'Blue', value: 'Blue' }, { name: 'Green', value: 'Green' }, { name: 'Red', value: 'Red' }, { name: 'Orange', value: 'Orange' }, { name: 'Gold', value: 'Gold' }];
add(new S().setName('bulletin').setDescription('Bulletin board notices')
  .addSubcommand(s => s.setName('setup').setDescription('Create the bulletin board channel (admins)')
    .addChannelOption(o => o.setName('channel').setDescription('Use an existing channel instead of creating one').addChannelTypes(ChannelType.GuildText)))
  .addSubcommand(s => s.setName('post').setDescription('Post a notice on the bulletin board')
    .addStringOption(o => o.setName('title').setDescription('Title').setRequired(true).setMaxLength(200))
    .addStringOption(o => o.setName('text').setDescription('The notice (use \\n for a new line)').setRequired(true).setMaxLength(3500))
    .addStringOption(o => o.setName('colour').setDescription('Embed colour').addChoices(...BUL_COLOURS))
    .addIntegerOption(o => o.setName('expires_days').setDescription('Remove it automatically after this many days').setMinValue(1).setMaxValue(365))
    .addRoleOption(o => o.setName('ping').setDescription('Role to ping with the notice')))
  .addSubcommand(s => s.setName('edit').setDescription('Edit a notice')
    .addIntegerOption(o => o.setName('id').setDescription('Notice number').setRequired(true).setMinValue(1))
    .addStringOption(o => o.setName('title').setDescription('New title').setMaxLength(200))
    .addStringOption(o => o.setName('text').setDescription('New text').setMaxLength(3500)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a notice').addIntegerOption(o => o.setName('id').setDescription('Notice number').setRequired(true).setMinValue(1)))
  .addSubcommand(s => s.setName('list').setDescription('List the notices on the board')),
'staff', async i => {
  const g = db.guild(i.guildId), b = g.bulletin, sub = i.options.getSubcommand(), bul = i.client.bulletin;
  try {
    if (sub === 'setup') {
      if (!isAdmin(i.member)) return ok(i, '⛔ Admins only.');
      let ch = i.options.getChannel('channel');
      if (!ch) {
        const me = i.guild.members.me;
        ch = await i.guild.channels.create({ name: styled(i.guild, 'text', 'bulletin board', '📌'), type: ChannelType.GuildText, topic: 'Official notices from staff', reason: 'Bulletin board setup',
          permissionOverwrites: [{ id: i.guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages'] }] });
      }
      b.channel = ch.id; db.save();
      return ok(i, `✅ Bulletin board is ${ch}. Post notices with \`/guardian-bulletin post\`.`);
    }
    if (sub === 'list') {
      const posts = Object.values(b.posts);
      return ok(i, posts.length ? posts.map(p => `**#${p.id}** ${p.title} — by <@${p.by}>${p.expiresAt ? ` • expires <t:${Math.floor(p.expiresAt / 1000)}:R>` : ''}`).join('\n').slice(0, 1900) : 'The board is empty.');
    }
    await i.deferReply({ ephemeral: true });
    if (sub === 'post') {
      const { p, ch } = await bul.post(i.guild, i.user, { title: i.options.getString('title'), text: i.options.getString('text').replace(/\\n/g, '\n'),
        color: i.options.getString('colour'), days: i.options.getInteger('expires_days'), roleId: i.options.getRole('ping')?.id });
      return i.editReply(`✅ Posted notice **#${p.id}** in ${ch}.`);
    }
    if (sub === 'edit') {
      const text = i.options.getString('text');
      await bul.edit(i.guild, i.options.getInteger('id'), { title: i.options.getString('title'), text: text && text.replace(/\\n/g, '\n') });
      return i.editReply('✅ Notice updated.');
    }
    await bul.remove(i.guild, i.options.getInteger('id'));
    return i.editReply('🗑️ Notice removed.');
  } catch (err) { return (i.deferred ? i.editReply('❌ ' + err.message) : ok(i, '❌ ' + err.message)); }
});

// ---------- Welcome & verification ----------
const roleAction = s => s.addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
  .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true));
add(new S().setName('welcome').setDescription('Welcome message, join roles and verification')
  .addSubcommand(s => s.setName('setup').setDescription('Create the #welcome and #verify channels'))
  .addSubcommand(s => roleAction(s.setName('joinrole').setDescription('Roles given to everyone who joins')))
  .addSubcommand(s => roleAction(s.setName('verifyrole').setDescription('Roles given when someone presses Verify')))
  .addSubcommand(s => s.setName('unverified').setDescription('Temporary role given on join and removed on verify (leave empty to clear)').addRoleOption(o => o.setName('role').setDescription('Role')))
  .addSubcommand(s => s.setName('message').setDescription('Set the welcome message').addStringOption(o => o.setName('text').setDescription('Use {user} {name} {server} {count} {verify}').setRequired(true).setMaxLength(1000)))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn the welcome message and join roles on/off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('status').setDescription('Show the welcome setup')),
'admin', async i => {
  const w = db.guild(i.guildId).welcome, sub = i.options.getSubcommand();
  const roles = ids => ids.map(x => `<@&${x}>`).join(' ') || 'none';
  const status = () => `**Welcome:** ${w.enabled ? '🟢 ON' : '🔴 OFF'} • ${w.channel ? `<#${w.channel}>` : 'no channel'}\n**Verify channel:** ${w.verifyChannel ? `<#${w.verifyChannel}>` : 'none'}\n**Join roles:** ${roles(w.joinRoles)}\n**Unverified role:** ${w.unverifiedRole ? `<@&${w.unverifiedRole}>` : 'none'}\n**Verify roles:** ${roles(w.verifyRoles)}\n**Message:** ${w.message}`;
  if (sub === 'status') return ok(i, status());
  if (sub === 'setup') {
    await i.deferReply({ ephemeral: true });
    const { made, warn } = await i.client.welcome.setup(i.guild);
    return i.editReply((made.length ? `✅ Created ${made.join(' ')}\n` : '✅ The channels already exist.\n') + (warn.length ? warn.join('\n') + '\n' : '') + '\n' + status());
  }
  if (sub === 'joinrole' || sub === 'verifyrole') {
    const key = sub === 'joinrole' ? 'joinRoles' : 'verifyRoles', role = i.options.getRole('role'), add = i.options.getString('action') === 'add';
    if (add && (role.managed || role.position >= i.guild.members.me.roles.highest.position)) return ok(i, '⚠️ I can\'t give that role — it\'s above my role (or managed). Move my role above it first.');
    w[key] = add ? [...new Set([...w[key], role.id])] : w[key].filter(x => x !== role.id);
  }
  if (sub === 'unverified') w.unverifiedRole = i.options.getRole('role')?.id || null;
  if (sub === 'message') w.message = i.options.getString('text').replace(/\\n/g, '\n');
  if (sub === 'toggle') w.enabled = i.options.getBoolean('enabled');
  db.save();
  ok(i, '✅ Updated.\n\n' + status());
});

// ---------- Trainee sector ----------
add(new S().setName('trainee').setDescription('Trainee sector')
  .addSubcommand(s => s.setName('setup').setDescription('Create the Trainee sector: announcements, trainings, general, media and 3 lounges')
    .addRoleOption(o => o.setName('trainee_role').setDescription('Existing trainee role (a "Trainee" role is created if you skip this)'))
    .addBooleanOption(o => o.setName('give_on_accept').setDescription('Give this role to accepted applicants (default: yes if no accept role is set yet)'))),
'admin', async i => {
  await i.deferReply({ ephemeral: true });
  const guild = i.guild, g = db.guild(i.guildId), me = guild.members.me, made = [], reused = [], warn = [];
  g.setup.trainee ??= { roleId: null, channels: {} };
  const t = g.setup.trainee;

  let role = i.options.getRole('trainee_role') || (t.roleId && guild.roles.cache.get(t.roleId));
  if (!role) {
    role = await guild.roles.create({ name: 'Trainee', color: 0x3498db, reason: 'Trainee sector' }).catch(e => { warn.push(`Could not create the Trainee role: ${e.message}`); return null; });
    if (role) made.push(`${role}`);
  }
  if (!role) return i.editReply('❌ ' + warn.join('\n'));
  t.roleId = role.id;

  const staff = staffRoleIds(guild), bot = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'ManageChannels', 'EmbedLinks'] };
  const hide = { id: guild.id, deny: ['ViewChannel'] };
  const staffText = staff.map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages', 'AttachFiles', 'EmbedLinks', 'ManageMessages'] }));
  const staffVoice = staff.map(id => ({ id, allow: ['ViewChannel', 'Connect', 'Speak', 'MoveMembers', 'MuteMembers'] }));
  const text = readOnly => [hide, bot, ...staffText,
    readOnly ? { id: role.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }
             : { id: role.id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages', 'AttachFiles', 'EmbedLinks'] }];
  const voice = [hide, bot, ...staffVoice, { id: role.id, allow: ['ViewChannel', 'Connect', 'Speak', 'Stream'] }];

  const ensure = async (key, opts) => {
    const have = t.channels[key] && guild.channels.cache.get(t.channels[key]);
    if (have) { reused.push(`${have}`); return have; }
    try { const c = await guild.channels.create({ reason: 'Trainee sector', ...opts }); t.channels[key] = c.id; made.push(`${c}`); return c; }
    catch (e) { warn.push(`Could not create **${opts.name}**: ${e.message}`); return null; }
  };
  const cat = await ensure('category', { name: styled(guild, 'category', 'Trainee Sector', '🎓'), type: ChannelType.GuildCategory,
    permissionOverwrites: [hide, bot, { id: role.id, allow: ['ViewChannel'] }, ...staff.map(id => ({ id, allow: ['ViewChannel'] }))] });
  const parent = cat?.id;
  await ensure('announcements', { name: styled(guild, 'text', 'trainee announcements', '📢'), type: ChannelType.GuildText, parent, topic: 'Announcements for trainees', permissionOverwrites: text(true) });
  await ensure('trainings', { name: styled(guild, 'text', 'trainings', '📚'), type: ChannelType.GuildText, parent, topic: 'Training sessions and schedules', permissionOverwrites: text(false) });
  await ensure('general', { name: styled(guild, 'text', 'trainee general', '💬'), type: ChannelType.GuildText, parent, topic: 'General chat for trainees', permissionOverwrites: text(false) });
  await ensure('media', { name: styled(guild, 'text', 'trainee media', '📸'), type: ChannelType.GuildText, parent, topic: 'Screenshots and clips', permissionOverwrites: text(false) });
  for (const n of [1, 2, 3]) await ensure(`lounge${n}`, { name: styled(guild, 'voice', 'Lounge', '🔊', [String(n)]), type: ChannelType.GuildVoice, parent, permissionOverwrites: voice });

  const link = i.options.getBoolean('give_on_accept');
  const linked = link === true || (link === null && !g.apps.acceptRole);
  if (linked) g.apps.acceptRole = role.id;
  db.save();
  if (role.position >= me.roles.highest.position) warn.push(`My role is below ${role}, so I can't hand it out. Move my role above it.`);
  if (!staff.length) warn.push('No staff roles found, so only admins can see the trainee channels. Add your staff roles with `/guardian-staff add`.');
  const lines = [
    made.length ? `**Created:** ${made.join(' ')}` : null,
    reused.length ? `**Already existed:** ${reused.join(' ')}` : null,
    `**Trainee role:** ${role}${linked ? ' — now given automatically when an application is accepted' : ''}`,
    'Only trainees and staff can see the sector. `#trainee-announcements` is read-only for trainees.',
  ].filter(Boolean).join('\n');
  i.editReply({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🎓 Trainee sector ready').setDescription(lines),
    ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs your attention').setDescription(warn.join('\n'))] : [])] });
});

// ---------- Honeypot ----------
add(new S().setName('honeypot').setDescription('Honeypot trap channel — posting there gets you banned')
  .addSubcommand(s => s.setName('setup').setDescription('Create the honeypot channel and its log channel')
    .addChannelOption(o => o.setName('channel').setDescription('Use an existing channel as the trap instead of creating one').addChannelTypes(ChannelType.GuildText))
    .addChannelOption(o => o.setName('log_channel').setDescription('Use an existing channel for honeypot logs').addChannelTypes(ChannelType.GuildText))
    .addRoleOption(o => o.setName('ping_role').setDescription('Role to ping when someone is caught'))
    .addStringOption(o => o.setName('server_name').setDescription('Name shown in the ban DM (default: the server name)').setMaxLength(60)))
  .addSubcommand(s => s.setName('add').setDescription('Make another channel a honeypot (the warning is posted in it)')
    .addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(ChannelType.GuildText)))
  .addSubcommand(s => s.setName('remove').setDescription('Stop a channel being a honeypot')
    .addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(ChannelType.GuildText)))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn the honeypot on or off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('exempt').setDescription('Should staff be exempt? (off = no exceptions, as the warning says)').addBooleanOption(o => o.setName('enabled').setDescription('Exempt staff?').setRequired(true)))
  .addSubcommand(s => s.setName('test').setDescription('Send yourself the ban DM and a test log entry — nobody is banned'))
  .addSubcommand(s => s.setName('status').setDescription('Show the honeypot settings')),
'admin', async i => {
  const h = db.guild(i.guildId).honeypot, sub = i.options.getSubcommand(), hp = i.client.honeypot;
  if (sub === 'status') return ok(i, `**Honeypot:** ${h.enabled ? '🟢 ON' : '🔴 OFF'}\n**Trap channels:** ${h.channels.map(x => `<#${x}>`).join(' ') || 'none'}\n**Log channel:** ${h.logChannel ? `<#${h.logChannel}>` : 'security log'}\n**Staff exempt:** ${h.exemptStaff ? 'yes' : 'no'}\n**Ping role:** ${h.pingRole ? `<@&${h.pingRole}>` : 'none'}\n**Name in DM:** ${h.name || i.guild.name}\n**Caught so far:** ${h.caught}`);
  if (sub === 'toggle') { h.enabled = i.options.getBoolean('enabled'); db.save(); return ok(i, `🪤 Honeypot **${h.enabled ? 'ON' : 'OFF'}**.`); }
  if (sub === 'exempt') { h.exemptStaff = i.options.getBoolean('enabled'); db.save(); return ok(i, `🪤 Staff are now **${h.exemptStaff ? 'exempt' : 'not exempt'}** (the server owner is always exempt).`); }
  if (sub === 'remove') { const c = i.options.getChannel('channel'); h.channels = h.channels.filter(x => x !== c.id); db.save(); return ok(i, `✅ ${c} is no longer a honeypot.`); }
  await i.deferReply({ ephemeral: true });
  if (sub === 'add') { const warn = []; const c = i.options.getChannel('channel'); await hp.arm(i.guild, c, warn); return i.editReply(`🪤 ${c} is now a honeypot. The warning was posted there.${warn.length ? '\n' + warn.join('\n') : ''}`); }
  if (sub === 'test') { await hp.test(i.guild, i.user, i.channel); return i.editReply('🧪 Test sent — check your DMs and the honeypot log channel. Nobody was banned.'); }
  const { trap, logCh, made, warn } = await hp.setup(i.guild, { channel: i.options.getChannel('channel'), logChannel: i.options.getChannel('log_channel'), pingRole: i.options.getRole('ping_role'), name: i.options.getString('server_name') });
  i.editReply({ embeds: [
    new EmbedBuilder().setColor('Red').setTitle('🪤 Honeypot ready').setDescription(
      `**Trap channel:** ${trap || 'not created'}\n**Logs:** ${logCh || 'security log'}\n${made.length ? `**Created:** ${made.join(' ')}\n` : ''}Anyone who posts in the trap has their message deleted, gets a DM, is banned, and is logged. Staff are **not** exempt (change with \`/honeypot exempt\`). Test safely with \`/honeypot test\`.`),
    ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs attention').setDescription(warn.join('\n'))] : []),
  ] });
});

// ---------- Lockdown ----------
add(new S().setName('lockdown').setDescription('Server lockdown (stops chat in public channels, pauses invites, announces it)')
  .addSubcommand(s => s.setName('start').setDescription('Start a REAL lockdown now')
    .addStringOption(o => o.setName('reason').setDescription('Why? (shown in the announcement)').setRequired(true).setMaxLength(300))
    .addIntegerOption(o => o.setName('minutes').setDescription('End automatically after this many minutes (default: until you end it)').setMinValue(1).setMaxValue(1440)))
  .addSubcommand(s => s.setName('end').setDescription('End the lockdown and restore every channel'))
  .addSubcommand(s => s.setName('test').setDescription('TEST the system: posts a test announcement, locks nothing')
    .addIntegerOption(o => o.setName('minutes').setDescription('How long before "test complete" is posted (default 2)').setMinValue(1).setMaxValue(30)))
  .addSubcommand(s => s.setName('status').setDescription('Show lockdown status and settings'))
  .addSubcommand(s => s.setName('setup').setDescription('Set the announcement channel (admins)')
    .addChannelOption(o => o.setName('channel').setDescription('Announcement channel (created if you skip this)').addChannelTypes(ChannelType.GuildText))
    .addRoleOption(o => o.setName('ping_role').setDescription('Role to ping in announcements (pick @everyone to ping everyone)')))
  .addSubcommand(s => s.setName('auto').setDescription('Automatic lockdown when anti-raid detects a raid (admins)')
    .addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('How long an automatic lockdown lasts (default 15)').setMinValue(1).setMaxValue(240)))
  .addSubcommand(s => s.setName('exempt').setDescription('Channels that stay open during a lockdown (admins)')
    .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
    .addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true))),
'staff', async i => {
  const l = db.guild(i.guildId).lockdown, sub = i.options.getSubcommand(), ld = i.client.lockdown;
  if (['setup', 'auto', 'exempt'].includes(sub) && !isAdmin(i.member)) return ok(i, '⛔ Admins only.');
  try {
    if (sub === 'status') {
      return ok(i, `**Lockdown:** ${l.active ? `🔴 ACTIVE${l.isAuto ? ' (automatic)' : ''} — started <t:${Math.floor(l.startedAt / 1000)}:R>${l.endsAt ? `, ends <t:${Math.floor(l.endsAt / 1000)}:R>` : ''}` : '🟢 not active'}\n**Announcements:** ${l.channel ? `<#${l.channel}>` : 'not set — run `/lockdown setup`'}\n**Auto-lockdown on raids:** ${l.auto !== false ? `on (${l.autoMinutes || 15} min)` : 'off'}\n**Exempt channels:** ${l.exempt.map(x => `<#${x}>`).join(' ') || 'none (honeypot, verify and the announcement channel are always exempt)'}\n**Ping:** ${l.pingRole ? (l.pingRole === i.guildId ? '@everyone' : `<@&${l.pingRole}>`) : 'none'}`);
    }
    if (sub === 'auto') { l.auto = i.options.getBoolean('enabled'); const m = i.options.getInteger('minutes'); if (m) l.autoMinutes = m; db.save(); return ok(i, `🚨 Automatic lockdown **${l.auto ? 'ON' : 'OFF'}** (${l.autoMinutes || 15} min).`); }
    if (sub === 'exempt') {
      const c = i.options.getChannel('channel'), add = i.options.getString('action') === 'add';
      l.exempt = add ? [...new Set([...l.exempt, c.id])] : l.exempt.filter(x => x !== c.id); db.save();
      return ok(i, `✅ ${c} ${add ? 'will stay open' : 'will be locked'} during a lockdown.`);
    }
    await i.deferReply({ ephemeral: true });
    if (sub === 'setup') {
      let ch = i.options.getChannel('channel');
      if (!ch) ch = await i.guild.channels.create({ name: styled(i.guild, 'text', 'lockdown announcements', '🔒'), type: ChannelType.GuildText, topic: 'Lockdown announcements',
        permissionOverwrites: [{ id: i.guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, { id: i.guild.members.me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'MentionEveryone'] }] });
      l.channel = ch.id; const r = i.options.getRole('ping_role'); if (r) l.pingRole = r.id; db.save();
      return i.editReply(`✅ Lockdown announcements go to ${ch}${r ? ` and ping ${r.id === i.guildId ? '@everyone' : r}` : ''}. Try it safely with \`/lockdown test\`.`);
    }
    if (sub === 'test') {
      const mins = i.options.getInteger('minutes') || 2, r = await ld.test(i.guild, i.user, mins);
      return i.editReply(`🧪 Test announcement posted in <#${l.channel}> — nothing was locked. A "test complete" message follows in ${mins} min.\n**Would lock:** ${r.channels} channels • **Manage Channels:** ${r.manageChannels ? '✅' : '❌ missing'} • **Can pause invites:** ${r.invites ? '✅' : '❌'} • **Staff roles that keep talking:** ${r.staffRoles}`);
    }
    if (sub === 'start') {
      if (!l.channel) return i.editReply('❌ Set an announcement channel first with `/lockdown setup`.');
      const r = await ld.start(i.guild, { reason: i.options.getString('reason'), by: i.user, minutes: i.options.getInteger('minutes') });
      return i.editReply(`🔒 Lockdown started — locked **${r.locked}/${r.total}** channels.${r.failed ? ` ⚠️ ${r.failed} failed (check my permissions).` : ''} End it with \`/lockdown end\`.`);
    }
    const r = await ld.end(i.guild, i.user);
    return i.editReply(`🔓 Lockdown ended.${r.failed ? ` ⚠️ ${r.failed} channel(s) could not be restored.` : ''}`);
  } catch (err) { return (i.deferred ? i.editReply('❌ ' + err.message) : ok(i, '❌ ' + err.message)); }
});

// ---------- Partnerships ----------
add(new S().setName('partnership').setDescription('Partnerships')
  .addSubcommand(s => s.setName('request').setDescription('Ask to partner with this server (the bot will DM you)'))
  .addSubcommand(s => s.setName('setup').setDescription('Create the partnership channels (admins)')
    .addIntegerOption(o => o.setName('min_members').setDescription('Minimum member count for partners (default 100)').setMinValue(1))
    .addRoleOption(o => o.setName('ping_role').setDescription('Role to ping when a partner advert is posted'))
    .addRoleOption(o => o.setName('partner_role').setDescription('Role given to accepted partners in this server')))
  .addSubcommand(s => s.setName('requirements').setDescription('Set the requirements text (admins). Leave empty to use the default').addStringOption(o => o.setName('text').setDescription('Use \\n for new lines').setMaxLength(1500)))
  .addSubcommand(s => s.setName('ourad').setDescription('Set OUR advertisement that new partners are asked to post (admins)').addStringOption(o => o.setName('text').setDescription('Include your invite link').setRequired(true).setMaxLength(1500)))
  .addSubcommand(s => s.setName('list').setDescription('List current partners (staff)'))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a partner and delete their advert (staff)').addStringOption(o => o.setName('server').setDescription('Partner server name or ID').setRequired(true))),
null, async i => {
  const p = db.guild(i.guildId).partnership, sub = i.options.getSubcommand(), pt = i.client.partnership;
  if (sub === 'request') return pt.begin(i);
  if (['setup', 'requirements', 'ourad'].includes(sub) && !isAdmin(i.member)) return ok(i, '⛔ Admins only.');
  if (['list', 'remove'].includes(sub) && !isStaff(i.member)) return ok(i, '⛔ Staff only.');
  if (sub === 'list') { const l = Object.values(p.partners); return ok(i, l.length ? l.map(x => `🤝 **${x.name}** — ${x.link} • since <t:${Math.floor(x.at / 1000)}:D>`).join('\n').slice(0, 1900) : 'No partners yet.'); }
  if (sub === 'remove') {
    const q = i.options.getString('server').toLowerCase(), hit = Object.values(p.partners).find(x => x.guildId === q || x.name.toLowerCase() === q) || Object.values(p.partners).find(x => x.name.toLowerCase().includes(q));
    if (!hit) return ok(i, 'No partner matches that name or ID.');
    await pt.removePartner(i.guild, hit); return ok(i, `🗑️ Removed **${hit.name}** and deleted their advert.`);
  }
  if (sub === 'requirements') { const t = i.options.getString('text'); p.requirementsText = t ? t.replace(/\\n/g, '\n') : null; db.save(); return ok(i, t ? '✅ Requirements updated.' : '✅ Requirements reset to the default.'); }
  if (sub === 'ourad') { p.ourAd = i.options.getString('text').replace(/\\n/g, '\n'); db.save(); return ok(i, '✅ Our advertisement saved — it is DMed to partners when you accept them.'); }
  await i.deferReply({ ephemeral: true });
  const mm = i.options.getInteger('min_members'), pr = i.options.getRole('ping_role'), pa = i.options.getRole('partner_role');
  if (mm) p.minMembers = mm; if (pr) p.pingRole = pr.id; if (pa) p.partnerRole = pa.id;
  const { made, warn } = await pt.setup(i.guild);
  return i.editReply({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🤝 Partnerships ready').setDescription(
    `${made.length ? `**Created:** ${made.join(' ')}\n` : 'Channels already exist.\n'}**Minimum members:** ${p.minMembers}\nMembers press **Request a partnership** in ${p.infoChannel ? `<#${p.infoChannel}>` : 'the info channel'} (or use \`/guardian-partnership request\`) and I DM them the requirements.\nSet our advert for partners with \`/guardian-partnership ourad\`.`),
    ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs attention').setDescription(warn.join('\n'))] : [])] });
});

// ---------- Staff management (infractions, promotions, suspensions, investigations) ----------
const mgrOnly = i => i.client.hr.canManage(i.member);
const NOPE = '⛔ Only management can use this. An admin can add a manager role with `/guardian-hr setup manager_role:@Role`.';
const when = ms => `<t:${Math.floor(ms / 1000)}:d>`;
const failed = (i, e) => (i.deferred ? i.editReply('❌ ' + e.message) : ok(i, '❌ ' + e.message));

add(new S().setName('hr').setDescription('Staff management setup')
  .addSubcommand(s => s.setName('setup').setDescription('Create the infractions, promotions, suspensions and investigation channels')
    .addRoleOption(o => o.setName('manager_role').setDescription('Role allowed to manage staff (infractions, promotions, suspensions)'))
    .addRoleOption(o => o.setName('suspended_role').setDescription('Role given while someone is suspended (optional)')))
  .addSubcommand(s => s.setName('ladder').setDescription('Promotion ladder, lowest rank first')
    .addStringOption(o => o.setName('action').setDescription('What to do').setRequired(true).addChoices({ name: 'Add (as the next rank up)', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'Clear', value: 'clear' }, { name: 'Show', value: 'show' }))
    .addRoleOption(o => o.setName('role').setDescription('Role (for add/remove)')))
  .addSubcommand(s => s.setName('managers').setDescription('Roles allowed to manage staff')
    .addStringOption(o => o.setName('action').setDescription('What to do').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'Show', value: 'show' }))
    .addRoleOption(o => o.setName('role').setDescription('Role'))),
'admin', async i => {
  const h = db.guild(i.guildId).hr, sub = i.options.getSubcommand(), role = i.options.getRole('role'), act = i.options.getString('action');
  const show = ids => ids.map(x => `<@&${x}>`).join(' ➜ ') || 'none';
  if (sub === 'setup') {
    await i.deferReply({ ephemeral: true });
    const { made, warn } = await i.client.hr.setup(i.guild, { managerRole: i.options.getRole('manager_role'), suspendedRole: i.options.getRole('suspended_role') });
    return i.editReply({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🗂️ Staff management ready').setDescription(
      `${made.length ? `**Created:** ${made.join(' ')}\n` : 'Channels already exist.\n'}**Managers:** ${show(h.managerRoles)}\n**Ladder:** ${show(h.ladder)}\n**Suspended role:** ${h.suspendedRole ? `<@&${h.suspendedRole}>` : 'none'}\nSet your ranks with \`/guardian-hr ladder add\`.`),
      ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs attention').setDescription(warn.join('\n'))] : [])] });
  }
  const key = sub === 'ladder' ? 'ladder' : 'managerRoles';
  if (act === 'clear') h.ladder = [];
  else if (act !== 'show') {
    if (!role) return ok(i, 'Pick a role.');
    if (act === 'add') { if (!h[key].includes(role.id)) h[key].push(role.id); } else h[key] = h[key].filter(x => x !== role.id);
  }
  db.save();
  ok(i, sub === 'ladder' ? `**Ladder (lowest → highest):** ${show(h.ladder)}` : `**Managers:** ${show(h.managerRoles)}`);
});

add(new S().setName('infract').setDescription('Give a staff member an infraction')
  .addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true))
  .addStringOption(o => o.setName('type').setDescription('Type').setRequired(true).addChoices({ name: 'Notice', value: 'Notice' }, { name: 'Warning', value: 'Warning' }, { name: 'Strike', value: 'Strike' }, { name: 'Demotion', value: 'Demotion' }, { name: 'Termination', value: 'Termination' }))
  .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(500))
  .addStringOption(o => o.setName('notes').setDescription('Private notes').setMaxLength(500)),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  const u = i.options.getUser('user');
  if (u.bot) return ok(i, 'You can\'t give a bot an infraction.');
  await i.deferReply({ ephemeral: true });
  try {
    const r = await i.client.hr.infract(i.guild, i.user, u, { type: i.options.getString('type'), reason: i.options.getString('reason'), notes: i.options.getString('notes') });
    i.editReply(`✅ Infraction **#${r.rec.id}** (${r.rec.type}) recorded for ${u}. Active strikes: **${r.strikes}**.${r.effect ? `\n${r.effect}` : ''}\nDM ${r.delivered ? 'delivered' : 'failed (their DMs are closed)'}.`);
  } catch (e) { failed(i, e); }
});

add(new S().setName('infractions').setDescription('View or revoke staff infractions')
  .addSubcommand(s => s.setName('view').setDescription('List a staff member\'s infractions').addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true)))
  .addSubcommand(s => s.setName('revoke').setDescription('Revoke an infraction').addIntegerOption(o => o.setName('id').setDescription('Infraction number').setRequired(true).setMinValue(1))),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  if (i.options.getSubcommand() === 'revoke') { try { await i.client.hr.revoke(i.guild, i.options.getInteger('id'), i.user); return ok(i, '✅ Infraction revoked.'); } catch (e) { return failed(i, e); } }
  const u = i.options.getUser('user'), list = i.client.hr.profile(i.guild, u.id).infractions;
  ok(i, list.length ? list.slice(-15).map(r => `${r.revoked ? '~~' : ''}**#${r.id}** ${r.type} — ${r.reason} (${when(r.at)}, by <@${r.by}>)${r.revoked ? '~~ *revoked*' : ''}`).join('\n').slice(0, 1900) : `${u} has no infractions.`);
});

add(new S().setName('promote').setDescription('Promote a staff member')
  .addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(500))
  .addRoleOption(o => o.setName('role').setDescription('Specific role to give (default: the next rank on the ladder)')),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  await i.deferReply({ ephemeral: true });
  try {
    const u = i.options.getUser('user'), r = await i.client.hr.promote(i.guild, i.user, u, { role: i.options.getRole('role'), reason: i.options.getString('reason') });
    i.editReply(`🎉 Promoted ${u} to <@&${r.to}>. DM ${r.delivered ? 'delivered' : 'failed'}.`);
  } catch (e) { failed(i, e); }
});

add(new S().setName('suspend').setDescription('Suspend a staff member (their staff roles are removed, then restored)')
  .addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true))
  .addStringOption(o => o.setName('duration').setDescription('e.g. 12h, 3d, 2w, or permanent').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(500)),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  await i.deferReply({ ephemeral: true });
  try {
    const u = i.options.getUser('user'), ms = i.client.hr.parseDuration(i.options.getString('duration'));
    const r = await i.client.hr.suspend(i.guild, i.user, u, { ms, reason: i.options.getString('reason') });
    i.editReply(`⛔ ${u} suspended${r.rec.endsAt ? ` until <t:${Math.floor(r.rec.endsAt / 1000)}:F>` : ' until lifted'}. Removed ${r.removed} role(s). DM ${r.delivered ? 'delivered' : 'failed'}.`);
  } catch (e) { failed(i, e); }
});
add(new S().setName('unsuspend').setDescription('End a staff suspension early and restore their roles')
  .addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true)),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  await i.deferReply({ ephemeral: true });
  try { const u = i.options.getUser('user'), r = await i.client.hr.unsuspend(i.guild, u.id, i.user); i.editReply(`✅ ${u} unsuspended — ${r.restored} role(s) restored.`); } catch (e) { failed(i, e); }
});

add(new S().setName('investigation').setDescription('Staff investigations (confidential case channels)')
  .addSubcommand(s => s.setName('open').setDescription('Open an investigation').addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true)).addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(500)))
  .addSubcommand(s => s.setName('note').setDescription('Add a note to an open investigation').addIntegerOption(o => o.setName('id').setDescription('Case number').setRequired(true).setMinValue(1)).addStringOption(o => o.setName('text').setDescription('Note').setRequired(true).setMaxLength(1000)))
  .addSubcommand(s => s.setName('view').setDescription('View an investigation').addIntegerOption(o => o.setName('id').setDescription('Case number').setRequired(true).setMinValue(1)))
  .addSubcommand(s => s.setName('list').setDescription('List investigations'))
  .addSubcommand(s => s.setName('close').setDescription('Close an investigation and save a transcript').addIntegerOption(o => o.setName('id').setDescription('Case number').setRequired(true).setMinValue(1))
    .addStringOption(o => o.setName('outcome').setDescription('Outcome').setRequired(true).addChoices({ name: 'Substantiated', value: 'Substantiated' }, { name: 'Unsubstantiated', value: 'Unsubstantiated' }, { name: 'Inconclusive', value: 'Inconclusive' }))
    .addStringOption(o => o.setName('summary').setDescription('Summary of findings').setRequired(true).setMaxLength(800))),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  const sub = i.options.getSubcommand(), h = db.guild(i.guildId).hr, hr = i.client.hr;
  if (sub === 'list') { const l = Object.values(h.investigations); return ok(i, l.length ? l.slice(-20).map(c => `**#${c.id}** <@${c.userId}> — ${c.status}${c.outcome ? ` (${c.outcome})` : ''} • ${c.reason.slice(0, 50)}`).join('\n') : 'No investigations yet.'); }
  if (sub === 'view') {
    const c = h.investigations[i.options.getInteger('id')]; if (!c) return ok(i, 'No such investigation.');
    return i.reply({ ephemeral: true, embeds: [new EmbedBuilder().setColor('Purple').setTitle(`🔎 Investigation #${c.id} — ${c.status}`).addFields({ name: 'Subject', value: `<@${c.userId}>`, inline: true }, { name: 'Opened by', value: `<@${c.by}>`, inline: true },
      { name: 'Reason', value: c.reason }, { name: `Notes (${c.notes.length})`, value: c.notes.slice(-5).map(n => `• ${n.text.slice(0, 150)} — <@${n.by}>`).join('\n') || 'none' }, ...(c.outcome ? [{ name: 'Outcome', value: `${c.outcome}: ${c.summary}` }] : []))] });
  }
  await i.deferReply({ ephemeral: true });
  try {
    if (sub === 'open') { const u = i.options.getUser('user'), r = await hr.openInvestigation(i.guild, i.user, u, i.options.getString('reason')); return i.editReply(`🔎 Investigation **#${r.rec.id}** opened for ${u} — ${r.channel}. The subject was **not** notified.`); }
    if (sub === 'note') { await hr.addNote(i.guild, i.options.getInteger('id'), i.user, i.options.getString('text')); return i.editReply('📝 Note added.'); }
    await hr.closeInvestigation(i.guild, i.options.getInteger('id'), i.user, i.options.getString('outcome'), i.options.getString('summary'));
    return i.editReply('🔒 Investigation closed. The transcript was saved to the investigation log.');
  } catch (e) { failed(i, e); }
});

add(new S().setName('staffprofile').setDescription('A staff member\'s full record (management only)')
  .addUserOption(o => o.setName('user').setDescription('Staff member').setRequired(true)),
null, async i => {
  if (!mgrOnly(i)) return ok(i, NOPE);
  const u = i.options.getUser('user'), p = i.client.hr.profile(i.guild, u.id), m = await i.guild.members.fetch(u.id).catch(() => null), h = db.guild(i.guildId).hr;
  const rank = m ? h.ladder.filter(id => m.roles.cache.has(id)).map(id => `<@&${id}>`).pop() : null;
  const active = p.infractions.filter(r => !r.revoked);
  i.reply({ ephemeral: true, embeds: [new EmbedBuilder().setColor('Blue').setTitle(`🗂️ Staff profile — ${u.username}`).setThumbnail(u.displayAvatarURL()).addFields(
    { name: 'Rank', value: rank || 'None on the ladder', inline: true }, { name: 'Status', value: p.suspended ? `⛔ Suspended${p.suspended.endsAt ? ` until <t:${Math.floor(p.suspended.endsAt / 1000)}:R>` : ''}` : '🟢 Active', inline: true },
    { name: 'Joined', value: m?.joinedTimestamp ? when(m.joinedTimestamp) : 'unknown', inline: true },
    { name: `Infractions (${active.length} active / ${p.infractions.length} total)`, value: active.slice(-5).map(r => `#${r.id} ${r.type} — ${r.reason.slice(0, 60)} (${when(r.at)})`).join('\n') || 'none' },
    { name: `Promotions (${p.promotions.length})`, value: p.promotions.slice(-5).map(r => `#${r.id} ➜ <@&${r.to}> (${when(r.at)})`).join('\n') || 'none' },
    { name: `Suspensions (${p.suspensions.length})`, value: p.suspensions.slice(-3).map(r => `#${r.id} — ${r.reason.slice(0, 60)} (${when(r.at)})`).join('\n') || 'none' },
    { name: `Investigations (${p.investigations.length})`, value: p.investigations.slice(-3).map(c => `#${c.id} ${c.status}${c.outcome ? ` — ${c.outcome}` : ''}`).join('\n') || 'none' })] });
});

// ---------- Server startup / shutdown announcements ----------
const PING_CHOICES = [{ name: '@everyone', value: 'everyone' }, { name: '@here', value: 'here' }, { name: 'No ping', value: 'none' }];
const startupEmbed = (serverName, code, liveIn) => new EmbedBuilder().setColor('Green').setTitle(`🌴 ${serverName.toUpperCase()} — SERVER STARTING UP! 🚨`)
  .setDescription(`Welcome to ${serverName}!\n\n📢 **SERVER STARTUP IN PROGRESS**`)
  .addFields(
    ...(code ? [{ name: 'Code', value: `\`${code}\`` }] : []),
    { name: '📋 SERVER RULES', value: '• Respect all players and staff\n• Follow realistic RP procedures\n• No RDM or VDM\n• No exploiting or abusing glitches\n• Stay in character during scenes\n• Follow staff instructions\n• Most importantly — have fun!' },
    { name: '🔊 Get ready', value: 'Please join your assigned department, get your uniform on, and prepare your vehicle.' },
    { name: '⏰ Status', value: liveIn ? `Server goes live <t:${Math.floor((Date.now() + liveIn * 60000) / 1000)}:R>!` : 'Server will be going live shortly!' })
  .setFooter({ text: `🌴 ${serverName} — Server announcement` }).setTimestamp();
const shutdownEmbed = (serverName, reason, inMin) => new EmbedBuilder().setColor('Red').setTitle(`🌴 ${serverName.toUpperCase()} — SERVER SHUTTING DOWN! 🛑`)
  .setDescription(`Thank you for your time in ${serverName}!\n\n📢 **SERVER SHUTDOWN IN PROGRESS**`)
  .addFields(
    ...(reason ? [{ name: 'Reason', value: reason }] : []),
    { name: '⏰ Shutdown', value: inMin ? `The server shuts down <t:${Math.floor((Date.now() + inMin * 60000) / 1000)}:R>.` : 'The server is shutting down now.' },
    { name: '🔊 Please wrap up', value: '• Finish your current scenes and calls\n• Return to a safe location\n• Do not start any new scenes\n• Follow staff instructions' },
    { name: '🙏 Thank you', value: 'Thank you to everyone who made today great. See you next session!' })
  .setFooter({ text: `🌴 ${serverName} — Server announcement` }).setTimestamp();

async function postAnnouncement(i, embed) {
  const g = db.guild(i.guildId), chOpt = i.options.getChannel('channel');
  if (chOpt) { g.setup.announceChannel = chOpt.id; db.save(); }
  const ch = chOpt || (g.setup.announceChannel && i.guild.channels.cache.get(g.setup.announceChannel)) || i.channel;
  const role = i.options.getRole('ping_role'), ping = i.options.getString('ping') || 'everyone';
  const content = role ? `<@&${role.id}>` : ping === 'everyone' ? '@everyone' : ping === 'here' ? '@here' : undefined;
  await ch.send({ content, allowedMentions: { parse: !role && ping !== 'none' ? ['everyone'] : [], roles: role ? [role.id] : [] }, embeds: [embed] });
  return ch;
}
const annOptions = s => s
  .addChannelOption(o => o.setName('channel').setDescription('Channel to post in (remembered for next time)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addStringOption(o => o.setName('ping').setDescription('Who to ping (default @everyone)').addChoices(...PING_CHOICES))
  .addRoleOption(o => o.setName('ping_role').setDescription('Ping this role instead'));

add(annOptions(new S().setName('startup').setDescription('Post the server startup announcement')
  .addStringOption(o => o.setName('code').setDescription('Server join code (remembered for next time)').setMaxLength(20))
  .addIntegerOption(o => o.setName('live_in').setDescription('Minutes until the server goes live (shows a countdown)').setMinValue(1).setMaxValue(180))),
'staff', async i => {
  const g = db.guild(i.guildId);
  await i.deferReply({ ephemeral: true });
  try {
    const code = (i.options.getString('code') || g.setup.startupCode || '').trim();
    if (code) g.setup.startupCode = code;
    db.save();
    const ch = await postAnnouncement(i, startupEmbed(i.guild.name, code, i.options.getInteger('live_in')));
    log(i.guild, new EmbedBuilder().setColor('Green').setTitle('📢 Startup announcement posted').setDescription(`By ${i.user} in ${ch} (code ${code})`).setTimestamp());
    i.editReply(`✅ Startup announcement posted in ${ch}${code ? ` (code \`${code}\`)` : ''}.`);
  } catch (e) { i.editReply(`❌ I couldn't post it: ${e.message}. Check I can send messages${i.options.getString('ping') === 'none' ? '' : ' and mention @everyone'} in that channel.`); }
});
add(annOptions(new S().setName('shutdown').setDescription('Post the server shutdown announcement')
  .addStringOption(o => o.setName('reason').setDescription('Optional reason').setMaxLength(200))
  .addIntegerOption(o => o.setName('shutdown_in').setDescription('Minutes until shutdown (shows a countdown)').setMinValue(1).setMaxValue(120))),
'staff', async i => {
  await i.deferReply({ ephemeral: true });
  try {
    const ch = await postAnnouncement(i, shutdownEmbed(i.guild.name, i.options.getString('reason'), i.options.getInteger('shutdown_in')));
    log(i.guild, new EmbedBuilder().setColor('Red').setTitle('📢 Shutdown announcement posted').setDescription(`By ${i.user} in ${ch}`).setTimestamp());
    i.editReply(`✅ Shutdown announcement posted in ${ch}.`);
  } catch (e) { i.editReply(`❌ I couldn't post it: ${e.message}. Check I can send messages${i.options.getString('ping') === 'none' ? '' : ' and mention @everyone'} in that channel.`); }
});

// ---------- Dangerous-permission guard ----------
add(new S().setName('permguard').setDescription('Dangerous-permission guard (reverts risky permissions handed out by untrusted users)')
  .addSubcommand(s => s.setName('status').setDescription('Show the guard settings'))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn the guard on or off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('punish').setDescription('Punish whoever handed out the permission (same punishment as anti-nuke)').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('allowrole').setDescription('A role the guard ignores (e.g. one you manage by hand)')
    .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
    .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true))),
'admin', async i => {
  const c = db.guild(i.guildId).permguard, sub = i.options.getSubcommand();
  const show = () => `🛡️ Permission guard **${c.enabled ? 'ON' : 'OFF'}** • punish the granter: **${c.punish ? 'yes' : 'no'}**\nWatches: Administrator, Manage Server/Roles/Channels/Webhooks, Ban/Kick Members, Mention Everyone.\nIgnored roles: ${c.allowRoles.map(x => `<@&${x}>`).join(' ') || 'none'}\nThe server owner and whitelisted users are always allowed to grant these.`;
  if (sub === 'status') return ok(i, show());
  if (!isWhitelisted(i.guild, i.user.id)) return ok(i, '⛔ Only the server owner and whitelisted users can change the guard.');
  if (sub === 'toggle') c.enabled = i.options.getBoolean('enabled');
  if (sub === 'punish') c.punish = i.options.getBoolean('enabled');
  if (sub === 'allowrole') { const r = i.options.getRole('role'); c.allowRoles = i.options.getString('action') === 'add' ? [...new Set([...c.allowRoles, r.id])] : c.allowRoles.filter(x => x !== r.id); }
  db.save(); ok(i, '✅ Updated.\n\n' + show());
});

// ---------- Scam and compromised-account detection ----------
add(new S().setName('scamguard').setDescription('Scam and compromised-account detection')
  .addSubcommand(s => s.setName('status').setDescription('Show the settings'))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn it on or off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('action').setDescription('What happens to an account that triggers it')
    .addStringOption(o => o.setName('action').setDescription('Action').setRequired(true).addChoices({ name: 'Timeout (default, reversible)', value: 'timeout' }, { name: 'Kick', value: 'kick' }, { name: 'Ban', value: 'ban' }))
    .addIntegerOption(o => o.setName('days').setDescription('Timeout length in days (default 28)').setMinValue(1).setMaxValue(28)))
  .addSubcommand(s => s.setName('allowdomain').setDescription('A domain the scam guard never treats as suspicious')
    .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
    .addStringOption(o => o.setName('domain').setDescription('e.g. mysite.com').setRequired(true))),
'admin', async i => {
  const c = db.guild(i.guildId).scam, sub = i.options.getSubcommand();
  const show = () => `🚨 Scam guard **${c.enabled ? 'ON' : 'OFF'}** • action: **${c.action}**${c.action === 'timeout' ? ` (${c.timeoutDays} days)` : ''} • caught so far: **${c.caught}**\nCatches scam wording with links, lookalike Discord/Steam domains, mass pings with links, and the same message spread across channels. Staff and whitelisted users are exempt.\nAllowed domains: ${c.allowDomains.join(', ') || 'none extra'}`;
  if (sub === 'status') return ok(i, show());
  if (sub === 'toggle') c.enabled = i.options.getBoolean('enabled');
  if (sub === 'action') { c.action = i.options.getString('action'); const d = i.options.getInteger('days'); if (d) c.timeoutDays = d; }
  if (sub === 'allowdomain') { const d = i.options.getString('domain').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]; c.allowDomains = i.options.getString('action') === 'add' ? [...new Set([...c.allowDomains, d])] : c.allowDomains.filter(x => x !== d); }
  db.save(); ok(i, '✅ Updated.\n\n' + show());
});

// ---------- Ban appeals ----------
add(new S().setName('appeals').setDescription('Ban appeals')
  .addSubcommand(s => s.setName('setup').setDescription('Create the staff appeals channel in THIS server (admins)')
    .addChannelOption(o => o.setName('channel').setDescription('Use an existing channel instead of creating one').addChannelTypes(ChannelType.GuildText))
    .addIntegerOption(o => o.setName('cooldown_days').setDescription('Days someone must wait after a denied appeal (default 7, 0 = none)').setMinValue(0).setMaxValue(90))
    .addStringOption(o => o.setName('invite').setDescription('Invite link to give people whose appeal is accepted')))
  .addSubcommand(s => s.setName('panel').setDescription('Post the "Submit a ban appeal" button here (use it in your appeals server) (admins)'))
  .addSubcommand(s => s.setName('toggle').setDescription('Open or close appeals').addBooleanOption(o => o.setName('open').setDescription('Open?').setRequired(true)))
  .addSubcommand(s => s.setName('list').setDescription('Recent appeals')),
'staff', async i => {
  const a = db.guild(i.guildId).appeals, sub = i.options.getSubcommand();
  if (['setup', 'panel', 'toggle'].includes(sub) && !isAdmin(i.member)) return ok(i, '⛔ Admins only.');
  if (sub === 'list') { const l = Object.values(a.items); return ok(i, l.length ? l.slice(-15).map(x => `**#${x.id}** <@${x.userId}> — ${x.status}${x.reason ? ` (${x.reason.slice(0, 40)})` : ''}`).join('\n') : 'No appeals yet.'); }
  if (sub === 'toggle') { a.open = i.options.getBoolean('open'); db.save(); return ok(i, `📨 Appeals are now **${a.open ? 'OPEN' : 'CLOSED'}**.`); }
  if (sub === 'panel') {
    await i.channel.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('📨 Ban appeals').setDescription('Were you banned from one of our servers? Press the button below to submit an appeal. You will be asked a few short questions, and our staff will review it and DM you the decision.\n\nPlease be honest and respectful — one appeal at a time.')],
      components: [i.client.appeals.panelRow()] });
    return ok(i, '✅ Panel posted.');
  }
  await i.deferReply({ ephemeral: true });
  const { made, warn } = await i.client.appeals.setup(i.guild, { cooldownDays: i.options.getInteger('cooldown_days'), invite: i.options.getString('invite'), channel: i.options.getChannel('channel') });
  i.editReply({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('📨 Appeals ready').setDescription(
    `${made.length ? `**Created:** ${made.join(' ')}\n` : ''}Appeals from people banned **in this server** go to <#${a.channel}>. Cooldown after a denial: **${a.cooldownDays} day(s)**.\nBanned people reach me through your appeals server — run \`/guardian-appeals panel\` there (the bot must be in it), or they can DM me "appeal" if we share a server.`),
    ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs attention').setDescription(warn.join('\n'))] : [])] });
});

// ---------- Auto-moderation ----------
const AM_FILTERS = [{ name: 'Anti-link', value: 'link' }, { name: 'Anti-invite', value: 'invite' }, { name: 'Anti-swear', value: 'swear' },
  { name: 'Anti-NSFW', value: 'nsfw' }, { name: 'Anti-spam', value: 'spam' }, { name: 'Anti-caps', value: 'caps' }];
const AM_LISTS = [{ name: 'Swear words', value: 'swear' }, { name: 'NSFW words', value: 'nsfw' }];
const listOpt = s => s.addStringOption(o => o.setName('list').setDescription('Which list').setRequired(true).addChoices(...AM_LISTS));
const cleanDomain = d => d.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].trim();

add(new S().setName('automod').setDescription('Auto-moderation: links, invites, swearing, NSFW, spam, caps')
  .addSubcommand(s => s.setName('status').setDescription('Show all auto-mod settings'))
  .addSubcommand(s => s.setName('toggle').setDescription('Turn one filter on or off')
    .addStringOption(o => o.setName('filter').setDescription('Filter').setRequired(true).addChoices(...AM_FILTERS))
    .addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('enableall').setDescription('Turn every filter on or off').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('punishment').setDescription('Timeout given when someone breaks a rule')
    .addIntegerOption(o => o.setName('timeout_min').setDescription('Minutes (0 = only delete the message)').setRequired(true).setMinValue(0).setMaxValue(10080)))
  .addSubcommand(s => s.setName('voicedisconnect').setDescription('Disconnect people from voice when they swear in text chat')
    .addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('ladder').setDescription('Make auto-mod violations count as warnings on the warn ladder').addBooleanOption(o => o.setName('enabled').setDescription('On?').setRequired(true)))
  .addSubcommand(s => s.setName('ladderskip').setDescription('Choose which filters do NOT count towards the ladder')
    .addStringOption(o => o.setName('filter').setDescription('Filter').setRequired(true).addChoices(...AM_FILTERS))
    .addBooleanOption(o => o.setName('skip').setDescription('Skip it (true) or count it (false)').setRequired(true)))
  .addSubcommand(s => s.setName('set').setDescription('Spam and caps thresholds')
    .addIntegerOption(o => o.setName('spam_messages').setDescription('Messages that count as spam').setMinValue(2).setMaxValue(20))
    .addIntegerOption(o => o.setName('spam_seconds').setDescription('...within this many seconds').setMinValue(1).setMaxValue(60))
    .addIntegerOption(o => o.setName('caps_percent').setDescription('Max % of capital letters').setMinValue(30).setMaxValue(100)))
  .addSubcommand(s => listOpt(s.setName('addword').setDescription('Add a blocked word')).addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true)))
  .addSubcommand(s => listOpt(s.setName('removeword').setDescription('Remove a blocked word')).addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true)))
  .addSubcommand(s => listOpt(s.setName('words').setDescription('Show a word list (only you can see it)')))
  .addSubcommand(s => s.setName('allowlink').setDescription('Allow a domain through the anti-link filter').addStringOption(o => o.setName('domain').setDescription('e.g. youtube.com').setRequired(true)))
  .addSubcommand(s => s.setName('removelink').setDescription('Stop allowing a domain').addStringOption(o => o.setName('domain').setDescription('Domain').setRequired(true)))
  .addSubcommand(s => s.setName('bypass').setDescription('Auto-mod ignores this user, role, or channel/category (links allowed too)')
    .addUserOption(o => o.setName('user').setDescription('User')).addRoleOption(o => o.setName('role').setDescription('Role')).addChannelOption(o => o.setName('channel').setDescription('Channel or category')))
  .addSubcommand(s => s.setName('unbypass').setDescription('Stop ignoring a user, role, or channel/category')
    .addUserOption(o => o.setName('user').setDescription('User')).addRoleOption(o => o.setName('role').setDescription('Role')).addChannelOption(o => o.setName('channel').setDescription('Channel or category'))),
'admin', async i => {
  const a = db.guild(i.guildId).automod, sub = i.options.getSubcommand(), on = b => (b ? '🟢 ON' : '🔴 OFF');
  const status = () => [
    ...AM_FILTERS.map(f => `${on(a[f.value].enabled)} **${f.name}**`),
    `🔇 Disconnect from voice on swearing: ${on(a.swearDisconnect)}`,
    `⚖️ Warn ladder: ${(a.ladder?.enabled ?? true) ? '🟢 ON' : '🔴 OFF'} — not counted: ${(a.ladder?.skip ?? ['caps']).join(', ') || 'none'} (when on, it replaces the flat timeout below)`,
    `⏱️ Timeout: **${a.timeoutMin ? a.timeoutMin + ' min' : 'none (delete only)'}**`,
    `📊 Spam: ${a.spam.messages} msgs / ${a.spam.seconds}s • Caps: ${a.caps.percent}%`,
    `🔗 Allowed domains: ${a.link.allow.join(', ') || 'none'}`,
    `🚪 Bypass: ${[...a.bypassChannels.map(x => `<#${x}>`), ...a.bypassRoles.map(x => `<@&${x}>`), ...(a.bypassUsers || []).map(x => `<@${x}>`)].join(' ') || 'none'} (staff always bypass)`,
  ].join('\n');

  if (sub === 'status') return ok(i, status());
  if (sub === 'toggle') a[i.options.getString('filter')].enabled = i.options.getBoolean('enabled');
  if (sub === 'ladder') { a.ladder ??= { enabled: true, skip: ['caps'] }; a.ladder.enabled = i.options.getBoolean('enabled'); }
  if (sub === 'ladderskip') { a.ladder ??= { enabled: true, skip: ['caps'] }; const f = i.options.getString('filter'), sk = i.options.getBoolean('skip'); a.ladder.skip = sk ? [...new Set([...a.ladder.skip, f])] : a.ladder.skip.filter(x => x !== f); }
  if (sub === 'enableall') AM_FILTERS.forEach(f => (a[f.value].enabled = i.options.getBoolean('enabled')));
  if (sub === 'voicedisconnect') a.swearDisconnect = i.options.getBoolean('enabled');
  if (sub === 'punishment') a.timeoutMin = i.options.getInteger('timeout_min');
  if (sub === 'set') {
    const m = i.options.getInteger('spam_messages'), s = i.options.getInteger('spam_seconds'), c = i.options.getInteger('caps_percent');
    if (m) a.spam.messages = m; if (s) a.spam.seconds = s; if (c) a.caps.percent = c;
  }
  if (['addword', 'removeword', 'words'].includes(sub)) {
    const list = a[i.options.getString('list')].words, w = i.options.getString('word')?.toLowerCase().trim();
    if (sub === 'words') return ok(i, list.length ? list.join(', ').slice(0, 1900) : 'The list is empty.');
    if (sub === 'addword' && !list.includes(w)) list.push(w);
    if (sub === 'removeword') { const x = list.indexOf(w); if (x >= 0) list.splice(x, 1); }
  }
  if (sub === 'allowlink') { const d = cleanDomain(i.options.getString('domain')); if (!a.link.allow.includes(d)) a.link.allow.push(d); }
  if (sub === 'removelink') a.link.allow = a.link.allow.filter(x => x !== cleanDomain(i.options.getString('domain')));
  if (sub === 'bypass' || sub === 'unbypass') {
    const ch = i.options.getChannel('channel'), role = i.options.getRole('role'), usr = i.options.getUser('user');
    if (!ch && !role && !usr) return ok(i, 'Pick a user, a role, or a channel.');
    a.bypassUsers ??= [];
    const add = sub === 'bypass';
    if (ch) a.bypassChannels = add ? [...new Set([...a.bypassChannels, ch.id])] : a.bypassChannels.filter(x => x !== ch.id);
    if (usr) a.bypassUsers = add ? [...new Set([...a.bypassUsers, usr.id])] : a.bypassUsers.filter(x => x !== usr.id);
    if (role) a.bypassRoles = add ? [...new Set([...a.bypassRoles, role.id])] : a.bypassRoles.filter(x => x !== role.id);
  }
  db.save();
  ok(i, '✅ Updated.\n\n' + status());
});

// ---------- One-command setup: creates channels and configures everything ----------
add(new S().setName('setup').setDescription('Create the channels and set everything up automatically')
  .addRoleOption(o => o.setName('staff_role').setDescription('Your staff role (sees the private channels, uses staff commands)'))
  .addUserOption(o => o.setName('whitelist_user').setDescription('Trusted user to whitelist (exempt from anti-nuke/anti-raid/auto-mod)'))
  .addIntegerOption(o => o.setName('min_account_age').setDescription('Remove joiners with accounts younger than this many days (0 = off)').setMinValue(0))
  .addChannelOption(o => o.setName('log_channel').setDescription('Use an existing log channel instead of creating one').addChannelTypes(ChannelType.GuildText))
  .addBooleanOption(o => o.setName('restyle').setDescription('Re-scan this server channel style and rename my existing channels to match')),
'admin', async i => {
  await i.deferReply({ ephemeral: true });
  const guild = i.guild, g = db.guild(i.guildId), me = guild.members.me, made = [], reused = [], warn = [], created = new Set();
  const firstRun = !g.setup.done;
  const restyle = !!i.options.getBoolean('restyle');
  if (restyle) refreshStyle(guild);

  // Staff / whitelist
  const role = i.options.getRole('staff_role'), wl = i.options.getUser('whitelist_user');
  if (role && !g.staff.includes(role.id)) g.staff.push(role.id);
  if (wl && !g.whitelist.includes(wl.id)) g.whitelist.push(wl.id);
  const staffIds = staffRoleIds(guild);

  // Channel helpers
  const botPerm = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageChannels', 'ManageMessages'] };
  const priv = [{ id: guild.id, deny: ['ViewChannel'] }, botPerm, ...staffIds.map(id => ({ id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] }))];
  const ensure = async (key, opts) => {
    const existing = g.setup[key] && guild.channels.cache.get(g.setup[key]);
    if (existing) { if (restyle && opts.name && existing.name !== opts.name) await existing.setName(opts.name, 'Restyle to match the server').catch(() => {}); reused.push(`${existing}`); return existing; }
    try {
      const ch = await guild.channels.create({ reason: 'Bot setup', ...opts });
      g.setup[key] = ch.id; created.add(key); made.push(`${ch}`); return ch;
    } catch (e) { warn.push(`Could not create **${opts.name}**: ${e.message}`); return null; }
  };

  const staffCat = await ensure('staffCat', { name: styled(guild, 'category', 'Staff Tools', '🛡️'), type: ChannelType.GuildCategory, permissionOverwrites: priv });
  let logCh = i.options.getChannel('log_channel');
  if (!logCh) logCh = await ensure('log', { name: styled(guild, 'text', 'security logs', '📜'), type: ChannelType.GuildText, parent: staffCat?.id, permissionOverwrites: priv });
  if (logCh) g.logChannel = logCh.id;
  const appsLog = await ensure('appsLog', { name: styled(guild, 'text', 'application submissions', '📥'), type: ChannelType.GuildText, parent: staffCat?.id, permissionOverwrites: priv });
  if (appsLog) g.apps.logChannel = appsLog.id;
  const appsCat = await ensure('appsCat', { name: styled(guild, 'category', 'Applications', '📋'), type: ChannelType.GuildCategory, permissionOverwrites: priv });
  if (appsCat) g.apps.category = appsCat.id;
  const ticketCat = await ensure('ticketCat', { name: styled(guild, 'category', 'Tickets', '🎫'), type: ChannelType.GuildCategory, permissionOverwrites: priv });
  if (ticketCat) g.tickets.category = ticketCat.id;
  const ticketLog = await ensure('ticketLog', { name: styled(guild, 'text', 'ticket logs', '📁'), type: ChannelType.GuildText, parent: staffCat?.id, permissionOverwrites: priv });
  if (ticketLog) g.tickets.logChannel = ticketLog.id;
  const ticketPanel = await ensure('ticketPanel', { name: styled(guild, 'text', 'create a ticket', '🎫'), type: ChannelType.GuildText, topic: 'Click the button to open a ticket',
    permissionOverwrites: [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, botPerm] });
  if (ticketPanel && created.has('ticketPanel'))
    await ticketPanel.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🎫 Support Tickets').setDescription('Need help or want to report something? Click the button below to open a private ticket with staff.')],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('ticket_open').setLabel('Open a ticket').setEmoji('🎫').setStyle(ButtonStyle.Primary))] }).catch(() => warn.push('Could not post the ticket button.'));
  const bulletin = await ensure('bulletin', { name: styled(guild, 'text', 'bulletin board', '📌'), type: ChannelType.GuildText, topic: 'Official notices from staff',
    permissionOverwrites: [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, botPerm] });
  if (bulletin) g.bulletin.channel = bulletin.id;
  const lockAnn = await ensure('lockdownAnn', { name: styled(guild, 'text', 'lockdown announcements', '🔒'), type: ChannelType.GuildText, topic: 'Lockdown announcements',
    permissionOverwrites: [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, botPerm] });
  if (lockAnn && !g.lockdown.channel) g.lockdown.channel = lockAnn.id;
  const apply = await ensure('apply', { name: styled(guild, 'text', 'apply', '📝'), type: ChannelType.GuildText, topic: 'Click the button to apply',
    permissionOverwrites: [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, botPerm] });

  // Starter auto-replies (embeds that point to the right channel) — add more any time with /autoresponse add
  const seed = (trigger, response, ch, title) => { if (ch && !g.autoresponses.some(r => r.trigger === trigger)) g.autoresponses.push({ trigger, response, exact: false, channelId: ch.id, title, embed: true }); };
  seed('where can i apply|how do i apply|how can i apply|where do i apply|how to apply', 'You can apply for staff here:', apply, '📋 Applications');
  seed('open a ticket|make a ticket|create a ticket|how do i get support|how do i contact staff', 'Need help from staff? Open a ticket here:', ticketPanel, '🎫 Support');
  const sessionsCh = guild.channels.cache.find(c => c.type === ChannelType.GuildText && /session/i.test(c.name));
  seed('when is the next session|when are sessions|when is the session|is there a session|session times|when is the next sesh', 'Session announcements and times are posted here:', sessionsCh, '🚔 Sessions');
  const welc = await i.client.welcome.setup(guild, { restyle });
  made.push(...welc.made); warn.push(...welc.warn);
  if (!g.welcome.joinRoles.length && !g.welcome.verifyRoles.length && !g.welcome.unverifiedRole)
    warn.push('Welcome & verification are ready, but no roles are set yet. Use `/guardian-welcome joinrole`, `/guardian-welcome unverified` and `/guardian-welcome verifyrole`.');
  if (!sessionsCh) warn.push('No sessions channel found, so I skipped the "sessions" auto-reply. Add one with `/guardian-autoresponse add` and pick your sessions channel.');

  // Starter application questions + the Apply button
  if (!g.apps.questions.length) g.apps.questions = ['What is your Discord username?', 'How old are you?', 'Why do you want to join the staff team?',
    'Do you have any previous moderation or staff experience?', 'How many hours a week can you be active?'];
  g.apps.open = true;
  if (apply && created.has('apply'))
    await apply.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('📋 Staff Applications').setDescription(`Click the button below to apply. You'll answer **${g.apps.questions.length}** question(s) in a private channel.`)],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('app_start').setLabel('Apply').setStyle(ButtonStyle.Primary))] }).catch(() => warn.push('Could not post the Apply button in #apply.'));

  // Security
  g.antinuke = { ...g.antinuke, enabled: true, limit: 3, window: 10, punishment: 'ban' };
  g.antiraid = { ...g.antiraid, enabled: true, joins: 5, window: 10, action: 'kick', minAge: i.options.getInteger('min_account_age') ?? g.antiraid.minAge };
  g.globalban = true;
  if (firstRun) {
    g.antiping.enabled = true;
    for (const k of ['invite', 'swear', 'nsfw', 'spam']) g.automod[k].enabled = true;   // links and caps stay OFF
  }
  g.setup.done = true;
  db.save();

  // Health checks
  const need = ['ViewAuditLog', 'BanMembers', 'KickMembers', 'ManageRoles', 'ManageChannels', 'ModerateMembers'];
  const missing = me.permissions.has('Administrator') ? [] : need.filter(p => !me.permissions.has(p));
  if (missing.length) warn.push(`I'm missing permissions: ${missing.join(', ')}`);
  const above = guild.roles.cache.filter(r => !r.managed && r.id !== guild.id && r.position > me.roles.highest.position).size;
  if (above) warn.push(`**${above}** role(s) sit above my role — drag my role to the top of the role list or I can't punish people with them.`);
  if (!staffIds.length) warn.push('No staff role found, so the private channels are admin-only. Run `/guardian-staff add` to let your staff see them.');
  if (!g.whitelist.length && !WHITELIST_ROLES.some(id => guild.roles.cache.has(id))) warn.push('Nobody is whitelisted yet (only the server owner). Add trusted people with `/guardian-whitelist add`.');

  const summary = [
    made.length ? `**Created:** ${made.join(' ')}` : null,
    reused.length ? `**Already existed:** ${reused.join(' ')}` : null,
    '**Anti-nuke** ON (3 actions / 10s → ban) • new bots quarantined until approved',
    `**Anti-raid** ON (5 joins / 10s → kick, min account age ${g.antiraid.minAge}d)`,
    firstRun ? '**Anti-ping** ON • **Auto-mod** ON: invites, swearing, NSFW, spam (links and caps are off)' : 'Anti-ping and auto-mod settings left as you had them',
    '**Global ban sync** ON • **Applications**, **Tickets**, **Bulletin board**, **Welcome/Verify** and auto-replies ready',
  ].filter(Boolean).join('\n');
  logCh?.send({ embeds: [new EmbedBuilder().setColor('Green').setTitle('✅ Setup complete').setDescription(`Run by ${i.user}. Security events and warnings will be logged here.`).setTimestamp()] }).catch(() => {});
  i.editReply({ embeds: [
    new EmbedBuilder().setColor('Green').setTitle('✅ Setup complete').setDescription(summary),
    ...(warn.length ? [new EmbedBuilder().setColor('Orange').setTitle('⚠️ Needs your attention').setDescription(warn.join('\n'))] : []),
  ] });
});

// ---------- Auto-response & AFK ----------
add(new S().setName('autoresponse').setDescription('Automatic replies to common questions')
  .addSubcommand(s => s.setName('add').setDescription('Add an auto-reply (give a channel and/or title to make it an embed)')
    .addStringOption(o => o.setName('trigger').setDescription('What people say. Separate several with | e.g. where can i apply|how do i apply').setRequired(true).setMaxLength(300))
    .addStringOption(o => o.setName('response').setDescription('What the bot says (put {channel} where the channel mention goes)').setRequired(true).setMaxLength(1500))
    .addChannelOption(o => o.setName('channel').setDescription('Channel to point people to'))
    .addStringOption(o => o.setName('title').setDescription('Embed title').setMaxLength(200))
    .addBooleanOption(o => o.setName('exact').setDescription('Must match the whole message')))
  .addSubcommand(s => s.setName('remove').setDescription('Remove an auto-reply').addIntegerOption(o => o.setName('number').setDescription('Number from /autoresponse list').setRequired(true).setMinValue(1)))
  .addSubcommand(s => s.setName('list').setDescription('List the auto-replies')),
'staff', async i => {
  const g = db.guild(i.guildId), sub = i.options.getSubcommand();
  if (sub === 'add') {
    const ch = i.options.getChannel('channel'), title = i.options.getString('title');
    g.autoresponses.push({ trigger: i.options.getString('trigger').toLowerCase(), response: i.options.getString('response'), exact: !!i.options.getBoolean('exact'),
      channelId: ch?.id || null, title: title || null, embed: !!(ch || title) });
  }
  if (sub === 'remove') g.autoresponses.splice(i.options.getInteger('number') - 1, 1);
  db.save();
  ok(i, (sub === 'add' ? '✅ Added.\n\n' : '') + (g.autoresponses.map((r, n) => `${n + 1}. \`${r.trigger.slice(0, 70)}\` → ${r.response.slice(0, 50)}${r.channelId ? ` ➡️ <#${r.channelId}>` : ''}${r.embed ? ' (embed)' : ''}`).join('\n').slice(0, 1800) || 'No auto-replies yet.'));
});

add(new S().setName('afk').setDescription('Set yourself AFK').addStringOption(o => o.setName('reason').setDescription('Reason')), null, i => {
  db.guild(i.guildId).afk[i.user.id] = { reason: i.options.getString('reason') || 'AFK', since: Date.now() }; db.save();
  i.reply(`💤 ${i.user}, you're now AFK.`);
});

// ---------- Applications ----------
add(new S().setName('apps').setDescription('Application system (unlimited questions)')
  .addSubcommand(s => s.setName('setup').setDescription('Configure')
    .addChannelOption(o => o.setName('category').setDescription('Category for application channels').addChannelTypes(ChannelType.GuildCategory).setRequired(true))
    .addChannelOption(o => o.setName('log').setDescription('Channel where submissions are posted').addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addRoleOption(o => o.setName('accept_role').setDescription('Role given on acceptance')))
  .addSubcommand(s => s.setName('addquestion').setDescription('Add a question').addStringOption(o => o.setName('question').setDescription('Question').setRequired(true).setMaxLength(240)))
  .addSubcommand(s => s.setName('removequestion').setDescription('Remove a question').addIntegerOption(o => o.setName('number').setDescription('Question #').setRequired(true).setMinValue(1)))
  .addSubcommand(s => s.setName('questions').setDescription('List questions'))
  .addSubcommand(s => s.setName('clear').setDescription('Remove all questions'))
  .addSubcommand(s => s.setName('toggle').setDescription('Open/close applications').addBooleanOption(o => o.setName('open').setDescription('Open?').setRequired(true)))
  .addSubcommand(s => s.setName('acceptrole').setDescription('Role given automatically when an application is accepted (leave empty to clear)').addRoleOption(o => o.setName('role').setDescription('Role')))
  .addSubcommand(s => s.setName('panel').setDescription('Post the Apply button here')),
'admin', async i => {
  const a = db.guild(i.guildId).apps, sub = i.options.getSubcommand();
  if (sub === 'setup') { a.category = i.options.getChannel('category').id; a.logChannel = i.options.getChannel('log').id; { const r = i.options.getRole('accept_role'); if (r) a.acceptRole = r.id; } db.save(); return ok(i, '✅ Applications configured.'); }
  if (sub === 'addquestion') a.questions.push(i.options.getString('question'));
  if (sub === 'removequestion') a.questions.splice(i.options.getInteger('number') - 1, 1);
  if (sub === 'clear') a.questions = [];
  if (sub === 'toggle') a.open = i.options.getBoolean('open');
  if (sub === 'acceptrole') {
    const r = i.options.getRole('role');
    if (r && (r.managed || r.position >= i.guild.members.me.roles.highest.position)) return ok(i, '⚠️ I can\'t give that role — it\'s above my role (or managed). Move my role above it first.');
    a.acceptRole = r?.id || null; db.save();
    return ok(i, r ? `✅ Accepted applicants will automatically get ${r}.` : '✅ Accept role cleared.');
  }
  if (sub === 'panel') {
    await i.channel.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('📋 Staff Applications').setDescription(`Click below to apply. You'll answer **${a.questions.length}** question(s) in a private channel.`)],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('app_start').setLabel('Apply').setStyle(ButtonStyle.Primary))] });
    return ok(i, '✅ Panel posted.');
  }
  db.save();
  ok(i, `Applications are **${a.open ? 'OPEN' : 'CLOSED'}**. Accept role: ${a.acceptRole ? `<@&${a.acceptRole}>` : 'none'}\n` + (a.questions.map((q, n) => `${n + 1}. ${q}`).join('\n') || 'No questions yet.'));
});

// ---------- Moderation & utility ----------
add(new S().setName('kick').setDescription('Kick a member').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)).addStringOption(o => o.setName('reason').setDescription('Reason')), 'staff', async i => {
  const m = await i.guild.members.fetch(i.options.getUser('user').id).catch(() => null);
  if (!m?.kickable) return ok(i, 'Cannot kick that user.');
  await m.kick(i.options.getString('reason') || `By ${i.user.tag}`); ok(i, `👢 Kicked ${m.user.tag}.`);
});
add(new S().setName('ban').setDescription('Ban a user').addUserOption(o => o.setName('user').setDescription('User').setRequired(true)).addStringOption(o => o.setName('reason').setDescription('Reason')), 'staff', async i => {
  const u = i.options.getUser('user'), m = await i.guild.members.fetch(u.id).catch(() => null);
  if (m && !m.bannable) return ok(i, 'Cannot ban that user.');
  await i.guild.members.ban(u.id, { reason: i.options.getString('reason') || `By ${i.user.tag}` }).catch(e => ok(i, e.message)); ok(i, `🔨 Banned ${u.tag}.`);
});
add(new S().setName('timeout').setDescription('Timeout a member').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)).addIntegerOption(o => o.setName('minutes').setDescription('Minutes (0 removes)').setRequired(true).setMinValue(0).setMaxValue(40320)), 'staff', async i => {
  const m = await i.guild.members.fetch(i.options.getUser('user').id).catch(() => null);
  if (!m?.moderatable) return ok(i, 'Cannot timeout that user.');
  await m.timeout(i.options.getInteger('minutes') * 60000 || null); ok(i, '✅ Done.');
});
add(new S().setName('purge').setDescription('Delete messages').addIntegerOption(o => o.setName('amount').setDescription('1-100').setRequired(true).setMinValue(1).setMaxValue(100)), 'staff', async i => {
  const d = await i.channel.bulkDelete(i.options.getInteger('amount'), true); ok(i, `🧹 Deleted ${d.size} messages.`);
});

add(new S().setName('ping').setDescription('Bot latency'), null, i => i.reply(`🏓 ${i.client.ws.ping}ms`));
add(new S().setName('avatar').setDescription('Show an avatar').addUserOption(o => o.setName('user').setDescription('User')), null, i => {
  const u = i.options.getUser('user') || i.user; i.reply(u.displayAvatarURL({ size: 1024 }));
});
add(new S().setName('serverinfo').setDescription('Server info'), null, i => i.reply({ embeds: [new EmbedBuilder().setTitle(i.guild.name).setThumbnail(i.guild.iconURL())
  .addFields({ name: 'Members', value: `${i.guild.memberCount}`, inline: true }, { name: 'Channels', value: `${i.guild.channels.cache.size}`, inline: true }, { name: 'Roles', value: `${i.guild.roles.cache.size}`, inline: true }, { name: 'Created', value: `<t:${Math.floor(i.guild.createdTimestamp / 1000)}:R>` })] }));
add(new S().setName('userinfo').setDescription('User info').addUserOption(o => o.setName('user').setDescription('User')), null, async i => {
  const u = i.options.getUser('user') || i.user, m = await i.guild.members.fetch(u.id).catch(() => null);
  const e = new EmbedBuilder().setTitle(u.tag).setThumbnail(u.displayAvatarURL())
    .addFields({ name: 'ID', value: u.id }, { name: 'Created', value: `<t:${Math.floor(u.createdTimestamp / 1000)}:R>`, inline: true }, { name: 'Joined', value: m ? `<t:${Math.floor(m.joinedTimestamp / 1000)}:R>` : 'N/A', inline: true });
  if (isStaff(i.member)) {
    const { bans, flags } = db.data.global;
    if (flags[u.id]) e.addFields({ name: '🚩 Flagged', value: flags[u.id].reason });
    if (bans[u.id]) e.addFields({ name: '🌐 Global ban', value: bans[u.id].reason });
  }
  i.reply({ embeds: [e] });
});

// ---------- Tickets ----------
add(new S().setName('ticket').setDescription('Support tickets')
  .addSubcommand(s => s.setName('panel').setDescription('Post the "Open a ticket" button in this channel (admins)'))
  .addSubcommand(s => s.setName('close').setDescription('Close this ticket and save a transcript').addStringOption(o => o.setName('reason').setDescription('Reason')))
  .addSubcommand(s => s.setName('requestclose').setDescription('Ask the member to close this ticket (they get a DM)'))
  .addSubcommand(s => s.setName('add').setDescription('Add someone to this ticket').addUserOption(o => o.setName('user').setDescription('User').setRequired(true)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove someone from this ticket').addUserOption(o => o.setName('user').setDescription('User').setRequired(true))),
null, async i => {
  const t = db.guild(i.guildId).tickets, sub = i.options.getSubcommand();
  if (sub === 'panel') {
    if (!isAdmin(i.member)) return ok(i, '⛔ Admins only.');
    await i.channel.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🎫 Support Tickets').setDescription('Need help or want to report something? Click the button below to open a private ticket with staff.')],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('ticket_open').setLabel('Open a ticket').setEmoji('🎫').setStyle(ButtonStyle.Primary))] });
    return ok(i, '✅ Panel posted.');
  }
  const info = t.open[i.channelId];
  if (!info) return ok(i, 'Run this inside an open ticket.');
  if (sub === 'close') {
    if (!isStaff(i.member) && i.user.id !== info.userId) return ok(i, 'Only staff or the ticket owner can close this.');
    await ok(i, 'Closing…');
    return i.client.closeTicket(i.channel, i.user, i.options.getString('reason'));
  }
  if (!isStaff(i.member)) return ok(i, '⛔ Staff only.');
  if (sub === 'requestclose') { const r = await i.client.requestTicketClose(i.channel, i.user); return ok(i, r?.dm ? '📩 Close request sent — the member was notified by DM.' : '📩 Close request posted, but the member has DMs closed.'); }
  const u = i.options.getUser('user');
  if (sub === 'add') await i.channel.permissionOverwrites.edit(u.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
  else await i.channel.permissionOverwrites.delete(u.id);
  ok(i, `✅ ${sub === 'add' ? 'Added' : 'Removed'} ${u}.`);
});

// ---------- Music ----------
add(new S().setName('play').setDescription('Play a song').addStringOption(o => o.setName('query').setDescription('Song name or URL').setRequired(true)), null, i => music.run('play', i));
add(new S().setName('volume').setDescription('Set volume').addIntegerOption(o => o.setName('level').setDescription('1-100').setRequired(true).setMinValue(1).setMaxValue(100)), null, i => music.run('volume', i));
for (const [n, d] of [['skip', 'Skip the song'], ['pause', 'Pause'], ['resume', 'Resume'], ['stop', 'Stop and leave'], ['queue', 'Show the queue']])
  add(new S().setName(n).setDescription(d), null, i => music.run(n, i));

add(new S().setName('help').setDescription('Show all features'), null, i => i.reply({ ephemeral: true, embeds: [new EmbedBuilder().setColor('Blue').setTitle('Guardian — Help').addFields(
  { name: '🛡️ Alliance security', value: 'Use the alliance commands `/security`, `/antinuke`, `/antiraid`, `/antipermission` and `/antiphishing`.' },
  { name: '👥 Staff', value: '`/guardian-staff` `/guardian-whitelist` `/guardian-kick` `/guardian-ban` `/guardian-timeout` `/guardian-purge`' },
  { name: '🗂️ Staff management', value: '`/guardian-hr` `/guardian-infract` `/guardian-infractions` `/guardian-promote` `/guardian-suspend` `/guardian-unsuspend` `/guardian-investigation` `/guardian-staffprofile`' },
  { name: '📩 Ban lookup', value: 'Staff can DM the bot `view user <ID, @mention or name>` to review bans and take an explicit moderation action.' },
  { name: '📋 Community systems', value: '`/guardian-apps` `/guardian-trainee` `/guardian-ticket` `/guardian-bulletin` `/guardian-welcome` `/guardian-partnership` `/guardian-appeals` `/guardian-autoresponse` `/guardian-afk`' },
  { name: '📢 Announcements', value: '`/guardian-startup` `/guardian-shutdown`' },
  { name: '🎵 Music', value: '`/guardian-play` `/guardian-skip` `/guardian-pause` `/guardian-resume` `/guardian-stop` `/guardian-queue` `/guardian-volume` (optional; may be disabled on this host)' },
  { name: '🔧 Utility', value: '`/guardian-ping` `/guardian-userinfo` `/guardian-serverinfo` `/guardian-avatar`' })] }));

module.exports = cmds;