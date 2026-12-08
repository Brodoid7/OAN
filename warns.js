// The warning ladder, shared by /warn and auto-mod: 3 warnings -> 3 timeouts -> 3 kicks -> ban
const { EmbedBuilder } = require('discord.js');
const db = require('./db');
const { log } = require('./util');

// Edit this list to change the ladder. Timeout lengths are in minutes.
const WARN_STEPS = [
  { name: 'Warning 1', next: 'a second warning' },
  { name: 'Warning 2', next: 'a third warning' },
  { name: 'Warning 3', next: 'a 5 minute timeout' },
  { name: '5 minute timeout', timeout: 5, next: 'a 30 minute timeout' },
  { name: '30 minute timeout', timeout: 30, next: 'a 2 hour timeout' },
  { name: '2 hour timeout', timeout: 120, next: 'being kicked' },
  { name: 'Kick 1', kick: true, next: 'a second kick' },
  { name: 'Kick 2', kick: true, next: 'a third kick' },
  { name: 'Kick 3', kick: true, next: 'a permanent ban' },
  { name: 'Ban', ban: true },
];

async function applyWarning(guild, user, { reason, by, byLabel, member, source = 'staff' }) {
  const g = db.guild(guild.id), list = (g.warnings[user.id] ??= []);
  list.push({ reason, by, at: Date.now(), source });
  const n = list.length, step = WARN_STEPS[Math.min(n, WARN_STEPS.length) - 1];
  member ??= await guild.members.fetch(user.id).catch(() => null);
  let note = '';
  await user.send(step.ban
    ? `🔨 You were banned from **${guild.name}** after ${n} warnings. Latest reason: ${reason}`
    : step.kick
    ? `🚪 You were kicked from **${guild.name}** (${step.name}, ${n}/${WARN_STEPS.length} warnings). Latest reason: ${reason}\nIf you rejoin and break the rules again, the next step is ${step.next}.`
    : `⚠️ **${guild.name}** — ${step.name} (${n}/${WARN_STEPS.length}): ${reason}\nIf this continues, the next step is ${step.next}.`).catch(() => {});
  try {
    if (step.timeout) { if (member?.moderatable) await member.timeout(step.timeout * 60000, `Warning ${n}: ${reason}`); else note = "\n⚠️ I couldn't apply the timeout (their role is above mine)."; }
    if (step.kick) { if (member?.kickable) await member.kick(`Warning ${n}: ${reason}`); else note = "\n⚠️ I couldn't kick them (their role is above mine)."; }
    if (step.ban) { if (member?.bannable) await member.ban({ reason: `Warning ${n}: ${reason}` }); else note = "\n⚠️ I couldn't ban them (their role is above mine)."; }
  } catch (e) { note = `\n⚠️ Action failed: ${e.message}`; }
  db.save();
  const embed = new EmbedBuilder().setColor(step.kick || step.ban ? 'Red' : step.timeout ? 'Orange' : 'Yellow').setTitle(`⚠️ ${step.name} — ${n}/${WARN_STEPS.length}`)
    .setDescription(`${user} — ${reason}${step.next ? `\nNext step: ${step.next}.` : ''}${note}`).setFooter({ text: `By ${byLabel || by}` }).setTimestamp();
  log(guild, embed);
  return { n, step, note, embed, total: WARN_STEPS.length };
}

module.exports = { WARN_STEPS, applyWarning };
