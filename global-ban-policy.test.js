import test from "node:test";
import assert from "node:assert/strict";
import {
  findActiveGlobalBan,
  getParticipatingGlobalBanGuildIds,
  isDefinitiveBanFailure,
  isUnknownBanError
} from "../src/security/global-ban-policy.js";
import { createStateStore } from "../src/infrastructure/state-store.js";
import { getServerConfig, globalBans, serverConfigs, serverNames } from "../src/state.js";

test("only registered servers that opted in participate in global bans", () => {
  const configs = new Map([
    ["eligible", { registered: true, globalBanEnabled: true }],
    ["not-registered", { registered: false, globalBanEnabled: true }],
    ["opted-out", { registered: true, globalBanEnabled: false }]
  ]);
  assert.deepEqual(getParticipatingGlobalBanGuildIds(configs), ["eligible"]);
});

test("global-ban lookup ignores revoked records and recognizes Discord's unknown-ban response", () => {
  const bans = new Map([
    ["active", { status: "active", results: { targetId: "user-1" } }],
    ["revoked", { status: "revoked", results: { targetId: "user-2" } }]
  ]);
  assert.equal(findActiveGlobalBan(bans, "user-1").status, "active");
  assert.equal(findActiveGlobalBan(bans, "user-2"), undefined);
  assert.equal(isUnknownBanError({ code: 10026 }), true);
  assert.equal(isUnknownBanError({ rawError: { code: 10026 } }), true);
  assert.equal(isUnknownBanError({ code: 50013 }), false);
  assert.equal(isDefinitiveBanFailure({ code: 50013 }), true);
  assert.equal(isDefinitiveBanFailure({ rawError: { code: 50001 } }), true);
  assert.equal(isDefinitiveBanFailure({ code: 429 }), false);
});

test("restores global-ban opt-in and active ban records from PostgreSQL state", async () => {
  const guildId = `guild-${crypto.randomUUID()}`;
  const banId = crypto.randomUUID();
  const revokingBanId = crypto.randomUUID();
  const targetId = `user-${crypto.randomUUID()}`;
  const activeRecord = {
    id: banId,
    source_guild_id: guildId,
    requested_by: "requester",
    approvals: ["requester", "approver"],
    results: {
      targetId,
      reason: "Verified policy violation",
      bannedGuildIds: [guildId],
      preexistingGuildIds: [],
      failures: []
    },
    created_at: new Date(),
    status: "active"
  };
  const revokingRecord = {
    ...activeRecord,
    id: revokingBanId,
    results: {
      ...activeRecord.results,
      targetId: `user-${crypto.randomUUID()}`,
      revocation: {
        requestId: crypto.randomUUID(),
        requestedBy: "requester",
        approvedBy: "approver",
        reason: "Ban no longer needed"
      }
    },
    status: "revoking"
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT discord_guild_id, name FROM servers")) {
        return { rows: [{ discord_guild_id: guildId, name: "Test server" }] };
      }
      if (sql.includes("SELECT module, enabled, settings FROM security_configs")) {
        return { rows: [{ module: "globalban", enabled: true, settings: {} }] };
      }
      if (sql.includes("operation = 'global-ban'")) return { rows: [activeRecord, revokingRecord] };
      return { rows: [] };
    }
  };
  const logger = { error() {} };

  try {
    await createStateStore(pool, logger).restore();
    assert.equal(getServerConfig(guildId).globalBanEnabled, true);
    assert.equal(findActiveGlobalBan(globalBans, targetId).id, banId);
    assert.equal(globalBans.get(revokingBanId).status, "revoking");
  } finally {
    serverConfigs.delete(guildId);
    serverNames.delete(guildId);
    globalBans.delete(banId);
    globalBans.delete(revokingBanId);
  }
});
