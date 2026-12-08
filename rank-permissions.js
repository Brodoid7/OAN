import { PermissionFlagsBits } from "discord.js";

export const SECURITY_RANKS = [
  {
    key: "trainee",
    label: "Trainee Security Officer",
    permissions: [
      "ViewChannel",
      "SendMessages",
      "Connect",
      "Speak"
    ]
  },
  {
    key: "junior",
    label: "Junior Security Officer",
    permissions: [
      "AttachFiles",
      "EmbedLinks",
      "UseExternalEmojis",
      "ChangeNickname",
      "CreatePublicThreads",
      "AddReactions"
    ]
  },
  {
    key: "officer",
    label: "Security Officer",
    permissions: [
      "UseExternalStickers",
      "UseSoundboard",
      "SendVoiceMessages"
    ]
  },
  {
    key: "senior",
    label: "Senior Security Officer",
    permissions: [
      "PrioritySpeaker",
      "MoveMembers"
    ]
  },
  {
    key: "supervisor",
    label: "Supervisor / Team Lead",
    permissions: [
      "ModerateMembers",
      "ManageMessages",
      "MuteMembers",
      "DeafenMembers"
    ]
  },
  {
    key: "director",
    label: "Director of Security",
    permissions: [
      "KickMembers",
      "ManageNicknames",
      "ManageThreads",
      "CreateInstantInvite",
      "BanMembers",
      "ViewAuditLog",
      "ManageEvents"
    ]
  },
  {
    key: "cso",
    label: "Chief Security Officer",
    permissions: [
      "ManageChannels",
      "ManageRoles",
      "ManageWebhooks",
      "ManageGuild",
      "ManageGuildExpressions"
    ]
  },
  {
    key: "coo",
    label: "Chief Operations Officer",
    permissions: ["Administrator"]
  },
  {
    key: "ceo",
    label: "Chief Executive Officer",
    permissions: ["Administrator"]
  }
];

export const RANK_ROLE_KEYS = SECURITY_RANKS.map((rank) => rank.key);

export function getRankPermissionNames(rankKey) {
  const index = SECURITY_RANKS.findIndex((rank) => rank.key === rankKey);
  if (index < 0) return null;
  return [...new Set(SECURITY_RANKS.slice(0, index + 1).flatMap((rank) => rank.permissions))];
}

export function getMemberRankKey(member, roleIds = {}) {
  const memberRoleIds = member?.roles?.cache
    ? new Set(member.roles.cache.keys())
    : new Set(member?.roles ?? []);
  for (let index = SECURITY_RANKS.length - 1; index >= 0; index -= 1) {
    const roleId = roleIds[SECURITY_RANKS[index].key];
    if (roleId && memberRoleIds.has(roleId)) return SECURITY_RANKS[index].key;
  }
  return null;
}

export function hasRankAtLeast(member, roleIds, minimumRank) {
  const memberRank = getMemberRankKey(member, roleIds);
  const memberIndex = SECURITY_RANKS.findIndex((rank) => rank.key === memberRank);
  const minimumIndex = SECURITY_RANKS.findIndex((rank) => rank.key === minimumRank);
  return memberIndex >= 0 && minimumIndex >= 0 && memberIndex >= minimumIndex;
}

