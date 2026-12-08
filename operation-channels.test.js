import test from "node:test";
import assert from "node:assert/strict";
import { ChannelType } from "discord.js";
import { ensureOperationsChannels } from "../src/bot/operation-channels.js";

function createGuild(initialChannels = []) {
  const records = new Map(initialChannels.map((channel) => [channel.id, channel]));
  let nextId = 1;
  const cache = {
    get: (id) => records.get(id),
    find: (predicate) => [...records.values()].find(predicate),
    values: () => records.values()
  };
  const guild = {
    id: "guild-1",
    channels: {
      cache,
      async create(options) {
        const channel = {
          id: `created-${nextId++}`,
          name: options.name,
          type: options.type,
          parentId: options.parent ?? null,
          permissionOverwrites: { edit: async () => {} },
          async delete() {
            records.delete(channel.id);
          }
        };
        records.set(channel.id, channel);
        return channel;
      }
    }
  };
  return { guild, records };
}

function makeTextChannel(id, name) {
  return {
    id,
    name,
    type: ChannelType.GuildText,
    parentId: null,
    permissionOverwrites: { edit: async () => {} },
    async delete() {}
  };
}

test("creates private operations channels idempotently and only cleans exact legacy names", async () => {
  const oldChannels = [
    makeTextChannel("old-blacklists", "Blacklists"),
    makeTextChannel("old-global-bans", "Global Bans"),
    makeTextChannel("old-bans", "Bans"),
    makeTextChannel("old-flags", "Flags"),
    makeTextChannel("old-general-logs", "General logs"),
    makeTextChannel("welcome", "welcome"),
    makeTextChannel("application-logs", "application-logs")
  ];
  const { guild, records } = createGuild(oldChannels);

  const first = await ensureOperationsChannels(guild, {
    botUserId: "bot-1",
    staffUserIds: ["staff-1"],
    cleanupOld: true
  });

  assert.equal(first.createdChannels.length, 8);
  assert.deepEqual(first.deletedChannels, [
    "Blacklists",
    "Global Bans",
    "Bans",
    "Flags",
    "General logs"
  ]);
  assert.equal(records.has("welcome"), true);
  assert.equal(records.has("application-logs"), true);
  assert.ok(records.has(first.channelIds.generalLogs));
  assert.equal(records.get(first.channelIds.generalLogs).parentId, first.categoryId);

  const second = await ensureOperationsChannels(guild, {
    botUserId: "bot-1",
    staffUserIds: ["staff-1"],
    savedChannels: { categoryId: first.categoryId, ...first.channelIds },
    cleanupOld: true
  });
  assert.equal(second.createdChannels.length, 0);
  assert.equal(second.reusedChannels.length, 8);
  assert.equal(second.categoryId, first.categoryId);
});
