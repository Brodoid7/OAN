const { EmbedBuilder, Events } = require('discord.js');
const db = require('./db');
const { isWhitelisted, log } = require('./util');

module.exports = client => {
  const joins = new Map(), locks = new Map();
  client.antiraid = {
    setLock: (gid, min) => min > 0 ? locks.set(gid, Date.now() + min * 60000) : locks.delete(gid),
    locked: gid => (locks.get(gid) || 0) > Date.now(),
  };

  client.on(Events.GuildMemberAdd, async m => {
    const cfg = db.guild(m.guild.id).antiraid;
    if (!cfg.enabled || m.user.bot || isWhitelisted(m.guild, m.id)) return;
    const now = Date.now();
    const arr = (joins.get(m.guild.id) || []).filter(t => now - t < cfg.window * 1000);
    arr.push(now); joins.set(m.guild.id, arr);

    if (arr.length >= cfg.joins && !client.antiraid.locked(m.guild.id)) {
      client.antiraid.setLock(m.guild.id, 10);
      const ld = db.guild(m.guild.id).lockdown;
      if (ld.auto !== false && !ld.active)
        client.lockdown?.start(m.guild, { auto: true, reason: `${arr.length} accounts joined within ${cfg.window} seconds`, minutes: ld.autoMinutes || 15 }).catch(e => console.error('Auto-lockdown failed:', e.message));
      log(m.guild, new EmbedBuilder().setColor('Red').setTitle('🚨 Raid detected')
        .setDescription(`${arr.length} joins in ${cfg.window}s. Lockdown active for 10 minutes. Use \`/antiraid lockdown minutes:0\` to end it.`).setTimestamp());
    }
    let reason = null;
    if (client.antiraid.locked(m.guild.id)) reason = 'Server in raid lockdown';
    else if (cfg.minAge && now - m.user.createdTimestamp < cfg.minAge * 86400000) reason = `Account younger than ${cfg.minAge} day(s)`;
    if (!reason) return;
    await m.send(`You were removed from **${m.guild.name}**: ${reason}.`).catch(() => {});
    await (cfg.action === 'ban' ? m.ban({ reason }) : m.kick(reason)).catch(() => {});
    client.security?.track(m.guild, 'raid_action');
    log(m.guild, new EmbedBuilder().setColor('Orange').setTitle('🛡️ Anti-raid action')
      .setDescription(`${m.user.tag} (${m.id}) — **${cfg.action}** — ${reason}`));
  });
};