export function getMinimumCommandRank(commandName, subcommand) {
  if (commandName.startsWith("guardian-")) {
    const guardianCommand = commandName.slice("guardian-".length);
    if (["staff"].includes(guardianCommand)) return "cso";
    if (["hr", "infract", "infractions", "investigation", "promote", "suspend", "unsuspend", "staffprofile", "apps", "trainee", "welcome"].includes(guardianCommand)) {
      return "director";
    }
    if (["ban", "kick"].includes(guardianCommand)) return "director";
    if (["timeout", "purge"].includes(guardianCommand)) return "supervisor";
    if (["security", "bulletin", "partnership", "appeals", "ticket", "autoresponse", "startup", "shutdown"].includes(guardianCommand)) {
      return "supervisor";
    }
    return null;
  }
  if (commandName === "security") {
    if (["status", "health", "scan", "drill"].includes(subcommand)) return "junior";
    if (subcommand === "incident") return "trainee";
    return "supervisor";
  }
  if (["antinuke", "antiraid"].includes(commandName)) {
    return ["status", "simulate"].includes(subcommand) ? "junior" : "director";
  }
  if (["antispam", "antiphishing"].includes(commandName)) {
    return ["status", "inspect", "report"].includes(subcommand) ? "trainee" : "supervisor";
  }
  if (["antiwebhook", "antibot", "antipermission", "anticompromise"].includes(commandName)) {
    return ["status", "list", "inspect", "scan", "dangerous-roles", "history", "trusted-admins", "alerts"].includes(subcommand)
      ? "junior"
      : "director";
  }
  if (commandName === "backup") return "director";
  if (commandName === "recovery") return subcommand === "preview" ? "junior" : "director";
  if (commandName === "incident") return ["list", "view"].includes(subcommand) ? "junior" : "supervisor";
  if (commandName === "security-staff") return subcommand === "list" ? "junior" : "director";
  if (commandName === "logging") return ["status", "test"].includes(subcommand) ? "junior" : "supervisor";
  if (commandName === "globalban") {
    return ["status", "list", "pending"].includes(subcommand) ? "junior" : "director";
  }
  if (commandName === "intel") {
    if (subcommand === "report") return "trainee";
    if (["confirm", "dismiss", "appeal"].includes(subcommand)) return "supervisor";
    return "junior";
  }
  if (commandName === "alliance") {
    if (["info", "servers", "status", "status-all"].includes(subcommand)) return "junior";
    if (["server-add", "server-remove"].includes(subcommand)) return "cso";
    if (subcommand === "alert") return "supervisor";
    return "director";
  }
  return null;
}

export function getCategoryOverwriteOptions(rankKey, minimumRank) {
  const rankIndex = SECURITY_RANKS.findIndex((rank) => rank.key === rankKey);
  const minimumIndex = SECURITY_RANKS.findIndex((rank) => rank.key === minimumRank);
  if (rankIndex < 0 || minimumIndex < 0) return null;
  const canAccess = rankIndex >= minimumIndex;
  const canShareFiles = rankIndex >= SECURITY_RANKS.findIndex((rank) => rank.key === "junior");
  return {
    ViewChannel: canAccess,
    ReadMessageHistory: canAccess,
    SendMessages: canAccess,
    Connect: canAccess,
    Speak: canAccess,
    AttachFiles: canAccess && canShareFiles,
    EmbedLinks: canAccess && canShareFiles
  };
}

function getOverwriteValue(overwrite, permissionName) {
  if (!overwrite) return null;
  const flag = PermissionFlagsBits[permissionName];
  if (overwrite.allow.has(flag)) return true;
  if (overwrite.deny.has(flag)) return false;
  return null;
}

function getConfiguredCategories(guild, rankSystem) {
  return Object.keys(rankSystem.categoryAccess ?? {}).map((categoryId) => {
    const category = guild.channels.cache.get(categoryId);
    if (!category || !category.children) {
      throw new Error(`Configured rank category ${categoryId} is missing or is no longer a category.`);
    }
    return [category, ...guild.channels.cache.filter((channel) => channel.parentId === categoryId).values()];
  }).flat();
}

