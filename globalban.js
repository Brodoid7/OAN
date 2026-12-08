const { EmbedBuilder, Events } = require('discord.js');
const db = require('./db');
const { log } = require('./util');

module.exports = client => {
  client.on(Events.GuildMemberAdd, async m => {
    const { bans, flags } = db.data.global;
    if (bans[m.id] && db.guild(m.guild.id).globalban) {
      const banned = await m.ban({ reason: `Global ban: ${bans[m.id].reason}` }).then(() => true).catch(error => {
        console.error(`Could not apply global ban to ${m.id} in ${m.guild.id}:`, error.message);
        return false;
      });
      if (banned) client.security?.track(m.guild, 'globalban_block');
      return log(m.guild, new EmbedBuilder().setColor('DarkRed').setTitle('🌐 Globally banned user blocked')
        .setDescription(`${m.user.tag} (${m.id})\n**Reason:** ${bans[m.id].reason}${banned ? '' : '\n⚠️ I could not ban this member; check my permissions and role position.'}`));
    }
    if (flags[m.id]) {
      client.security?.track(m.guild, 'flagged_join');
      log(m.guild, new EmbedBuilder().setColor('Orange').setTitle('🚩 Flagged user joined')
        .setDescription(`${m.user} (${m.id})\n**Reason:** ${flags[m.id].reason}`).setTimestamp());
    }
  });
};
