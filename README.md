# Alliance Security Network

Alliance Security Network (ASN) is a modular Discord anti-nuke and anti-raid foundation with a web operations dashboard.

## Included

- discord.js slash commands for security, anti-nuke, anti-raid, backup and dashboard access
- Event monitoring for channel/role deletion, bans, kicks and new-account joins
- Threshold-based incident detection
- Audit-log actor correlation with missing-evidence handling
- Fastify API and responsive operations dashboard with overview, incident, server, module, approval and threat-intelligence views
- Docker Compose deployment for Redis and PostgreSQL
- PostgreSQL initial migration with incidents, staff, intelligence and audit tables
- Redis-backed detection counters when `REDIS_URL` is configured
- Fail-safe behavior: it does not login to Discord without `DISCORD_TOKEN`
- Shared threat reports and two-person network lockdown approvals
- Opt-in alliance global bans with two-person approval and audited revocation
- Reversible, per-channel local containment with saved permission-overwrite state
- PostgreSQL persistence for server settings, incidents, threat reports and lockdown state
- `/antiraid verification` can set Discord's High or Very High verification level and restore the level recorded before the change
- Nine-level Overwatch security rank hierarchy with Discord role permissions, category access, command checks and restorable permission snapshots
- Guardian community, support, application, partnership and staff-management scripts are attached to the same Discord client under `/guardian-*` commands

## Setup

1. Copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell).
2. Set `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `POSTGRES_PASSWORD`, and a random `DASHBOARD_TOKEN` of at least 32 characters. Generate URL-safe values with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
3. Use the same `POSTGRES_PASSWORD` in `DATABASE_URL` if running the migration script directly on your host.
4. Enable the privileged `Guild Members` and `Message Content` intents in the Discord Developer Portal.
5. Start PostgreSQL and Redis: `docker compose up -d postgres redis`.
6. Apply the schema and publish slash commands: `docker compose run --build --rm api npm run migrate`, then `docker compose run --build --rm api npm run deploy-commands`.
7. Start the API and bot with `docker compose up -d --build api`.
8. Invite the bot with its required server permissions, use `/setup start`, then run `/setup channels` to create the private `OVERWATCH ALLIANCE NETWORK` category. The command creates `global-bans`, `bans`, `flags`, `blacklists`, `threat-intel`, `incidents`, `approvals`, and `general-logs`; `general-logs` receives security alerts, while incidents and intelligence updates are sent to their corresponding channels. Global bans remain disabled until each server explicitly opts in and a second officer approves each request. To remove old channels named `Blacklists`, `Global Bans`, `Bans`, `Flags`, or `General logs`, rerun the command with `cleanup_old:true`; other channels, including welcome, application, ticket, and partnership channels, are left alone.
9. Configure the existing rank roles with `/ranks configure` by selecting the nine roles shown in the server (Trainee Security Officer through CEO). Put them in Discord's role list from lowest to highest in that same order, with the bot's role above all nine. Use `/ranks category` for each existing channel category and choose its lowest allowed rank; the bot does not create categories or move channels. Review `/ranks preview`, then run `/ranks apply`. `/ranks restore` returns the saved role permissions and channel overwrites.
10. Open `http://localhost:3000` and enter the dashboard token.

For local development without Docker, run `npm ci`, start PostgreSQL and Redis, then run `npm run migrate`, `npm run deploy-commands`, and `npm start`.

## Guardian compatibility commands

The supplied Guardian community workflows are available from the same bot using `/guardian-*` command names. Examples include `/guardian-apps`, `/guardian-appeals`, `/guardian-partnership`, `/guardian-ticket`, `/guardian-welcome`, and `/guardian-hr`. Guardian data is stored separately from PostgreSQL at `data/guardian.json` by default; Docker Compose persists it in the `asn_guardian_data` volume. Set `GUARDIAN_DATA_PATH` to use another file path.