export function createRankPermissionSnapshot(guild, rankSystem) {
  for (const minimumRank of Object.values(rankSystem.categoryAccess ?? {})) {
    if (!SECURITY_RANKS.some((rank) => rank.key === minimumRank)) {
      throw new Error(`Unknown minimum rank "${minimumRank}" in category access configuration.`);
    }
  }

  const rolePermissions = SECURITY_RANKS.map((rank) => {
    const roleId = rankSystem.roleIds?.[rank.key];
    const role = roleId && guild.roles.cache.get(roleId);
    if (!role || role.guild.id !== guild.id || role.id === guild.id || role.managed) {
      throw new Error(`A valid, editable ${rank.label} role must be configured.`);
    }
    if (!role.editable) {
      throw new Error(`The bot cannot edit ${rank.label}; move the bot's highest role above it and try again.`);
    }
    return { roleId, permissions: role.permissions.bitfield.toString() };
  });
  for (let index = 1; index < SECURITY_RANKS.length; index += 1) {
    const previousRole = guild.roles.cache.get(rolePermissions[index - 1].roleId);
    const currentRole = guild.roles.cache.get(rolePermissions[index].roleId);
    if (previousRole.comparePositionTo(currentRole) >= 0) {
      throw new Error(
        `Arrange rank roles from lowest to highest in this order before applying: ${SECURITY_RANKS.map((rank) => rank.label).join(" < ")}.`
      );
    }
  }

  const overwritePermissions = [
    "ViewChannel",
    "ReadMessageHistory",
    "SendMessages",
    "Connect",
    "Speak",
    "AttachFiles",
    "EmbedLinks"
  ];
  const targetIds = [guild.id, ...rolePermissions.map((role) => role.roleId)];
  const channelOverwrites = [];
  for (const channel of getConfiguredCategories(guild, rankSystem)) {
    for (const targetId of targetIds) {
      const overwrite = channel.permissionOverwrites.cache.get(targetId);
      channelOverwrites.push({
        channelId: channel.id,
        targetId,
        existed: Boolean(overwrite),
        permissions: Object.fromEntries(
          overwritePermissions.map((name) => [name, getOverwriteValue(overwrite, name)])
        )
      });
    }
  }
  return { rolePermissions, channelOverwrites, createdAt: new Date().toISOString() };
}

export async function applyRankPermissions(guild, rankSystem, reason, snapshot) {
  const botMember = guild.members.me;
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new Error("The bot needs Manage Roles to apply rank permissions.");
  }
  if (Object.keys(rankSystem.categoryAccess ?? {}).length &&
    !botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error("The bot needs Manage Channels to apply rank category access.");
  }

  snapshot ??= createRankPermissionSnapshot(guild, rankSystem);
  const channels = getConfiguredCategories(guild, rankSystem);
  const everyoneOptions = { ViewChannel: false };
  const roleIds = rankSystem.roleIds;

  for (const rank of SECURITY_RANKS) {
    const role = guild.roles.cache.get(roleIds[rank.key]);
    await role.setPermissions(getRankPermissionNames(rank.key), reason);
  }

  for (const [categoryId, minimumRank] of Object.entries(rankSystem.categoryAccess ?? {})) {
    const categoryChannels = channels.filter((channel) =>
      channel.id === categoryId || channel.parentId === categoryId
    );
    for (const channel of categoryChannels) {
      await channel.permissionOverwrites.edit(guild.id, everyoneOptions, reason);
      for (const rank of SECURITY_RANKS) {
        await channel.permissionOverwrites.edit(
          roleIds[rank.key],
          getCategoryOverwriteOptions(rank.key, minimumRank),
          reason
        );
      }
    }
  }
  return snapshot;
}

export async function restoreRankPermissions(guild, snapshot, reason) {
  const failures = [];
  for (const roleSnapshot of snapshot.rolePermissions ?? []) {
    const role = guild.roles.cache.get(roleSnapshot.roleId);
    if (!role) {
      failures.push(`Rank role ${roleSnapshot.roleId} no longer exists.`);
      continue;
    }
    try {
      await role.setPermissions(BigInt(roleSnapshot.permissions), reason);
    } catch (error) {
      failures.push(`Could not restore role ${role.name}: ${error.message}`);
    }
  }

  for (const overwrite of snapshot.channelOverwrites ?? []) {
    const channel = guild.channels.cache.get(overwrite.channelId);
    if (!channel) {
      failures.push(`Channel ${overwrite.channelId} no longer exists.`);
      continue;
    }
    try {
      await channel.permissionOverwrites.edit(overwrite.targetId, overwrite.permissions, reason);
      if (!overwrite.existed && channel.permissionOverwrites.cache.has(overwrite.targetId)) {
        await channel.permissionOverwrites.delete(overwrite.targetId, reason);
      }
    } catch (error) {
      failures.push(`Could not restore channel ${channel.name}: ${error.message}`);
    }
  }
  return failures;
}
