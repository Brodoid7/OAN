// Welcome message, join roles and button verification
const { ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { log } = require('./util');

const fill = (tpl, m, w) => tpl
  .replace(/\{user\}/g, `${m}`).replace(/\{name\}/g, m.user.username).replace(/\{server\}/g, m.guild.name)
  .replace(/\{count\}/g, String(m.guild.memberCount)).replace(/\{verify\}/g, w.verifyChannel ? `<#${w.verifyChannel}>` : '#verify');

module.exports = client => {
  // Roles the bot is actually allowed to hand out (below its own highest role, not a bot/managed role)
  const giveable = (guild, ids) => ids.filter(id => { const r = guild.roles.cache.get(id); return r && !r.managed && r.position < guild.members.me.roles.highest.position; });

  client.on(Events.GuildMemberAdd, async m => {
    if (m.user.bot) return;
    const w = db.guild(m.guild.id).welcome;
    if (!w.enabled) return;
    const wanted = [...new Set([...w.joinRoles, w.unverifiedRole].filter(Boolean))], ok = giveable(m.guild, wanted);
    if (ok.length) await m.roles.add(ok, 'Welcome: join roles').catch(() => {});
    if (ok.length < wanted.length)
      log(m.guild, new EmbedBuilder().setColor('Orange').setTitle('⚠️ Join roles not given').setDescription(`I couldn't give some join roles to ${m}. Move my role above them (or check they still exist).`));
    const ch = w.channel && m.guild.channels.cache.get(w.channel);
    ch?.send({ content: `${m}`, allowedMentions: { users: [m.id] },
      embeds: [new EmbedBuilder().setColor('Green').setTitle(`👋 Welcome to ${m.guild.name}!`).setDescription(fill(w.message, m, w))
        .setThumbnail(m.user.displayAvatarURL()).setFooter({ text: `Member #${m.guild.memberCount}` }).setTimestamp()] }).catch(() => {});
  });

  client.on(Events.InteractionCreate, async i => {
    if (!i.isButton() || i.customId !== 'verify_button' || !i.guild) return;
    const w = db.guild(i.guildId).welcome, m = i.member;
    const hadUnverified = w.unverifiedRole && m.roles.cache.has(w.unverifiedRole);
    const toAdd = giveable(i.guild, w.verifyRoles).filter(id => !m.roles.cache.has(id));
    if (!hadUnverified && !toAdd.length)
      return i.reply({ content: 'You are already verified.', ephemeral: true });
    try {
      if (toAdd.length) await m.roles.add(toAdd, 'Verified');
      if (hadUnverified) await m.roles.remove(w.unverifiedRole, 'Verified');
    } catch (e) {
      log(i.guild, new EmbedBuilder().setColor('Orange').setTitle('⚠️ Verification failed').setDescription(`${m}: ${e.message}. Move my role above the verification roles.`));
      return i.reply({ content: '❌ I couldn\'t give you your roles — please tell a staff member.', ephemeral: true });
    }
    i.reply({ content: '✅ You\'re verified — welcome!', ephemeral: true });
  });

  // Creates #welcome and #verify (once) and posts the Verify button
  async function setup(guild, { restyle } = {}) {
    const g = db.guild(guild.id), w = g.welcome, me = guild.members.me, made = [], warn = [];
    const bot = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages'] };
    const readOnly = [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, bot];
    const ensure = async (key, name, topic) => {
      const have = w[key] && guild.channels.cache.get(w[key]);
      if (have) { if (restyle && have.name !== name) await have.setName(name, 'Restyle to match the server').catch(() => {}); return [have, false]; }
      try { const c = await guild.channels.create({ name, type: ChannelType.GuildText, topic, permissionOverwrites: readOnly, reason: 'Welcome setup' }); w[key] = c.id; made.push(`${c}`); return [c, true]; }
      catch (e) { warn.push(`Could not create **${name}**: ${e.message}`); return [null, false]; }
    };
    await ensure('channel', styled(guild, 'text', 'welcome', '👋'), 'Say hello to our newest members');
    const [verify, fresh] = await ensure('verifyChannel', styled(guild, 'text', 'verify', '✅'), 'Click the button to verify');
    if (verify && fresh)
      await verify.send({ embeds: [new EmbedBuilder().setColor('Green').setTitle('✅ Verification').setDescription('Click the button below to verify and gain access to the rest of the server.')],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('verify_button').setLabel('Verify').setEmoji('✅').setStyle(ButtonStyle.Success))] })
        .catch(() => warn.push('Could not post the Verify button.'));
    db.save();
    return { made, warn };
  }
  client.welcome = { setup };
};
