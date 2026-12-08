const fs = require('fs'), path = require('path');
const FILE = process.env.GUARDIAN_DATA_PATH || path.join(process.cwd(), 'data', 'guardian.json');
fs.mkdirSync(path.dirname(FILE), { recursive: true });
let data = { guilds: {}, global: {} };
if (fs.existsSync(FILE)) {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
}
data.guilds ??= {}; data.global ??= {};
for (const k of ['bans', 'flags', 'blacklist']) data.global[k] ??= {};

let t;
const save = () => {
  clearTimeout(t);
  t = setTimeout(() => {
    try {
      fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      console.error(`Guardian state could not be saved to ${FILE}:`, error);
      throw error;
    }
  }, 500);
};

const automodDefaults = () => ({
  timeoutMin: 5, swearDisconnect: false, bypassChannels: [], bypassRoles: [], bypassUsers: [],
  link: { enabled: false, allow: ['tenor.com', 'giphy.com', 'discord.com', 'discordapp.com', 'discordapp.net'] },
  invite: { enabled: false },
  swear: { enabled: false, words: ['fuck', 'shit', 'bitch', 'cunt', 'asshole', 'dick', 'bastard', 'piss', 'wanker', 'twat', 'prick', 'bollocks'] },
  nsfw: { enabled: false, words: ['porn', 'hentai', 'nudes', 'onlyfans'] },
  spam: { enabled: false, messages: 5, seconds: 5 },
  caps: { enabled: false, percent: 70, minLength: 10 },
});

const welcomeDefaults = () => ({ enabled: true, channel: null, verifyChannel: null, joinRoles: [], unverifiedRole: null, verifyRoles: [],
  message: 'Welcome to **{server}**, {user}! You are member #{count}. Head to {verify} to verify and gain access.' });

const defaults = () => ({
  logChannel: null, staff: [], whitelist: [], globalban: true,
  antinuke: { enabled: true, limit: 3, window: 10, punishment: 'ban', botQuarantine: true, pending: {} },
  warnings: {}, setup: {},
  tickets: { category: null, logChannel: null, counter: 0, open: {} },
  bulletin: { channel: null, counter: 0, posts: {} },
  welcome: welcomeDefaults(),
  banNotes: {},
  appeals: { channel: null, open: true, cooldownDays: 7, invite: null, counter: 0, items: {}, cooldowns: {} },
  scam: { enabled: true, action: 'timeout', timeoutDays: 28, allowDomains: [], caught: 0 },
  permguard: { enabled: true, punish: true, allowRoles: [] },
  partnership: { requestChannel: null, adChannel: null, infoChannel: null, minMembers: 100, requirePermanent: true, pingRole: null, partnerRole: null, requirementsText: null, ourAd: null, counter: 0, requests: {}, partners: {} },
  hr: { channels: {}, investCategory: null, managerRoles: [], ladder: [], suspendedRole: null, counter: 0, records: [], suspensions: {}, invCounter: 0, investigations: {} },
  lockdown: { channel: null, pingRole: null, exempt: [], auto: true, autoMinutes: 15, active: false, reason: null, startedBy: null, startedAt: null, endsAt: null, saved: {}, invitesPaused: false, isAuto: false },
  honeypot: { enabled: true, channels: [], logChannel: null, pingRole: null, name: null, exemptStaff: false, purgeHours: 24, caught: 0 },
  antiraid: { enabled: true, joins: 5, window: 10, minAge: 0, action: 'kick' },
  security: { enabled: true, alerts: true, weeklyDigest: true, joinThreshold: 5, joinWindow: 10, nextDigestAt: null, lastAlertAt: 0, events: [] },
  antiping: { enabled: false, protected: [], maxMentions: 6, timeoutMin: 5 },
  autoresponses: [], afk: {},
  apps: { open: true, questions: [], category: null, logChannel: null, acceptRole: null },
  automod: automodDefaults(),
});
const guild = id => { const g = (data.guilds[id] ??= defaults()); g.automod ??= automodDefaults(); g.warnings ??= {}; g.setup ??= {}; g.welcome ??= welcomeDefaults(); g.banNotes ??= {}; g.appeals ??= { channel: null, open: true, cooldownDays: 7, invite: null, counter: 0, items: {}, cooldowns: {} }; g.scam ??= { enabled: true, action: 'timeout', timeoutDays: 28, allowDomains: [], caught: 0 }; g.permguard ??= { enabled: true, punish: true, allowRoles: [] }; g.partnership ??= { requestChannel: null, adChannel: null, infoChannel: null, minMembers: 100, requirePermanent: true, pingRole: null, partnerRole: null, requirementsText: null, ourAd: null, counter: 0, requests: {}, partners: {} }; g.hr ??= { channels: {}, investCategory: null, managerRoles: [], ladder: [], suspendedRole: null, counter: 0, records: [], suspensions: {}, invCounter: 0, investigations: {} }; g.lockdown ??= { channel: null, pingRole: null, exempt: [], auto: true, autoMinutes: 15, active: false, reason: null, startedBy: null, startedAt: null, endsAt: null, saved: {}, invitesPaused: false, isAuto: false }; g.honeypot ??= { enabled: true, channels: [], logChannel: null, pingRole: null, name: null, exemptStaff: false, purgeHours: 24, caught: 0 }; g.bulletin ??= { channel: null, counter: 0, posts: {} }; g.tickets ??= { category: null, logChannel: null, counter: 0, open: {} }; g.security ??= { enabled: true, alerts: true, weeklyDigest: true, joinThreshold: 5, joinWindow: 10, nextDigestAt: null, lastAlertAt: 0, events: [] }; g.security.events ??= []; for (const [key, value] of Object.entries({ enabled: true, alerts: true, weeklyDigest: true, joinThreshold: 5, joinWindow: 10, nextDigestAt: null, lastAlertAt: 0 })) g.security[key] ??= value; return g; };

module.exports = { data, save, guild, isBlacklisted: id => !!data.global.blacklist[id] };