The alliance bot remains the only active anti-nuke, anti-raid, and lockdown event handler. Guardian's anti-nuke, anti-raid, permission-guard, lockdown, scamguard, honeypot, global-ban and legacy security event modules are retained as source files but are not loaded or registered. The shared message module is limited to AFK and auto-response features; Guardian's legacy auto-moderation and anti-ping actions are not enabled. This avoids duplicate security handlers and keeps Guardian's automatic cross-server sanctions disabled; the native alliance global-ban flow is separately opt-in and approval-gated. Guardian's standalone `index.js` and credential files are not used; `src/index.js` remains the single application entry point. Optional `GUARDIAN_OWNER_IDS`, `GUARDIAN_STAFF_IDS`, `GUARDIAN_GLOBAL_MOD_ROLE_IDS`, and `GUARDIAN_WHITELIST_ROLE_IDS` accept comma-separated IDs. No IDs from the downloaded bot are trusted by default. Music commands are present but report disabled unless the optional music packages are installed.

The alliance bot's native `/globalban` workflow is separate from Guardian's disabled legacy module. Each server starts opted out and must be registered, have PostgreSQL configured, have the bot's `Ban Members` permission, and explicitly run `/globalban enable` after `/setup channels`. A Manage Server officer proposes a ban with an evidence-based reason; a different Manage Server officer in another opted-in server must approve it within 10 minutes. Approvers can inspect requests with `/globalban pending`. Approval applies the ban to connected participating servers and blocks future joins there. Permission or connectivity failures are reported and retried when the bot reconnects; rerunning `/globalban enable` also reconciles active bans and interrupted revocations. `/globalban disable` stops enforcement in that server but does not lift existing Discord bans. Reversal uses `/globalban revoke` followed by a second officer's `/globalban approve`; only bans recorded as applied by this workflow are removed, and interrupted revocations resume after restart or reconnect.

## Overwatch rank permissions

The hierarchy is Trainee Security Officer, Junior Security Officer, Security Officer, Senior Security Officer, Supervisor/Team Lead, Director of Security, Chief Security Officer, Chief Operations Officer, and Chief Executive Officer. Security Manager permissions are included at Director; VP Operations and CFO permissions are included at CSO. Existing roles are selected per server, not hardcoded or created by the bot. Members should hold only one security rank role. `/ranks apply` replaces the server permission flags on those nine roles with the approved cumulative matrix; COO and CEO receive Discord Administrator, but no role can transfer server ownership. Other roles a member holds may still grant permissions independently.

Category access is opt-in per existing category through `/ranks category`. Applying the policy updates permission overwrites for the selected category and its current child channels, denies `@everyone` visibility there, and allows only the configured rank and higher. Trainees are denied attachments and embeds in those managed categories; Trial Security Officer and above may post them. Use `/ranks preview` first. The original role permissions and edited channel overwrites are stored in PostgreSQL before changes; `/ranks restore` rolls them back. Rank application and restoration require PostgreSQL, bot `Manage Roles`, and (when categories are configured) `Manage Channels`.

## Safety notes

- If PostgreSQL is unavailable or migrations have not been applied, settings and reports will be in memory only; the bot reports persistence failures and does not execute a network lockdown without storing its two-person approval.
- Network lockdown requires a different second officer and only operates on registered servers where the bot is connected and has `Manage Channels`.
- Global bans require explicit per-server opt-in, PostgreSQL, and a distinct second officer; they are never triggered automatically by threat flags. Only bot-applied bans are removed by the approved global-ban revocation flow.
- Rank configuration is administrator-only. Role permission application is explicit, snapshots the existing state first, and can be reverted with `/ranks restore`; keep the bot role above all configured ranks and the rank roles ordered from trainee to CEO.
- The bot needs `Ban Members` and an appropriate role position in every opted-in server; global-ban actions report per-server failures rather than claiming success where Discord denies the action.
- Automatic anti-nuke/anti-raid containment is opt-in. The bot does not automatically ban or remove administrator roles.
- Audit logs can be delayed or unavailable; actor attribution is not guaranteed.
- Dashboard APIs require the shared `DASHBOARD_TOKEN`; tokens are held in browser-tab memory only. Keep the token private and use HTTPS or a trusted private network when hosting outside localhost. The dashboard is read-only; sensitive response actions remain in Discord.
