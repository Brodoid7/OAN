// Partnerships: the member asks for a partnership, the bot DMs the requirements, collects the invite + advert,
// posts a form for staff, and on Accept DMs the partner and posts their advert in the partnership channel.
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType, Events } = require('discord.js');
const { styled } = require('./style');
const db = require('./db');
const { isStaff, staffRoleIds, log } = require('./util');

const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/([A-Za-z0-9-]{2,32})/i;
const MAX_AD = 1500;
const defaultReqs = min => [`Your server has at least **${min}** members`, 'You use a **permanent** invite link (one that never expires)',
  "No NSFW, hate, harassment or illegal content — you follow Discord's Terms of Service", 'Your advertisement includes your server invite link',
  'You post **our** advertisement in your own partnership channel', 'Your server stays active and keeps to these rules while we are partnered'];
const requirementsOf = p => p.requirementsText || defaultReqs(p.minMembers).map(r => `• ${r}`).join('\n');
const clean = t => String(t).replace(/@(everyone|here)/gi, '@\u200b$1');
const pad = n => String(n).padStart(4, '0');

module.exports = client => {
  const sessions = new Set();
  const ask = async (dm, user, payload, time = 600000) => {
    await dm.send(payload);
    const col = await dm.awaitMessages({ filter: m => m.author.id === user.id, max: 1, time }).catch(() => null);
    return col?.first() ?? null;
  };
  const adEmbed = (r, icon) => new EmbedBuilder().setColor('Blue').setTitle(`🤝 ${r.name}`).setDescription(clean(r.ad))
    .addFields({ name: 'Members', value: String(r.members), inline: true }, { name: 'Join', value: `[Click to join](${r.link})`, inline: true })
    .setThumbnail(icon || r.icon || null).setTimestamp();

  // ---------- the DM conversation ----------
  async function conversation(guild, user, dm) {
    const p = db.guild(guild.id).partnership;
    let inv = null;
    for (let tries = 0; tries < 3 && !inv; tries++) {
      const m = await ask(dm, user, tries ? 'Send another invite link (or type `cancel`).' : "**Step 1 of 2** — please send your server's **permanent invite link**. (Type `cancel` to stop.)");
      if (!m) return dm.send('⌛ Timed out — press the button again whenever you are ready.');
      if (/^cancel$/i.test(m.content.trim())) return dm.send('❌ Cancelled.');
      const code = m.content.match(INVITE_RE)?.[1];
      if (!code) { await dm.send('That does not look like a Discord invite (for example `https://discord.gg/abc123`).'); continue; }
      const found = await client.fetchInvite(code, { withCounts: true, withExpiration: true }).catch(() => null);
      if (!found?.guild) { await dm.send('That invite is invalid or has expired.'); continue; }
      inv = found;
    }
    if (!inv) return dm.send('❌ Too many invalid links — press the button to start again.');

    const members = inv.memberCount ?? inv.approximateMemberCount ?? 0, permanent = inv.expiresTimestamp == null;
    if (inv.guild.id === guild.id) return dm.send('❌ That is **our** server — please send the invite for *your* server.');
    if (Object.values(p.partners).some(x => x.guildId === inv.guild.id)) return dm.send('✅ Your server is already one of our partners!');
    if (Object.values(p.requests).some(r => r.status === 'pending' && r.guildId === inv.guild.id)) return dm.send('⏳ A request for that server is already waiting for review.');
    if (members < p.minMembers) return dm.send(`Sorry — **${inv.guild.name}** has **${members}** members and we need at least **${p.minMembers}**. You are very welcome to apply again once you have grown!`);
    if (!permanent && p.requirePermanent) return dm.send('Your invite **expires**. Please create a **permanent** invite (set "Expire after" to Never), then start again.');

    const adMsg = await ask(dm, user, { embeds: [new EmbedBuilder().setColor('Blue').setTitle('📣 Step 2 of 2 — your advertisement')
      .setDescription(`Send the advertisement you would like us to post (up to ${MAX_AD} characters). Describe your server and **include your invite link**.\nType \`cancel\` to stop.`)] });
    if (!adMsg) return dm.send('⌛ Timed out — press the button again whenever you are ready.');
    if (/^cancel$/i.test(adMsg.content.trim())) return dm.send('❌ Cancelled.');
    let ad = clean(adMsg.content.trim());
    if (ad.length < 20) return dm.send('❌ That advertisement is too short — please start again with a proper description.');
    if (ad.length > MAX_AD) ad = ad.slice(0, MAX_AD);
    const link = `https://discord.gg/${inv.code}`;
    if (!ad.includes(inv.code)) ad += `\n\n${link}`;

    const r = { userId: user.id, userTag: user.tag, guildId: inv.guild.id, name: inv.guild.name, members, code: inv.code, link, ad, permanent, icon: inv.guild.iconURL?.() || null };
    const ok = await ask(dm, user, { content: 'Here is how your advert will look. Type **confirm** to submit it for review, or **cancel**.', embeds: [adEmbed(r)] });
    if (!ok || !/^confirm/i.test(ok.content.trim())) return dm.send(ok ? '❌ Cancelled — nothing was sent.' : '⌛ Timed out — nothing was sent.');

    const id = ++p.counter; Object.assign(r, { id, status: 'pending', at: Date.now() }); p.requests[id] = r;
    const ch = guild.channels.cache.get(p.requestChannel);
    const msg = await ch?.send({ embeds: [formEmbed(r, p)], components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pship_accept:${id}`).setLabel('Accept').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pship_deny:${id}`).setLabel('Deny').setStyle(ButtonStyle.Danger))] }).catch(() => null);
    if (!msg) { delete p.requests[id]; p.counter--; return dm.send('⚠️ I could not send your request to staff. Please contact them directly.'); }
    r.messageId = msg.id; db.save();
    return dm.send(`✅ **Submitted!** Your request (#${id}) is with our staff. I will DM you as soon as there is a decision.`);
  }

  const formEmbed = (r, p, state) => new EmbedBuilder().setColor(state === 'accepted' ? 'Green' : state === 'denied' ? 'Red' : 'Orange')
    .setTitle(`🤝 Partnership request #${r.id}${state ? ` — ${state.toUpperCase()}` : ''}`)
    .addFields({ name: 'Applicant', value: `<@${r.userId}> (${r.userTag})`, inline: true }, { name: 'Server', value: `${r.name}`, inline: true },
      { name: 'Members', value: `${r.members} ${r.members >= p.minMembers ? '✅' : '⚠️'} (min ${p.minMembers})`, inline: true },
      { name: 'Invite', value: `${r.link} ${r.permanent ? '✅ permanent' : '⚠️ expires'}` },
      { name: 'Advertisement', value: r.ad.slice(0, 1000) || '—' },
      ...(r.reason ? [{ name: 'Reason', value: r.reason }] : []), ...(r.by ? [{ name: 'Decided by', value: `<@${r.by}>` }] : [])).setTimestamp();

  // ---------- begin (button or /partnership request) ----------
  async function begin(i) {
    const p = db.guild(i.guildId).partnership, key = `${i.guildId}:${i.user.id}`;
    if (!p.requestChannel || !p.adChannel) return i.reply({ content: 'Partnerships are not set up yet — an admin needs to run `/partnership setup`.', ephemeral: true });
    if (Object.values(p.requests).some(r => r.status === 'pending' && r.userId === i.user.id)) return i.reply({ content: '⏳ You already have a request waiting for review.', ephemeral: true });
    if (sessions.has(key)) return i.reply({ content: 'A request is already in progress — check your DMs.', ephemeral: true });
    let dm;
    try { dm = await i.user.createDM(); await dm.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle(`🤝 Partnership requirements — ${i.guild.name}`)
      .setDescription(`To partner with us, you need to meet these requirements:\n\n${requirementsOf(p)}\n\nI will guide you through it here. Type \`cancel\` at any point to stop.`)] }); }
    catch { return i.reply({ content: "❌ I couldn't DM you — turn on DMs from server members, then try again.", ephemeral: true }); }
    await i.reply({ content: '📬 Check your DMs!', ephemeral: true });
    sessions.add(key);
    try { await conversation(i.guild, i.user, dm); } catch (e) { console.error('Partnership flow error:', e); dm.send('⚠️ Something went wrong — please try again later.').catch(() => {}); }
    finally { sessions.delete(key); }
  }

  // ---------- staff decisions ----------
  async function editForm(guild, r, state) {
    const p = db.guild(guild.id).partnership;
    const msg = await guild.channels.cache.get(p.requestChannel)?.messages.fetch(r.messageId).catch(() => null);
    await msg?.edit({ embeds: [formEmbed(r, p, state)], components: [] }).catch(() => {});
  }
  async function accept(guild, r, staff) {
    const p = db.guild(guild.id).partnership;
    Object.assign(r, { status: 'accepted', by: staff.id, decidedAt: Date.now() });
    const adCh = guild.channels.cache.get(p.adChannel);
    const sent = await adCh?.send({ content: p.pingRole ? `<@&${p.pingRole}>` : undefined, allowedMentions: { roles: p.pingRole ? [p.pingRole] : [] }, embeds: [adEmbed(r)] }).catch(() => null);
    p.partners[r.guildId] = { guildId: r.guildId, name: r.name, link: r.link, userId: r.userId, at: Date.now(), adMessageId: sent?.id || null, requestId: r.id };
    if (p.partnerRole) (await guild.members.fetch(r.userId).catch(() => null))?.roles.add(p.partnerRole, 'Partnership accepted').catch(() => {});
    db.save();
    const user = await client.users.fetch(r.userId).catch(() => null);
    const dm = await user?.send({ embeds: [new EmbedBuilder().setColor('Green').setTitle(`🎉 Partnership accepted — ${guild.name}`)
      .setDescription(`Great news — your partnership request for **${r.name}** was **accepted**! Your advertisement has been posted in our partnership channel.\n\n**Next step:** please post **our** advertisement in your own partnership channel:`)
      .addFields({ name: 'Our advertisement', value: (p.ourAd || 'Our staff will send you our advert shortly.').slice(0, 1000) })] }).then(() => true).catch(() => false);
    await editForm(guild, r, 'accepted');
    log(guild, new EmbedBuilder().setColor('Green').setTitle('🤝 Partnership accepted').setDescription(`${r.name} (request #${r.id}) accepted by <@${staff.id}>. DM ${dm ? 'delivered' : 'failed'}.`).setTimestamp());
    return { dm, posted: !!sent };
  }
  async function deny(guild, r, staff, reason) {
    Object.assign(r, { status: 'denied', by: staff.id, reason, decidedAt: Date.now() }); db.save();
    const user = await client.users.fetch(r.userId).catch(() => null);
    const dm = await user?.send({ embeds: [new EmbedBuilder().setColor('Red').setTitle(`Partnership request — ${guild.name}`)
      .setDescription(`Thank you for your interest. Unfortunately your partnership request for **${r.name}** was **not accepted** this time.`).addFields({ name: 'Reason', value: reason || 'No reason given' })
      .setFooter({ text: 'You are welcome to apply again in the future.' })] }).then(() => true).catch(() => false);
    await editForm(guild, r, 'denied');
    log(guild, new EmbedBuilder().setColor('Red').setTitle('🤝 Partnership denied').setDescription(`${r.name} (request #${r.id}) denied by <@${staff.id}>. DM ${dm ? 'delivered' : 'failed'}.`).setTimestamp());
    return { dm };
  }

  client.on(Events.InteractionCreate, async i => {
    if (!i.guild) return;
    if (i.isButton() && i.customId === 'pship_request') return begin(i);
    if (i.isButton() && /^pship_(accept|deny):/.test(i.customId)) {
      const [act, id] = i.customId.replace('pship_', '').split(':'), p = db.guild(i.guildId).partnership, r = p.requests[id];
      if (!isStaff(i.member)) return i.reply({ content: 'Staff only.', ephemeral: true });
      if (!r || r.status !== 'pending') return i.reply({ content: 'That request has already been handled.', ephemeral: true });
      if (act === 'deny') {
        return i.showModal(new ModalBuilder().setCustomId(`pship_denyreason:${id}`).setTitle('Deny partnership').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Reason (sent to the applicant)').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500))));
      }
      await i.deferReply({ ephemeral: true });
      const res = await accept(i.guild, r, i.user);
      return i.editReply(`✅ Accepted. Advert ${res.posted ? 'posted' : '**not** posted (check the partnership channel)'} • DM ${res.dm ? 'delivered' : 'failed (their DMs are closed)'}.`);
    }
    if (i.isModalSubmit() && i.customId.startsWith('pship_denyreason:')) {
      const id = i.customId.split(':')[1], r = db.guild(i.guildId).partnership.requests[id];
      if (!isStaff(i.member)) return i.reply({ content: 'Staff only.', ephemeral: true });
      if (!r || r.status !== 'pending') return i.reply({ content: 'That request has already been handled.', ephemeral: true });
      await i.deferReply({ ephemeral: true });
      const res = await deny(i.guild, r, i.user, i.fields.getTextInputValue('reason'));
      return i.editReply(`❌ Denied. DM ${res.dm ? 'delivered' : 'failed (their DMs are closed)'}.`);
    }
  });

  // ---------- setup ----------
  async function setup(guild) {
    const g = db.guild(guild.id), p = g.partnership, me = guild.members.me, made = [], warn = [];
    const bot = { id: me.id, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages'] };
    const staff = staffRoleIds(guild).map(id => ({ id, allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'] }));
    const readOnly = [{ id: guild.id, allow: ['ViewChannel', 'ReadMessageHistory'], deny: ['SendMessages'] }, bot];
    const ensure = async (key, name, perms, topic) => {
      const have = p[key] && guild.channels.cache.get(p[key]);
      if (have) return [have, false];
      try { const c = await guild.channels.create({ name, type: ChannelType.GuildText, topic, permissionOverwrites: perms, reason: 'Partnership setup' }); p[key] = c.id; made.push(`${c}`); return [c, true]; }
      catch (e) { warn.push(`Could not create **${name}**: ${e.message}`); return [null, false]; }
    };
    await ensure('requestChannel', styled(guild, 'text', 'partnership requests', '📥'), [{ id: guild.id, deny: ['ViewChannel'] }, bot, ...staff], 'Partnership requests waiting for review');
    await ensure('adChannel', styled(guild, 'text', 'partnerships', '🤝'), readOnly, 'Our partners');
    const [info, fresh] = await ensure('infoChannel', styled(guild, 'text', 'partnership info', 'ℹ️'), readOnly, 'How to partner with us');
    if (info && fresh) await info.send({ embeds: [new EmbedBuilder().setColor('Blue').setTitle('🤝 Partner with us').setDescription(`Want to partner with us? Press the button and I will DM you the requirements.\n\n${requirementsOf(p)}`)],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('pship_request').setLabel('Request a partnership').setEmoji('🤝').setStyle(ButtonStyle.Primary))] }).catch(() => warn.push('Could not post the request button.'));
    db.save();
    return { made, warn };
  }

  async function removePartner(guild, partner) {
    const p = db.guild(guild.id).partnership, x = p.partners[partner.guildId];
    if (!x) return false;
    if (x.adMessageId) { const m = await guild.channels.cache.get(p.adChannel)?.messages.fetch(x.adMessageId).catch(() => null); await m?.delete().catch(() => {}); }
    delete p.partners[partner.guildId]; db.save(); return true;
  }

  client.partnership = { begin, setup, accept, deny, removePartner, requirementsOf };
};
