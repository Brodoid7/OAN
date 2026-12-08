const db = require('./db');
const envIds = name => (process.env[name] || '').split(',').map(s => s.trim()).filter(Boolean);
const OWNERS = envIds('GUARDIAN_OWNER_IDS');
const BOT_STAFF_IDS = envIds('GUARDIAN_STAFF_IDS');
const GLOBAL_MOD_ROLE_IDS = envIds('GUARDIAN_GLOBAL_MOD_ROLE_IDS');
const WHITELIST_ROLES = envIds('GUARDIAN_WHITELIST_ROLE_IDS');
const isOwner = id => OWNERS.includes(id);
const isGlobalMod = m => {
  if (!m) return false;
  if (isOwner(m.id)) return true;
  return Array.isArray(m.roles)
    ? GLOBAL_MOD_ROLE_IDS.some(id => m.roles.includes(id))
    : GLOBAL_MOD_ROLE_IDS.some(id => m.roles?.cache?.has(id));
};
const isAdmin = m => isOwner(m.id) || m.id === m.guild.ownerId || m.permissions.has('Administrator');
const isStaff = m => {
  const s = db.guild(m.guild.id).staff;
  return isAdmin(m) || BOT_STAFF_IDS.includes(m.id) || s.includes(m.id) || m.roles.cache.some(r => s.includes(r.id));
};
const isWhitelisted = (guild, id) => {
  if (isOwner(id) || id === guild.ownerId) return true;
  const list = db.guild(guild.id).whitelist;            // may hold user IDs and role IDs (/whitelist add)
  if (list.includes(id)) return true;
  const m = guild.members.cache.get(id);
  return !!m && m.roles.cache.some(r => list.includes(r.id) || WHITELIST_ROLES.includes(r.id));
};
// Roles that should see private staff channels (staff list roles + whitelist roles) that exist in this server
const staffRoleIds = guild => {
  const g = db.guild(guild.id);
  return [...new Set([...g.staff, ...WHITELIST_ROLES].filter(Boolean))].filter(id => guild.roles.cache.has(id));
};


// ---------- Recent activity feed (small in-memory history of security events) ----------
const { EventEmitter } = require('events');
const bus = new EventEmitter(); bus.setMaxListeners(100);
const feeds = new Map();
const clean = s => String(s ?? '').replace(/[`*_>|~]/g, '').replace(/<t:\d+(?::[a-zA-Z])?>/g, '').replace(/<[@#&!]+(\d+)>/g, '$1').replace(/\s+/g, ' ').trim();
const classify = t => /Anti-Nuke/i.test(t) ? 'nuke' : /Raid|Anti-raid/i.test(t) ? 'raid' : /Honeypot/i.test(t) ? 'honeypot' : /Auto-mod/i.test(t) ? 'automod'
  : /Lockdown/i.test(t) ? 'lockdown' : /quarantin/i.test(t) ? 'quarantine' : /Warning|Warn/i.test(t) ? 'warn' : /Ticket/i.test(t) ? 'ticket' : 'info';
const severityOf = (t, type) => (type === 'nuke' || /🚨/.test(t)) ? 'critical' : /🧪|🔓/.test(t) ? 'low' : /🪤|🔒|🔨|Raid|quarantin/i.test(t) ? 'high' : /⚠️|🤖|Auto-mod|🛡️|🚪/.test(t) ? 'medium' : 'low';
function record(guildId, ev) {
  let e;
  if (ev && ev.data) { const d = ev.data, fields = (d.fields || []).map(f => `${f.name}: ${f.value}`).join(' • '); e = { title: d.title || 'Event', text: clean(d.description || fields).slice(0, 260) }; }
  else e = { ...ev };
  e.title = clean(e.title); e.type ??= classify(e.title); e.severity ??= severityOf(e.title, e.type); e.text ??= ''; e.t = Date.now();
  const arr = feeds.get(guildId) || []; arr.push(e); if (arr.length > 400) arr.shift(); feeds.set(guildId, arr);
  bus.emit('feed', guildId, e);
}
const getFeed = guildId => feeds.get(guildId) || [];

const log = (guild, embed) => {
  record(guild.id, embed);
  const id = db.guild(guild.id).logChannel;
  guild.channels.cache.get(id)?.send({ embeds: [embed] }).catch(() => {});
};
module.exports = { isOwner, isGlobalMod, isAdmin, isStaff, isWhitelisted, staffRoleIds, WHITELIST_ROLES, log, record, getFeed, bus };
