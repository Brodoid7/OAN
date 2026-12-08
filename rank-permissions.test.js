import test from "node:test";
import assert from "node:assert/strict";
import {
  applyRankPermissions,
  createRankPermissionSnapshot,
  getCategoryOverwriteOptions,
  getMemberRankKey,
  getMinimumCommandRank,
  getRankPermissionNames,
  hasRankAtLeast,
  restoreRankPermissions,
  SECURITY_RANKS
} from "../src/security/rank-permissions.js";
import { createStateStore } from "../src/infrastructure/state-store.js";
import { getServerConfig, serverConfigs, serverNames } from "../src/state.js";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";

test("rank permissions accumulate according to the supplied hierarchy", () => {
  const trainee = getRankPermissionNames("trainee");
  const junior = getRankPermissionNames("junior");
  const director = getRankPermissionNames("director");
  const cso = getRankPermissionNames("cso");
  const coo = getRankPermissionNames("coo");

  assert.ok(trainee.includes("Speak"));
  assert.ok(!trainee.includes("AttachFiles"));
  assert.ok(junior.includes("AttachFiles"));
  assert.ok(junior.includes("CreatePublicThreads"));
  assert.ok(director.includes("BanMembers"));
  assert.ok(!director.includes("ManageGuild"));
  assert.ok(cso.includes("ManageGuild"));
  assert.ok(coo.includes("Administrator"));
  assert.ok(getRankPermissionNames("ceo").includes("Administrator"));
  assert.equal(SECURITY_RANKS.length, 9);
});

test("member rank resolution and command gates choose the highest configured role", () => {
  const roleIds = {
    trainee: "role-trainee",
    director: "role-director",
    ceo: "role-ceo"
  };
  const member = { roles: ["role-trainee", "role-director"] };
  assert.equal(getMemberRankKey(member, roleIds), "director");
  assert.equal(hasRankAtLeast(member, roleIds, "supervisor"), true);
  assert.equal(hasRankAtLeast(member, roleIds, "cso"), false);
  assert.equal(getMinimumCommandRank("globalban", "status"), "junior");
  assert.equal(getMinimumCommandRank("globalban", "approve"), "director");
  assert.equal(getMinimumCommandRank("intel", "report"), "trainee");
  assert.equal(getMinimumCommandRank("alliance", "server-remove"), "cso");
  assert.equal(getMinimumCommandRank("guardian-ban", null), "director");
  assert.equal(getMinimumCommandRank("guardian-timeout", null), "supervisor");
});

test("category overwrites restrict lower ranks and trainee attachments", () => {
  assert.deepEqual(getCategoryOverwriteOptions("trainee", "trainee"), {
    ViewChannel: true,
    ReadMessageHistory: true,
    SendMessages: true,
    Connect: true,
    Speak: true,
    AttachFiles: false,
    EmbedLinks: false
  });
  assert.equal(getCategoryOverwriteOptions("junior", "supervisor").ViewChannel, false);
  assert.equal(getCategoryOverwriteOptions("supervisor", "supervisor").AttachFiles, true);
});

test("rank role and category configuration restores from PostgreSQL", async () => {
  const guildId = `guild-${crypto.randomUUID()}`;
  const savedRanks = {
    roleIds: { trainee: "trainee-role", ceo: "ceo-role" },
    categoryAccess: { "category-1": "supervisor" },
    applied: false,
    snapshot: null
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT discord_guild_id, name FROM servers")) {
        return { rows: [{ discord_guild_id: guildId, name: "Rank test" }] };
      }
      if (sql.includes("SELECT module, enabled, settings FROM security_configs")) {
        return { rows: [{ module: "rank-system", enabled: true, settings: savedRanks }] };
      }
      return { rows: [] };
    }
  };
  const logger = { error() {} };
  try {
    await createStateStore(pool, logger).restore();
    assert.deepEqual(getServerConfig(guildId).rankSystem, savedRanks);
  } finally {
    serverConfigs.delete(guildId);
    serverNames.delete(guildId);
  }
});

