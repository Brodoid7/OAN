import test from "node:test";
import assert from "node:assert/strict";
import { PermissionFlagsBits } from "discord.js";
import { applyLockdown, releaseLockdown } from "../src/security/containment.js";
import { lockdowns } from "../src/state.js";

function createGuild() {
  const everyone = { id: "everyone" };
  const allow = new Set([PermissionFlagsBits.SendMessages]);
  const deny = new Set();
  const overwrite = { allow, deny };
  const channel = {
    id: "text-channel",
    isTextBased: () => true,
    isThread: () => false,
    permissionOverwrites: {
      cache: new Map([[everyone.id, overwrite]]),
      edit: async (role, permissions) => {
        const current = channel.permissionOverwrites.cache.get(role.id) ?? {
          allow: new Set(),
          deny: new Set()
        };
        const flag = PermissionFlagsBits.SendMessages;
        if (permissions.SendMessages === false) {
          current.allow.delete(flag);
          current.deny.add(flag);
        } else if (permissions.SendMessages === true) {
          current.deny.delete(flag);
          current.allow.add(flag);
        } else {
          current.deny.delete(flag);
          current.allow.delete(flag);
        }
        channel.permissionOverwrites.cache.set(role.id, current);
      }
    }
  };
  return {
    id: "guild",
    roles: { everyone },
    channels: {
      cache: new Map([[channel.id, channel]]),
      fetch: async () => new Map([[channel.id, channel]])
    },
    channel
  };
}

test("local lockdown applies and restores only its SendMessages overwrite", async () => {
  const guild = createGuild();
  const applied = await applyLockdown(guild, "test");
  assert.equal(applied.changed, 1);
  assert.equal(guild.channel.permissionOverwrites.cache.get("everyone").deny.has(PermissionFlagsBits.SendMessages), true);

  const released = await releaseLockdown(guild, "test");
  assert.equal(released.restored, 1);
  assert.equal(guild.channel.permissionOverwrites.cache.get("everyone").allow.has(PermissionFlagsBits.SendMessages), true);
  assert.equal(lockdowns.has(guild.id), false);
});

test("aborts and rolls back lockdown if durable state cannot be saved", async () => {
  const guild = createGuild();
  const outcome = await applyLockdown(guild, "test", {
    saveLockdown: async () => {
      throw new Error("database offline");
    }
  });

  assert.equal(outcome.aborted, true);
  assert.equal(outcome.rolledBack, 1);
  assert.equal(guild.channel.permissionOverwrites.cache.get("everyone").deny.has(PermissionFlagsBits.SendMessages), false);
});
