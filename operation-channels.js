import { ChannelType } from "discord.js";

export const OPERATIONS_CATEGORY_NAME = "OVERWATCH ALLIANCE NETWORK";

export const OPERATIONS_CHANNELS = [
  {
    key: "globalBans",
    name: "global-bans",
    topic: "Global-ban review records. This channel does not trigger automatic bans."
  },
  { key: "bans", name: "bans", topic: "Server ban review and records." },
  { key: "flags", name: "flags", topic: "Alliance user, bot, and server flags for staff review." },
  { key: "blacklists", name: "blacklists", topic: "Blacklist and blocklist records for staff review." },
  { key: "threatIntel", name: "threat-intel", topic: "Shared threat-intelligence review and updates." },
  { key: "incidents", name: "incidents", topic: "Alliance security incident notifications." },
  { key: "approvals", name: "approvals", topic: "Officer approval and network-operation records." },
  { key: "generalLogs", name: "general-logs", topic: "General security logs and alerts." }
];

const LEGACY_CHANNEL_NAMES = new Set([
  "blacklists",
  "global-bans",
  "bans",
  "flags",
  "general-logs"
]);

const CHANNEL_PERMISSIONS = [
  "ViewChannel",
  "ReadMessageHistory",
  "SendMessages",
  "EmbedLinks",
  "ManageMessages"
];

function normalizeChannelName(name) {
  return name.toLowerCase().replace(/[\s_]+/g, "-");
}

export function findLegacyOperationChannels(channels, operationsCategoryId) {
  return [...channels.values()].filter((channel) =>
    channel.type === ChannelType.GuildText &&
    channel.parentId !== operationsCategoryId &&
    LEGACY_CHANNEL_NAMES.has(normalizeChannelName(channel.name))
  );
}

function permissionOverwrites(guildId, botUserId, staffUserIds) {
  return [
    { id: guildId, deny: ["ViewChannel"] },
    {
      id: botUserId,
      allow: [...CHANNEL_PERMISSIONS, "ManageChannels"]
    },
    ...staffUserIds.map((id) => ({
      id,
      allow: ["ViewChannel", "ReadMessageHistory", "SendMessages"]
    }))
  ];
}

async function applyPermissionOverwrites(channel, overwrites, reason) {
  for (const overwrite of overwrites) {
    const permissions = {};
    for (const name of overwrite.allow ?? []) permissions[name] = true;
    for (const name of overwrite.deny ?? []) permissions[name] = false;
    await channel.permissionOverwrites.edit(overwrite.id, permissions, reason);
  }
}

export async function ensureOperationsChannels(
  guild,
  {
    botUserId,
    staffUserIds = [],
    savedChannels = {},
    cleanupOld = false
  }
) {
  const reason = "Set up Overwatch Alliance Network operations channels";
  const overwrites = permissionOverwrites(guild.id, botUserId, staffUserIds);
  let category = guild.channels.cache.get(savedChannels.categoryId);
  if (category?.type !== ChannelType.GuildCategory) category = null;
  if (!category) {
    category = guild.channels.cache.find((channel) =>
      channel.type === ChannelType.GuildCategory &&
      channel.name === OPERATIONS_CATEGORY_NAME
    );
  }

  const createdChannels = [];
  const reusedChannels = [];
  if (!category) {
    category = await guild.channels.create({
      name: OPERATIONS_CATEGORY_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites: overwrites,
      reason
    });
  } else {
    await applyPermissionOverwrites(category, overwrites, reason);
  }

  const channelIds = {};
  for (const spec of OPERATIONS_CHANNELS) {
    let channel = guild.channels.cache.get(savedChannels[spec.key]);
    if (
      channel?.type !== ChannelType.GuildText ||
      channel.parentId !== category.id ||
      channel.name !== spec.name
    ) {
      channel = guild.channels.cache.find((candidate) =>
        candidate.type === ChannelType.GuildText &&
        candidate.parentId === category.id &&
        candidate.name === spec.name
      );
    }

    if (channel) {
      await applyPermissionOverwrites(channel, overwrites, reason);
      reusedChannels.push(channel.name);
    } else {
      channel = await guild.channels.create({
        name: spec.name,
        type: ChannelType.GuildText,
        parent: category.id,
        topic: spec.topic,
        permissionOverwrites: overwrites,
        reason
      });
      createdChannels.push(channel.name);
    }
    channelIds[spec.key] = channel.id;
  }

  const deletedChannels = [];
  const deletionFailures = [];
  if (cleanupOld) {
    for (const channel of findLegacyOperationChannels(guild.channels.cache, category.id)) {
      try {
        await channel.delete(reason);
        deletedChannels.push(channel.name);
      } catch (error) {
        deletionFailures.push({ name: channel.name, error: error.message });
      }
    }
  }

  return {
    categoryId: category.id,
    channelIds,
    createdChannels,
    reusedChannels,
    deletedChannels,
    deletionFailures
  };
}