test("rank apply sets configured permissions and restore returns role/channel state", async () => {
  const guildId = "guild-rank-test";
  const channels = new Map();
  const roleRecords = new Map();
  const roleIds = Object.fromEntries(SECURITY_RANKS.map((rank, index) => {
    const roleId = `role-${rank.key}`;
    const role = {
      id: roleId,
      guild: { id: guildId },
      managed: false,
      editable: true,
      position: index + 1,
      permissions: { bitfield: BigInt(index + 10) },
      comparePositionTo(other) { return this.position - other.position; },
      async setPermissions(permissions) {
        this.permissions = { bitfield: PermissionsBitField.resolve(permissions) };
      }
    };
    roleRecords.set(roleId, role);
    return [rank.key, roleId];
  }));
  const makeChannel = (id, name, parentId = null) => {
    const overwriteCache = new Map();
    const channel = {
      id,
      name,
      parentId,
      children: id === "category-1" ? {} : undefined,
      permissionOverwrites: {
        cache: overwriteCache,
        async edit(targetId, options) {
          let overwrite = overwriteCache.get(targetId);
          if (!overwrite) {
            overwrite = {
              allow: new PermissionsBitField(),
              deny: new PermissionsBitField()
            };
          }
          for (const [permission, value] of Object.entries(options)) {
            const flag = PermissionFlagsBits[permission];
            if (value === true) {
              overwrite.allow.add(flag);
              overwrite.deny.remove(flag);
            } else if (value === false) {
              overwrite.deny.add(flag);
              overwrite.allow.remove(flag);
            } else {
              overwrite.allow.remove(flag);
              overwrite.deny.remove(flag);
            }
          }
          overwriteCache.set(targetId, overwrite);
          return overwrite;
        },
        async delete(targetId) {
          overwriteCache.delete(targetId);
        }
      }
    };
    channels.set(id, channel);
    return channel;
  };
  const category = makeChannel("category-1", "Senior Operations");
  const child = makeChannel("channel-1", "tactical-chat", category.id);
  category.permissionOverwrites.cache.set(roleIds.supervisor, {
    allow: new PermissionsBitField(PermissionFlagsBits.SendMessages),
    deny: new PermissionsBitField(PermissionFlagsBits.ViewChannel)
  });
  const guild = {
    id: guildId,
    roles: { cache: roleRecords },
    channels: {
      cache: {
        get: (id) => channels.get(id),
        filter(predicate) {
          return new Map([...channels].filter(([, channel]) => predicate(channel)));
        }
      }
    },
    members: {
      me: {
        permissions: new PermissionsBitField([
          PermissionFlagsBits.ManageRoles,
          PermissionFlagsBits.ManageChannels
        ])
      }
    }
  };
  const rankSystem = {
    roleIds,
    categoryAccess: { [category.id]: "supervisor" }
  };
  const originalRolePermissions = new Map(
    [...roleRecords].map(([id, role]) => [id, role.permissions.bitfield])
  );
  const snapshot = createRankPermissionSnapshot(guild, rankSystem);

  await applyRankPermissions(guild, rankSystem, "test apply", snapshot);
  assert.ok(roleRecords.get(roleIds.ceo).permissions.bitfield & PermissionFlagsBits.Administrator);
  assert.equal(
    category.permissionOverwrites.cache.get(roleIds.trainee).deny.has(PermissionFlagsBits.ViewChannel),
    true
  );
  assert.equal(
    child.permissionOverwrites.cache.get(roleIds.supervisor).allow.has(PermissionFlagsBits.ViewChannel),
    true
  );

  const failures = await restoreRankPermissions(guild, snapshot, "test restore");
  assert.deepEqual(failures, []);
  for (const [roleId, permissions] of originalRolePermissions) {
    assert.equal(roleRecords.get(roleId).permissions.bitfield, permissions);
  }
  assert.equal(category.permissionOverwrites.cache.has(guildId), false);
  assert.equal(category.permissionOverwrites.cache.get(roleIds.supervisor).deny.has(PermissionFlagsBits.ViewChannel), true);
  assert.equal(category.permissionOverwrites.cache.get(roleIds.supervisor).allow.has(PermissionFlagsBits.SendMessages), true);
  assert.equal(child.permissionOverwrites.cache.size, 0);
});
