// Reads the bot token from the environment and cleans up the usual copy-and-paste mistakes
// (spaces, quotes, line breaks, a hidden BOM at the start of .env, "Bot " in front), then explains problems clearly.
const BOM = '\uFEFF';

function getToken(env = process.env) {
  const raw = env.TOKEN ?? env[BOM + 'TOKEN'] ?? env.DISCORD_TOKEN ?? env.BOT_TOKEN ?? '';
  return String(raw)
    .replace(/\uFEFF/g, '')          // hidden byte-order mark
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '') // wrapping quotes
    .trim()
    .replace(/^Bot\s+/i, '')         // "Bot abc..." copied from an Authorization header
    .replace(/\s+/g, '');            // stray spaces or a token wrapped over several lines
}

// Returns a plain-English problem, or null if the token at least has the right shape
function diagnose(token) {
  if (!token) return 'No token was found. In your .env file the first line must be TOKEN=<your bot token> (no spaces, no quotes). The file must be named exactly ".env" and sit next to index.js. Or add a variable called TOKEN on your host\'s Startup/Variables tab.';
  if (/^\d{17,20}$/.test(token)) return 'The value you pasted is a numeric ID (an Application ID or user ID), not the bot token. Get the token from the Discord Developer Portal → your app → Bot → Reset Token.';
  if (/^[A-Za-z0-9_-]{32}$/.test(token)) return 'The value you pasted is 32 characters with no dots — that is the Client Secret (OAuth2 page), not the bot token. Get the token from the Developer Portal → your app → Bot → Reset Token.';
  if (token.length < 50 || token.split('.').length !== 3) return `The value does not look like a bot token: it has ${token.length} characters and ${token.split('.').length} part(s). A real token is about 70 characters in 3 parts separated by dots. Copy it again from Developer Portal → Bot → Reset Token (it is only shown once).`;
  return null;
}

// Turns Discord's login errors into advice
function explainLoginError(e) {
  const code = e?.code || '';
  if (code === 'TokenInvalid' || /invalid token/i.test(e?.message || '')) return 'Discord says this token is not valid. It was probably reset or belongs to a different app. Go to the Developer Portal → the app that is in your server → Bot → Reset Token, copy the NEW token and put it after TOKEN= (then restart).';
  if (code === 'DisallowedIntents' || /disallowed intents/i.test(e?.message || '')) return 'The token is fine, but Discord blocked the bot\'s intents. In the Developer Portal → Bot, turn ON "Server Members Intent" and "Message Content Intent", save, then restart.';
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN/.test(code + (e?.message || ''))) return 'The bot could not reach Discord (network problem on the host). Try restarting, and check the host is not blocking outgoing connections.';
  return e?.message || String(e);
}

module.exports = { getToken, diagnose, explainLoginError };
