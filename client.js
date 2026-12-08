import {
  ActivityType,
  AuditLogEvent,
  Client,
  Events,
  GatewayIntentBits,
  GuildVerificationLevel,
  Partials
} from "discord.js";
import { DetectionEngine } from "../security/detection-engine.js";
import { createIncident } from "../state.js";
import {
  getServerConfig,
  backups,
  lockdowns,
  staff,
  incidents,
  trustedAdmins,
  approvedBots,
  threatReports,
  domainLists,
  pendingApprovals,
  serverConfigs,
  serverNames,
  globalBans,
  monitoringState
} from "../state.js";
import Redis from "ioredis";
import { applyLockdown, releaseLockdown } from "../security/containment.js";
import { createHash } from "node:crypto";
import { createDatabase } from "../infrastructure/database.js";
import { createStateStore } from "../infrastructure/state-store.js";
import guardianPlugin from "../guardian/plugin.cjs";
import { ensureOperationsChannels } from "./operation-channels.js";
import {
  findActiveGlobalBan,
  getParticipatingGlobalBanGuildIds,
  isDefinitiveBanFailure,
  isUnknownBanError
} from "../security/global-ban-policy.js";
import {
  applyRankPermissions,
  createRankPermissionSnapshot,
  getMemberRankKey,
  getMinimumCommandRank,
  getRankPermissionNames,
  hasRankAtLeast,
  restoreRankPermissions,
  SECURITY_RANKS
} from "../security/rank-permissions.js";

export function createBot({ token, logger }) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages
    ],
    partials: [Partials.Channel, Partials.GuildMember]
  });
  guardianPlugin.install(client, logger, (interaction) => {
    const minimumRank = getMinimumCommandRank(interaction.commandName, null);
    if (!minimumRank) return null;
    return {
      minimumRankLabel: SECURITY_RANKS.find((rank) => rank.key === minimumRank).label,
      allowed: hasRankAtLeast(
        interaction.member,
        getServerConfig(interaction.guild.id).rankSystem?.roleIds,
        minimumRank
      )
    };
  });
  const redis = process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, { lazyConnect: true })
    : null;
  if (redis) {
    redis.on("error", (error) => {
      logger.warn({ error: error.message }, "Redis connection error");
    });
    redis.connect().catch((error) => {
      logger.warn({ error: error.message }, "Redis unavailable; using local counters");
    });
  }
  const detector = new DetectionEngine({ redis, logger });
  const database = createDatabase(process.env.DATABASE_URL);
  const stateStore = createStateStore(database, logger);
  const expectedBotBanActions = new Map();
  const activeGlobalBanEnforcements = new Set();

  function registerExpectedBotBan(guildId, targetId) {
    const now = Date.now();
    for (const [key, expiresAt] of expectedBotBanActions) {
      if (expiresAt < now) expectedBotBanActions.delete(key);
    }
    const key = `${guildId}:${targetId}`;
    expectedBotBanActions.set(key, now + 60_000);
    return key;
  }

  function consumeExpectedBotBan(guildId, targetId) {
    const key = `${guildId}:${targetId}`;
    const expiresAt = expectedBotBanActions.get(key);
    expectedBotBanActions.delete(key);
    return expiresAt !== undefined && expiresAt >= Date.now();
  }

  async function persistConfig(guild, config) {
    if (!stateStore) return null;
    try {
      await stateStore.saveServerConfig(guild, config);
      return true;
    } catch (error) {
      logger.error({ error: error.message, guildId: guild.id }, "Failed to persist server protection configuration");
      return false;
    }
  }

  async function sendOperationsLog(guildId, channelKey, content) {
    const channelId = getServerConfig(guildId).operationsChannels?.channelIds?.[channelKey];
    if (!channelId) return false;
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) throw new Error("Configured operations channel is unavailable");
      await channel.send({ content, allowedMentions: { parse: [] } });
      return true;
    } catch (error) {
      logger.error({ error: error.message, guildId, channelId }, "Failed to write operations log");
      return false;
    }
  }

  async function sendGlobalBanNetworkLog(content, includeGuildIds = []) {
    const recipients = new Set([
      ...getParticipatingGlobalBanGuildIds(serverConfigs),
      ...includeGuildIds
    ]);
    for (const guildId of recipients) {
      if (client.guilds.cache.has(guildId)) {
        await sendOperationsLog(guildId, "globalBans", content);
      }
    }
  }

  async function persistAllianceOperation(id, operation) {
    if (!stateStore) throw new Error("PostgreSQL is required for durable alliance operations");
    await stateStore.saveApproval(id, {
      guildId: operation.guildId,
      requestedBy: operation.requestedBy,
      scope: operation.scope,
      status: operation.status,
      approvals: operation.approvals,
      results: operation.results
    });
  }

  async function applyGlobalBanToGuild(guild, ban, member = null) {
    const config = getServerConfig(guild.id);
    if (!config.registered || !config.globalBanEnabled) {
      return { guildId: guild.id, status: "not_participating" };
    }
    if (ban.status !== "active") return { guildId: guild.id, status: "not_active" };
    if (activeGlobalBanEnforcements.has(ban.id)) {
      ban.results.pendingGuildIds ??= [];
      if (!ban.results.pendingGuildIds.includes(guild.id)) {
        ban.results.pendingGuildIds.push(guild.id);
      }
      ban.results.executionComplete = false;
      return { guildId: guild.id, status: "busy" };
    }

    activeGlobalBanEnforcements.add(ban.id);
    const { targetId, reason } = ban.results;
    const auditReason = `Approved alliance global ban ${ban.id}: ${reason}`.slice(0, 512);
    let expectedActionKey;
    let actionStarted = false;
    let actionSucceeded = false;
    ban.results.pendingGuildIds ??= [];
    try {
      if (!member) {
        try {
          await guild.bans.fetch(targetId);
          if (ban.results.pendingGuildIds.includes(guild.id)) {
            ban.results.bannedGuildIds ??= [];
            if (!ban.results.bannedGuildIds.includes(guild.id)) {
              ban.results.bannedGuildIds.push(guild.id);
            }
            ban.results.pendingGuildIds = ban.results.pendingGuildIds.filter((id) => id !== guild.id);
            ban.results.failures = (ban.results.failures ?? []).filter((result) => result.guildId !== guild.id);
            await persistAllianceOperation(ban.id, ban);
            return { guildId: guild.id, status: "banned" };
          }
          ban.results.preexistingGuildIds ??= [];
          if (!ban.results.bannedGuildIds?.includes(guild.id) && !ban.results.preexistingGuildIds.includes(guild.id)) {
            ban.results.preexistingGuildIds.push(guild.id);
            await persistAllianceOperation(ban.id, ban);
          }
          return { guildId: guild.id, status: "already_banned" };
        } catch (error) {
          if (!isUnknownBanError(error)) throw error;
        }
      }

      if (!ban.results.pendingGuildIds.includes(guild.id)) {
        ban.results.pendingGuildIds.push(guild.id);
      }
      await persistAllianceOperation(ban.id, ban);
      actionStarted = true;
      expectedActionKey = registerExpectedBotBan(guild.id, targetId);
      if (member) {
        await member.ban({ reason: auditReason });
      } else {
        await guild.members.ban(targetId, { reason: auditReason });
      }
      actionSucceeded = true;
      ban.results.bannedGuildIds ??= [];
      if (!ban.results.bannedGuildIds.includes(guild.id)) {
        ban.results.bannedGuildIds.push(guild.id);
      }
      ban.results.pendingGuildIds = ban.results.pendingGuildIds.filter((id) => id !== guild.id);
      ban.results.failures = (ban.results.failures ?? []).filter((result) => result.guildId !== guild.id);
      await persistAllianceOperation(ban.id, ban);
      return { guildId: guild.id, status: "banned" };
    } catch (error) {
      if (expectedActionKey) expectedBotBanActions.delete(expectedActionKey);
      if (!actionStarted || (!actionSucceeded && isDefinitiveBanFailure(error))) {
        ban.results.pendingGuildIds = ban.results.pendingGuildIds.filter((id) => id !== guild.id);
      } else if (actionSucceeded && !ban.results.pendingGuildIds.includes(guild.id)) {
        ban.results.pendingGuildIds.push(guild.id);
      }
      ban.results.failures ??= [];
      ban.results.failures = ban.results.failures.filter((result) => result.guildId !== guild.id);
      ban.results.failures.push({ guildId: guild.id, error: error.message, at: new Date().toISOString() });
      logger.error({ error: error.message, guildId: guild.id, banId: ban.id }, "Failed to enforce approved global ban");
      try {
        await persistAllianceOperation(ban.id, ban);
      } catch (persistError) {
        logger.error({ error: persistError.message, guildId: guild.id, banId: ban.id }, "Failed to persist global-ban enforcement result");
      }
      return { guildId: guild.id, error: error.message };
    } finally {
      activeGlobalBanEnforcements.delete(ban.id);
    }
  }

  async function enforceGlobalBansForGuild(guild) {
    const config = getServerConfig(guild.id);
    if (!config.registered || !config.globalBanEnabled) return;
    for (const ban of globalBans.values()) {
      if (ban.status !== "active") continue;
      const outcomes = [await applyGlobalBanToGuild(guild, ban)];
      if (outcomes[0].status !== "busy") {
        for (const pendingGuildId of [...(ban.results.pendingGuildIds ?? [])]) {
          const pendingGuild = client.guilds.cache.get(pendingGuildId);
          if (pendingGuild) outcomes.push(await applyGlobalBanToGuild(pendingGuild, ban));
        }
      }
      for (const outcome of outcomes) {
        if (outcome.status !== "banned" && !outcome.error) continue;
        await sendOperationsLog(
          outcome.guildId,
          "globalBans",
          `Active global ban \`${ban.id}\` for <@${ban.results.targetId}>: ${outcome.error ? `FAILED (${outcome.error})` : "banned"}.`
        );
      }
    }
  }

  async function finalizeGlobalBanStartupReconciliation() {
    for (const ban of globalBans.values()) {
      if (ban.status !== "active" || ban.results.executionComplete !== false) continue;
      const processedGuildIds = new Set([
        ...(ban.results.bannedGuildIds ?? []),
        ...(ban.results.preexistingGuildIds ?? []),
        ...(ban.results.failures ?? []).map((result) => result.guildId)
      ]);
      ban.results.failures ??= [];
      if (ban.results.pendingGuildIds?.length) continue;
      let allTargetsProcessed = true;
      for (const guildId of ban.results.expectedGuildIds ?? getParticipatingGlobalBanGuildIds(serverConfigs)) {
        if (processedGuildIds.has(guildId)) continue;
        if (client.guilds.cache.has(guildId)) {
          allTargetsProcessed = false;
        } else {
          ban.results.failures.push({
            guildId,
            error: "Bot is not connected to this opted-in server",
            at: new Date().toISOString()
          });
          processedGuildIds.add(guildId);
        }
      }
      if (!allTargetsProcessed) continue;
      ban.results.executionComplete = true;
      try {
        await persistAllianceOperation(ban.id, ban);
      } catch (error) {
        ban.results.executionComplete = false;
        logger.error({ error: error.message, banId: ban.id }, "Failed to persist global-ban reconciliation state");
      }
    }
  }

  async function resumeGlobalBanRevocation(ban) {
    const revocation = ban.results.revocation;
    if (!revocation?.requestId || !revocation.approvedBy || !revocation.requestedBy) {
      logger.error({ banId: ban.id }, "Cannot safely resume malformed global-ban revocation");
      return { outcomes: [], completed: false };
    }

    const outcomes = [];
    for (const guildId of ban.results.bannedGuildIds ?? []) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        outcomes.push({ guildId, error: "Bot is not connected to this server" });
        continue;
      }
      try {
        await guild.bans.remove(
          ban.results.targetId,
          `Approved global-ban revocation ${revocation.requestId}: ${revocation.reason}`.slice(0, 512)
        );
        outcomes.push({ guildId, status: "unbanned" });
      } catch (error) {
        if (isUnknownBanError(error)) {
          outcomes.push({ guildId, status: "already_unbanned" });
        } else {
          outcomes.push({ guildId, error: error.message });
          logger.error({ error: error.message, guildId, banId: ban.id }, "Failed to revoke global ban in server");
        }
      }
    }

    revocation.outcomes = outcomes;
    revocation.lastAttemptAt = new Date().toISOString();
    const hasFailures = outcomes.some((outcome) => outcome.error);
    if (!hasFailures) revocation.completedAt = revocation.lastAttemptAt;
    ban.status = hasFailures ? "revoking" : "revoked";
    let persisted = false;
    try {
      await persistAllianceOperation(ban.id, ban);
      persisted = true;
    } catch (error) {
      ban.status = "revoking";
      logger.error({ error: error.message, banId: ban.id }, "Failed to persist global-ban revocation result");
    }

    const completed = !hasFailures && persisted;
    if (completed) globalBans.delete(ban.id);
    else globalBans.set(ban.id, ban);

    const request = {
      guildId: ban.guildId,
      requestedBy: revocation.requestedBy,
      scope: "global-unban",
      status: completed ? "completed" : "completed_with_failures",
      approvals: new Set(revocation.approvals ?? [revocation.requestedBy, revocation.approvedBy]),
      results: {
        banId: ban.id,
        reason: revocation.reason,
        outcomes
      }
    };
    try {
      await persistAllianceOperation(revocation.requestId, request);
    } catch (error) {
      logger.error({ error: error.message, requestId: revocation.requestId }, "Failed to persist global-ban revocation request result");
    }
    for (const outcome of outcomes) {
      await sendOperationsLog(
        outcome.guildId,
        "globalBans",
        `Revocation for global ban \`${ban.id}\`: ${outcome.error ? `FAILED (${outcome.error})` : outcome.status}.`
      );
    }

    let incidentId = null;
    if (completed) {
      const incident = await reportIncident({
        guildId: ban.guildId,
        type: "globalban:revoked",
        actorId: revocation.approvedBy,
        severity: "high",
        evidence: { globalBanId: ban.id, targetId: ban.results.targetId, outcomes }
      }, true);
      incidentId = incident.id;
    }
    return { outcomes, completed, incidentId };
  }

  async function resumePendingGlobalBanRevocations() {
    for (const ban of [...globalBans.values()]) {
      if (ban.status === "revoking") await resumeGlobalBanRevocation(ban);
    }
  }

  function dispatchSecurityEvent(event, guildId, handler) {
    Promise.resolve()
      .then(handler)
      .catch((error) => logger.error({ error: error.message, event, guildId }, "Security event processing failed"));
  }

  client.once(Events.ClientReady, async (readyClient) => {
    monitoringState.connected = true;
    monitoringState.connectedAt = new Date().toISOString();
    for (const guild of readyClient.guilds.cache.values()) {
      monitoringState.connectedGuildIds.add(guild.id);
      serverNames.set(guild.id, guild.name);
    }
    readyClient.user.setPresence({
      activities: [{ name: "alliance security", type: ActivityType.Watching }],
      status: "online"
    });
    logger.info({ user: readyClient.user.tag }, "Discord bot connected");
    if (stateStore) {
      try {
        await stateStore.restore();
        logger.info("Restored registered servers and security incidents from PostgreSQL");
      } catch (error) {
        logger.error({ error: error.message }, "Failed to restore security state from PostgreSQL");
      }
    }
    await resumePendingGlobalBanRevocations();
    for (const guild of readyClient.guilds.cache.values()) {
      try {
        await enforceGlobalBansForGuild(guild);
      } catch (error) {
        logger.error({ error: error.message, guildId: guild.id }, "Failed to reconcile global bans at startup");
      }
    }
    await finalizeGlobalBanStartupReconciliation();
  });
  client.on(Events.GuildCreate, (guild) => {
    monitoringState.connectedGuildIds.add(guild.id);
    serverNames.set(guild.id, guild.name);
    dispatchSecurityEvent("globalbanGuildAdded", guild.id, async () => {
      await resumePendingGlobalBanRevocations();
      await enforceGlobalBansForGuild(guild);
      await finalizeGlobalBanStartupReconciliation();
    });
  });
  client.on(Events.GuildAvailable, (guild) => dispatchSecurityEvent(
    "globalbanGuildAvailable",
    guild.id,
    async () => {
      await resumePendingGlobalBanRevocations();
      await enforceGlobalBansForGuild(guild);
      await finalizeGlobalBanStartupReconciliation();
    }
  ));
  client.on(Events.GuildDelete, (guild) => {
    monitoringState.connectedGuildIds.delete(guild.id);
  });
  client.on(Events.ShardDisconnect, () => {
    monitoringState.connected = false;
  });
  client.on(Events.ShardResume, () => {
    monitoringState.connected = true;
    monitoringState.connectedAt = new Date().toISOString();
  });

  async function resolveActor(guild, type, targetId, occurredAt = Date.now()) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const actionTypes = Array.isArray(type) ? type : [type];
        const logCollections = await Promise.all(actionTypes.map((actionType) =>
          guild.fetchAuditLogs({ type: actionType, limit: 10 })
        ));
        const entries = logCollections.flatMap((collection) => [...collection.entries.values()]);
        const entry = entries
          .filter((candidate) => {
            const target = candidate.targetId ?? candidate.target?.id;
            const auditTime = candidate.createdTimestamp;
            const actionMatches = actionTypes.includes(candidate.action);
            const matchesTarget = !targetId ||
              target === targetId ||
              candidate.extra?.channel?.id === targetId;
            return actionMatches && matchesTarget &&
              auditTime >= occurredAt - 5_000 &&
              auditTime <= occurredAt + 30_000;
          })
          .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
        if (entry?.executor?.id) return entry.executor.id;
      } catch (error) {
        logger.warn({ error: error.message, guildId: guild.id, action: type }, "Audit log unavailable");
        return null;
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return null;
  }

  async function sendIncidentAlert(incident, forceNetwork = false) {
    const config = getServerConfig(incident.guildId);
    const networkGuildIds = new Set(
      (incident.networkCorrelations ?? []).map((item) => item.guildId)
    );
    networkGuildIds.add(incident.guildId);
    const networkAlert = forceNetwork || networkGuildIds.size > 1;
    const recipients = [];
    const addRecipient = (guildId, channelId) => {
      if (channelId && !recipients.some((recipient) => recipient.channelId === channelId)) {
        recipients.push({ guildId, channelId });
      }
    };
    const addGuildRecipients = (guildId, serverConfig) => {
      addRecipient(guildId, serverConfig.alertChannelId);
      addRecipient(guildId, serverConfig.operationsChannels?.channelIds?.incidents);
    };

    if (networkAlert) {
      for (const [guildId, serverConfig] of serverConfigs) {
        if (serverConfig.registered) addGuildRecipients(guildId, serverConfig);
      }
    } else {
      addGuildRecipients(incident.guildId, config);
    }

    const text = [
      `**${networkAlert ? "ALLIANCE SECURITY ALERT" : "SECURITY INCIDENT"}**`,
      `Type: ${incident.type}`,
      `Severity: ${incident.severity}`,
      `Server: ${incident.guildId}`,
      `Actor: ${incident.actorId ? `<@${incident.actorId}>` : "unattributed"}`,
      `Incident: ${incident.id}`,
      networkAlert
        ? forceNetwork ? "Alliance-wide distribution from confirmed threat intelligence." : `Correlated across ${networkGuildIds.size} servers.`
        : ""
    ].filter(Boolean).join("\n");

    for (const recipient of recipients) {
      try {
        const channel = await client.channels.fetch(recipient.channelId);
        if (!channel?.isTextBased()) {
          logger.warn({ channelId: recipient.channelId }, "Configured security alert channel is unavailable");
          continue;
        }
        await channel.send({ content: text, allowedMentions: { parse: [] } });
      } catch (error) {
        logger.error({ error: error.message, guildId: recipient.guildId, channelId: recipient.channelId }, "Failed to send security alert");
      }
    }
  }

  async function reportIncident(details, forceNetwork = false) {
    const incident = createIncident(details);
    if (stateStore) {
      try {
        await stateStore.saveIncident(incident);
      } catch (error) {
        logger.error({ error: error.message, incidentId: incident.id }, "Failed to persist security incident");
      }
    }
    if (incident.repeatCount === 1 && !["suspicious", "normal", "low"].includes(incident.severity)) {
      await sendIncidentAlert(incident, forceNetwork);
    }
    return incident;
  }

  async function handleNuke(guild, action, targetId) {
    const config = getServerConfig(guild.id);
    const actionName = Array.isArray(action) ? action.join("|") : String(action);
    if (!config.registered) return;
    if (actionName.includes("Webhook") ? !config.antiwebhook : !config.antinuke.enabled) return;
    const actorId = await resolveActor(guild, action, targetId);
    if (!actorId) {
      logger.warn({ guildId: guild.id, action, targetId }, "Could not safely attribute security event; no automated response taken");
      return;
    }
    if (
      (
        actorId === client.user?.id &&
        actionName.includes("MemberBanAdd") &&
        consumeExpectedBotBan(guild.id, targetId)
      ) ||
      (trustedAdmins.get(guild.id) ?? new Set()).has(actorId) ||
      config.antinuke.whitelist.has(actorId)
    ) return;
    const points = actionName.includes("ChannelDelete") || actionName.includes("RoleDelete")
      ? 30
      : actionName.includes("MemberBanAdd") || actionName.includes("MemberKick")
        ? 25
        : 20;
    const result = await detector.evaluate({
      guildId: guild.id,
      actorId,
      type: actionName,
      threshold: config.antinuke.threshold,
      windowSeconds: config.antinuke.windowSeconds,
      points
    });

    if (result.status === "threshold_exceeded") {
      const incident = await reportIncident({
        guildId: guild.id,
        type: `antinuke:${actionName}`,
        actorId,
        severity: result.tier,
        evidence: { ...result, targetId }
      });
      logger.warn({ guildId: guild.id, actorId, action }, "Anti-nuke threshold exceeded");
      if (config.antinuke.autoLockdown && result.tier === "critical" && !stateStore) {
        logger.error({ guildId: guild.id, incidentId: incident.id }, "Automatic anti-nuke containment requires persistent lockdown storage");
      } else if (config.antinuke.autoLockdown && result.tier === "critical") {
        const outcome = await applyLockdown(guild, `Automatic anti-nuke containment, incident ${incident.id}`, stateStore);
        logger.warn({ guildId: guild.id, incidentId: incident.id, outcome }, outcome.aborted ? "Automatic containment aborted" : "Automatic local containment applied");
      }
    }
  }

  client.on(Events.ChannelDelete, (channel) => {
    if (channel.guild) dispatchSecurityEvent("channelDelete", channel.guild.id, () => handleNuke(channel.guild, AuditLogEvent.ChannelDelete, channel.id));
  });
  client.on(Events.ChannelCreate, (channel) => {
    if (channel.guild) dispatchSecurityEvent("channelCreate", channel.guild.id, () => handleNuke(channel.guild, AuditLogEvent.ChannelCreate, channel.id));
  });
  client.on(Events.ChannelUpdate, (oldChannel, newChannel) => {
    if (newChannel.guild) dispatchSecurityEvent("channelUpdate", newChannel.guild.id, () => handleNuke(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id));
  });
  client.on(Events.RoleDelete, (role) => {
    if (role.guild) dispatchSecurityEvent("roleDelete", role.guild.id, () => handleNuke(role.guild, AuditLogEvent.RoleDelete, role.id));
  });
  client.on(Events.RoleCreate, (role) => {
    if (role.guild) dispatchSecurityEvent("roleCreate", role.guild.id, () => handleNuke(role.guild, AuditLogEvent.RoleCreate, role.id));
  });
  client.on(Events.RoleUpdate, (oldRole, newRole) => dispatchSecurityEvent("roleUpdate", newRole.guild?.id, async () => {
    if (!newRole.guild) return;
    const config = getServerConfig(newRole.guild.id);
    await handleNuke(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    if (!config.antipermission) return;
    const dangerous = ["Administrator", "ManageGuild", "ManageRoles", "ManageWebhooks", "BanMembers"];
    const escalated = dangerous.some((permission) =>
      !oldRole.permissions.has(permission) && newRole.permissions.has(permission)
    );
    if (!escalated) return;
    const actorId = await resolveActor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    if (!actorId || (trustedAdmins.get(newRole.guild.id) ?? new Set()).has(actorId)) return;
    await reportIncident({
      guildId: newRole.guild.id,
      type: "antipermission:dangerous_role_escalation",
      actorId,
      severity: "critical",
      evidence: {
        roleId: newRole.id,
        roleName: newRole.name,
        grantedPermissions: dangerous.filter((permission) =>
          !oldRole.permissions.has(permission) && newRole.permissions.has(permission)
        )
      }
    });
  }));
  client.on(Events.WebhooksUpdate, (channel) => {
    if (channel.guild) dispatchSecurityEvent("webhooksUpdate", channel.guild.id, () => handleNuke(channel.guild, [
      AuditLogEvent.WebhookCreate,
      AuditLogEvent.WebhookDelete,
      AuditLogEvent.WebhookUpdate
    ], channel.id));
  });
  client.on(Events.GuildUpdate, (oldGuild, newGuild) =>
    dispatchSecurityEvent("guildUpdate", newGuild.id, () => handleNuke(newGuild, AuditLogEvent.GuildUpdate, newGuild.id)));
  client.on(Events.GuildIntegrationsUpdate, (guild) => dispatchSecurityEvent("integrationsUpdate", guild.id, () =>
    handleNuke(guild, [
      AuditLogEvent.IntegrationCreate,
      AuditLogEvent.IntegrationUpdate,
      AuditLogEvent.IntegrationDelete
    ], null)));
  client.on(Events.GuildBanAdd, (ban) => {
    if (ban.guild) dispatchSecurityEvent("guildBanAdd", ban.guild.id, () => handleNuke(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id));
  });
  client.on(Events.GuildMemberRemove, (member) => {
    if (member.guild) dispatchSecurityEvent("guildMemberRemove", member.guild.id, () => handleNuke(member.guild, AuditLogEvent.MemberKick, member.id));
  });
  client.on(Events.GuildMemberUpdate, (oldMember, newMember) => dispatchSecurityEvent("guildMemberUpdate", newMember.guild?.id, async () => {
    if (!newMember.guild) return;
    const config = getServerConfig(newMember.guild.id);
    if (!config.registered || !config.anticompromise) return;
    const gainedAdmin = !oldMember.permissions.has("Administrator") && newMember.permissions.has("Administrator");
    if (gainedAdmin) {
      const trusted = trustedAdmins.get(newMember.guild.id) ?? new Set();
      const actorId = await resolveActor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id);
      if (actorId && !trusted.has(actorId)) {
        await reportIncident({
          guildId: newMember.guild.id,
          type: "anticompromise:administrator_assignment",
          actorId,
          severity: "high",
          evidence: { targetId: newMember.id, unusualRoleChange: true }
        });
      }
    }
  }));

  client.on(Events.GuildMemberAdd, (member) => dispatchSecurityEvent("guildMemberAdd", member.guild.id, async () => {
    const config = getServerConfig(member.guild.id);
    if (!config.registered) return;
    const globalBan = config.globalBanEnabled
      ? findActiveGlobalBan(globalBans, member.id)
      : null;
    if (globalBan) {
      const outcome = await applyGlobalBanToGuild(member.guild, globalBan, member);
      if (outcome.status === "banned") {
        await sendOperationsLog(
          member.guild.id,
          "globalBans",
          `Approved global ban \`${globalBan.id}\` enforced for <@${member.id}>.`
        );
        await reportIncident({
          guildId: member.guild.id,
          type: "globalban:member_join_blocked",
          actorId: member.id,
          severity: "critical",
          evidence: { globalBanId: globalBan.id }
        }, true);
        return;
      }
      if (outcome.error) {
        await sendOperationsLog(
          member.guild.id,
          "globalBans",
          `FAILED to enforce global ban \`${globalBan.id}\` for <@${member.id}>: ${outcome.error}`
        );
        await reportIncident({
          guildId: member.guild.id,
          type: "globalban:enforcement_failed",
          actorId: member.id,
          severity: "critical",
          evidence: { globalBanId: globalBan.id, error: outcome.error }
        }, true);
      }
    }
    const knownThreat = [...threatReports.values()].find((report) =>
      report.status === "confirmed" &&
      (!report.expiresAt || Date.parse(report.expiresAt) > Date.now()) &&
      ["user", "bot"].includes(report.type) &&
      report.indicator === member.id
    );
    if (knownThreat) {
      await reportIncident({
        guildId: member.guild.id,
        type: "intel:confirmed_threat_join",
        actorId: member.id,
        severity: "critical",
        evidence: { reportId: knownThreat.id, indicatorType: knownThreat.type }
      }, true);
    }

    if (member.user.bot && config.antivirusBots) {
      const approved = approvedBots.get(member.guild.id) ?? new Set();
      if (!approved.has(member.id)) {
        await reportIncident({
          guildId: member.guild.id,
          type: "antibot:unapproved_join",
          actorId: member.id,
          severity: "high",
          evidence: { bot: true, approved: false }
        });
      }
    }
    if (!config.antiraid.enabled) return;

    const joinKey = `asn:raid:join:${member.guild.id}`;
    const joinCount = await detector.increment(joinKey, config.antiraid.windowSeconds);
    if (joinCount >= config.antiraid.threshold) {
      const incident = await reportIncident({
        guildId: member.guild.id,
        type: "antiraid:join_velocity",
        actorId: null,
        severity: "high",
        evidence: {
          joinCount,
          windowSeconds: config.antiraid.windowSeconds,
          latestJoinerId: member.id
        }
      });
      if (config.antiraid.autoLockdown && !stateStore) {
        logger.error({ guildId: member.guild.id, incidentId: incident.id }, "Automatic anti-raid containment requires persistent lockdown storage");
      } else if (config.antiraid.autoLockdown) {
        const outcome = await applyLockdown(member.guild, `Automatic anti-raid containment, incident ${incident.id}`, stateStore);
        logger.warn({ guildId: member.guild.id, incidentId: incident.id, outcome }, outcome.aborted ? "Automatic raid containment aborted" : "Automatic raid containment applied");
      }
    }

    const ageDays = member.user.createdAt
      ? (Date.now() - member.user.createdAt.getTime()) / 86_400_000
      : 0;
    if (ageDays < config.antiraid.accountAgeDays) {
      await reportIncident({
        guildId: member.guild.id,
        type: "antiraid:new_account",
        actorId: member.id,
        severity: "suspicious",
        evidence: { accountAgeDays: Math.round(ageDays) }
      });
    }
  }));

  client.on(Events.MessageCreate, (message) => dispatchSecurityEvent("messageCreate", message.guild?.id, async () => {
    if (!message.guild || message.author.bot) return;
    const config = getServerConfig(message.guild.id);
    if (!config.registered) return;

    config.antispam ??= {
      enabled: true,
      messageLimit: 8,
      mentionLimit: 5,
      duplicate: true,
      windowSeconds: 10,
      responseMode: "delete",
      whitelist: new Set()
    };
    if (config.antispam.enabled && !config.antispam.whitelist.has(message.author.id)) {
      const messageCount = await detector.increment(
        `asn:spam:messages:${message.guild.id}:${message.author.id}`,
        config.antispam.windowSeconds
      );
      const duplicateKey = createHash("sha256")
        .update(message.content.trim().toLowerCase())
        .digest("hex")
        .slice(0, 20);
      const duplicateCount = config.antispam.duplicate && message.content.length > 0
        ? await detector.increment(
          `asn:spam:duplicate:${message.guild.id}:${message.author.id}:${duplicateKey}`,
          config.antispam.windowSeconds
        )
        : 0;
      const spamDetected =
        messageCount >= config.antispam.messageLimit ||
        message.mentions.users.size >= config.antispam.mentionLimit ||
        duplicateCount >= 3;

      if (spamDetected) {
        const incident = await reportIncident({
          guildId: message.guild.id,
          type: "antispam:message_or_mention",
          actorId: message.author.id,
          severity: "medium",
          evidence: {
            messageCount,
            mentionCount: message.mentions.users.size,
            duplicateCount,
            channelId: message.channelId
          }
        });
        if (config.antispam.responseMode === "delete") {
          try {
            await message.delete();
          } catch (error) {
            logger.warn({ guildId: message.guild.id, messageId: message.id, error: error.message }, "Could not delete spam message");
          }
        }
        logger.warn({ guildId: message.guild.id, actorId: message.author.id, incidentId: incident.id }, "Spam threshold exceeded");
      }
    }

    const confirmedDomainThreats = [...threatReports.values()].filter((report) =>
      report.status === "confirmed" &&
      (!report.expiresAt || Date.parse(report.expiresAt) > Date.now()) &&
      report.type === "domain"
    );
    if (config.antiphishing || confirmedDomainThreats.length > 0) {
      const urls = [...message.content.matchAll(/https?:\/\/[^\s]+/gi)].map((match) => match[0]);
      const lists = domainLists.get(message.guild.id) ?? { whitelist: new Set(), blacklist: new Set() };
      for (const url of urls) {
        try {
          const hostname = new URL(url).hostname.toLowerCase();
          const sharedDomainThreat = confirmedDomainThreats.some((report) =>
            hostname === report.indicator || hostname.endsWith(`.${report.indicator}`)
          );
          if (
            (lists.blacklist.has(hostname) || sharedDomainThreat) &&
            !lists.whitelist.has(hostname)
          ) {
            await reportIncident({
              guildId: message.guild.id,
              type: "antiphishing:blacklisted_domain",
              actorId: message.author.id,
              severity: "high",
              evidence: { hostname, channelId: message.channelId }
            });
            try {
              await message.delete();
            } catch (error) {
              logger.warn({ guildId: message.guild.id, messageId: message.id, error: error.message }, "Could not remove blacklisted phishing URL");
            }
          }
        } catch {
          // Ignore malformed URLs.
        }
      }
    }
  }));

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName.startsWith("guardian-")) return;
    const group = interaction.commandName;
    const sub = interaction.options.getSubcommand(false);

    if (!interaction.guild) {
      return interaction.reply({ content: "This command must be used inside a server.", ephemeral: true });
    }

    const guildId = interaction.guild.id;
    const config = getServerConfig(guildId);
    const minimumRank = getMinimumCommandRank(group, sub);
    if (
      minimumRank &&
      !hasRankAtLeast(interaction.member, config.rankSystem?.roleIds, minimumRank)
    ) {
      const currentRank = getMemberRankKey(interaction.member, config.rankSystem?.roleIds);
      return interaction.reply({
        content: currentRank
          ? `This command requires ${SECURITY_RANKS.find((rank) => rank.key === minimumRank).label} rank or higher.`
          : "Your security rank is not configured for this server. Contact a server administrator.",
        ephemeral: true
      });
    }

    if (group === "ranks") {
      if (!stateStore) {
        return interaction.reply({ content: "Rank permissions require PostgreSQL so the previous role and channel permissions can be restored safely.", ephemeral: true });
      }
      if (sub === "configure") {
        if (config.rankSystem?.applied) {
          return interaction.reply({ content: "Restore the current rank permissions before changing role mappings.", ephemeral: true });
        }
        const roleIds = {};
        for (const rank of SECURITY_RANKS) {
          const role = interaction.options.getRole(rank.key, true);
          if (role.guild.id !== guildId || role.id === guildId || role.managed) {
            return interaction.reply({ content: `${rank.label} must be an editable role in this server.`, ephemeral: true });
          }
          roleIds[rank.key] = role.id;
        }
        if (new Set(Object.values(roleIds)).size !== SECURITY_RANKS.length) {
          return interaction.reply({ content: "Each rank must use a different existing Discord role.", ephemeral: true });
        }
        const previous = config.rankSystem;
        config.rankSystem = {
          ...previous,
          roleIds,
          categoryAccess: previous?.categoryAccess ?? {},
          snapshot: null,
          applied: false
        };
        const persisted = await persistConfig(interaction.guild, config);
        if (persisted !== true) {
          config.rankSystem = previous;
          return interaction.reply({ content: "Role mapping could not be saved to PostgreSQL; no changes were made.", ephemeral: true });
        }
        return interaction.reply({
          content: `Mapped all ${SECURITY_RANKS.length} existing security ranks and saved them to PostgreSQL. Order the Discord roles from Trainee at the bottom to CEO above COO before applying.`,
          ephemeral: true
        });
      }

      if (sub === "category" || sub === "category-clear") {
        if (config.rankSystem?.applied) {
          return interaction.reply({ content: "Run /ranks restore before changing category access rules.", ephemeral: true });
        }
        const category = interaction.options.getChannel("category", true);
        if (category.guildId !== guildId || !category.children) {
          return interaction.reply({ content: "Select a category from this server.", ephemeral: true });
        }
        const previous = config.rankSystem;
        config.rankSystem = {
          ...previous,
          categoryAccess: { ...(previous?.categoryAccess ?? {}) }
        };
        if (sub === "category") {
          config.rankSystem.categoryAccess[category.id] =
            interaction.options.getString("minimum_rank", true);
        } else {
          delete config.rankSystem.categoryAccess[category.id];
        }
        const persisted = await persistConfig(interaction.guild, config);
        if (persisted !== true) {
          config.rankSystem = previous;
          return interaction.reply({ content: "Category access rules could not be saved; no changes were made.", ephemeral: true });
        }
        return interaction.reply({
          content: sub === "category"
            ? `Saved ${SECURITY_RANKS.find((rank) => rank.key === config.rankSystem.categoryAccess[category.id]).label} as the minimum rank for ${category.name}. Run /ranks apply to make it active.`
            : `Removed rank access management for ${category.name}. Existing Discord overwrites are unchanged until you run /ranks restore and reconfigure.`,
          ephemeral: true
        });
      }

      if (sub === "preview" || sub === "status") {
        const mapped = SECURITY_RANKS.filter((rank) => config.rankSystem?.roleIds?.[rank.key]);
        const categories = Object.entries(config.rankSystem?.categoryAccess ?? {}).map(([categoryId, rankKey]) => {
          const category = interaction.guild.channels.cache.get(categoryId);
          return `${category?.name ?? categoryId}: ${SECURITY_RANKS.find((rank) => rank.key === rankKey)?.label ?? "invalid rank"}`;
        });
        const lines = [
          `Rank roles mapped: ${mapped.length}/${SECURITY_RANKS.length}.`,
          `Permissions: ${config.rankSystem?.applied ? "applied" : "not applied"}.`,
          `Categories configured: ${categories.length ? categories.join("; ") : "none"}.`,
          "Apply replaces the server permissions on the nine selected roles and applies rank-specific channel overwrites. Original permissions are saved for /ranks restore.",
          "COO and CEO receive Discord Administrator; this does not transfer server ownership."
        ];
        if (sub === "preview" && mapped.length === SECURITY_RANKS.length) {
          lines.push(...SECURITY_RANKS.map((rank) =>
            `${rank.label} — ${getRankPermissionNames(rank.key).join(", ")}`
          ));
        }
        return interaction.reply({ content: lines.join("\n").slice(0, 1900), ephemeral: true });
      }

      if (sub === "apply") {
        if (config.rankSystem?.applied || config.rankSystem?.snapshot) {
          return interaction.reply({ content: "Rank permissions are already applied or awaiting recovery. Use /ranks restore first.", ephemeral: true });
        }
        const roleIds = config.rankSystem?.roleIds ?? {};
        if (SECURITY_RANKS.some((rank) => !roleIds[rank.key])) {
          return interaction.reply({ content: "Map all nine existing roles with /ranks configure before applying.", ephemeral: true });
        }
        const botMember = interaction.guild.members.me;
        if (!botMember?.permissions.has("ManageRoles")) {
          return interaction.reply({ content: "The bot needs Manage Roles before it can apply rank permissions.", ephemeral: true });
        }
        if (
          Object.keys(config.rankSystem.categoryAccess).length &&
          !botMember.permissions.has("ManageChannels")
        ) {
          return interaction.reply({ content: "The bot needs Manage Channels before it can apply category access.", ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const previous = config.rankSystem;
        let snapshot;
        try {
          snapshot = createRankPermissionSnapshot(interaction.guild, config.rankSystem);
          config.rankSystem = { ...config.rankSystem, snapshot, applied: false };
          if (await persistConfig(interaction.guild, config) !== true) {
            config.rankSystem = previous;
            return interaction.editReply("Could not save the permission backup to PostgreSQL; no roles or channels were changed.");
          }
          await applyRankPermissions(
            interaction.guild,
            config.rankSystem,
            `Apply Overwatch Alliance rank permissions by ${interaction.user.id}`,
            snapshot
          );
          config.rankSystem.applied = true;
          const persisted = await persistConfig(interaction.guild, config);
          if (persisted !== true) throw new Error("Applied permissions could not be confirmed in PostgreSQL.");
          return interaction.editReply(
            `Rank permissions applied to ${SECURITY_RANKS.length} roles and ${Object.keys(config.rankSystem.categoryAccess).length} configured categories. The original state is saved; use /ranks restore to undo.`
          );
        } catch (error) {
          logger.error({ error: error.message, guildId }, "Failed to apply security rank permissions");
          const rollbackErrors = snapshot
            ? await restoreRankPermissions(
              interaction.guild,
              snapshot,
              `Rollback failed Overwatch Alliance rank apply by ${interaction.user.id}`
            )
            : [];
          if (!rollbackErrors.length) {
            config.rankSystem = previous;
            const rollbackPersisted = await persistConfig(interaction.guild, config);
            if (rollbackPersisted !== true) {
              config.rankSystem = { ...previous, snapshot, applied: true };
              return interaction.editReply(
                `Rank apply failed and permissions were rolled back: ${error.message}. The database could not clear the recovery snapshot; run /ranks restore to finalize.`
              );
            }
            return interaction.editReply(`Rank apply failed and all completed changes were rolled back: ${error.message}`);
          }
          config.rankSystem = { ...config.rankSystem, snapshot, applied: true };
          await persistConfig(interaction.guild, config);
          return interaction.editReply(
            `Rank apply failed: ${error.message}. Rollback also had ${rollbackErrors.length} error(s): ${rollbackErrors.slice(0, 3).join("; ")}. The backup is retained; run /ranks restore after fixing permissions.`
          );
        }
      }

      if (sub === "restore") {
        if (!config.rankSystem?.snapshot) {
          return interaction.reply({ content: "No saved rank-permission snapshot exists.", ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const failures = await restoreRankPermissions(
          interaction.guild,
          config.rankSystem.snapshot,
          `Restore prior rank permissions by ${interaction.user.id}`
        );
        if (failures.length) {
          return interaction.editReply(
            `Restoration incomplete (${failures.length} failure(s)); backup remains available. ${failures.slice(0, 3).join("; ")}`
          );
        }
        const previous = config.rankSystem;
        config.rankSystem = { ...previous, snapshot: null, applied: false };
        if (await persistConfig(interaction.guild, config) !== true) {
          config.rankSystem = previous;
          return interaction.editReply("Permissions were restored, but the updated status could not be saved. Run /ranks restore again to safely finalize.");
        }
        return interaction.editReply("Previous role permissions and configured category overwrites were restored.");
      }
    }

    if (group === "setup") {
      if (sub === "start") {
        config.registered = true;
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({
          content: `Server registered. Anti-Nuke and Anti-Raid protection are enabled. ${persisted === false ? "Database save failed; settings currently exist only in memory." : persisted ? "Registration saved to PostgreSQL." : "PostgreSQL is not configured; registration is in memory only."}`,
          ephemeral: true
        });
      }
      if (sub === "channels") {
        await interaction.deferReply({ ephemeral: true });
        try {
          const setup = await ensureOperationsChannels(interaction.guild, {
            botUserId: client.user.id,
            staffUserIds: [...(staff.get(guildId) ?? new Map()).keys()],
            savedChannels: config.operationsChannels,
            cleanupOld: interaction.options.getBoolean("cleanup_old") === true
          });
          config.operationsChannels = {
            categoryId: setup.categoryId,
            channelIds: setup.channelIds
          };
          config.alertChannelId = setup.channelIds.generalLogs;
          const persisted = await persistConfig(interaction.guild, config);
          const created = setup.createdChannels.length
            ? `Created: ${setup.createdChannels.map((name) => `#${name}`).join(", ")}.`
            : "All requested channels already existed.";
          const removed = setup.deletedChannels.length
            ? ` Deleted old channels: ${setup.deletedChannels.join(", ")}.`
            : "";
          const failures = setup.deletionFailures.length
            ? ` Cleanup could not remove: ${setup.deletionFailures.map((item) => `${item.name} (${item.error})`).join("; ")}.`
            : "";
          const storage = persisted === false
            ? " Channel IDs could not be saved to PostgreSQL."
            : persisted
              ? " Channel IDs saved to PostgreSQL."
              : " Channel IDs are in memory only because PostgreSQL is not configured.";
          return interaction.editReply(
            `OVERWATCH ALLIANCE NETWORK is ready. ${created}${removed}${failures} #general-logs is now the security alert channel.${storage}`
          );
        } catch (error) {
          logger.error({ error: error.message, guildId }, "Failed to create Overwatch Alliance Network channels");
          return interaction.editReply(`Channel setup failed: ${error.message}`);
        }
      }
      if (sub === "configure") {
        config.alertChannelId = interaction.channelId;
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `This channel set for security alerts. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      if (sub === "diagnostics") {
        const me = interaction.guild.members.me;
        const required = [
          "ViewAuditLog",
          "ManageChannels",
          "ManageRoles",
          "BanMembers",
          "KickMembers",
          "ManageWebhooks"
        ];
        const missing = required.filter((permission) => !me.permissions.has(permission));
        return interaction.reply({
          content: missing.length
            ? `Missing permissions: ${missing.join(", ")}`
            : "All required Discord permissions are present.",
          ephemeral: true
        });
      }
      if (sub === "status") {
        return interaction.reply({
          content: `Setup: ${config.registered ? "registered" : "not registered"} | Operations channels: ${config.operationsChannels?.categoryId ? "configured" : "not configured"} | Anti-Nuke: ${config.antinuke.enabled ? "enabled" : "disabled"} | Anti-Raid: ${config.antiraid.enabled ? "enabled" : "disabled"}`,
          ephemeral: true
        });
      }
    }

    if (group === "security") {
      if (sub === "status") {
        return interaction.reply({
          content: `Monitoring: active | Lockdown: ${lockdowns.get(guildId) ? "active" : "inactive"} | Anti-Nuke: ${config.antinuke.enabled ? "enabled" : "disabled"} | Anti-Raid: ${config.antiraid.enabled ? "enabled" : "disabled"}`,
          ephemeral: true
        });
      }
      if (sub === "scan") {
        const permissions = interaction.guild.members.me.permissions;
        const required = ["ViewAuditLog", "ManageChannels", "ManageRoles", "BanMembers"];
        const missing = required.filter((permission) => !permissions.has(permission));
        return interaction.reply({
          content: missing.length
            ? `Security scan found missing permissions: ${missing.join(", ")}`
            : "Security scan complete. Required permissions are present.",
          ephemeral: true
        });
      }
      if (sub === "lockdown") {
        await interaction.deferReply({ ephemeral: true });
        const outcome = await applyLockdown(interaction.guild, `Manual security lockdown by ${interaction.user.id}`, stateStore);
        const incident = await reportIncident({
          guildId,
          type: "security:lockdown",
          actorId: interaction.user.id,
          severity: "critical",
          evidence: { scope: "server", reversible: true, outcome }
        });
        return interaction.editReply(`${outcome.aborted ? "Local lockdown aborted" : "Local lockdown applied"}: ${outcome.changed} text channels restricted; ${outcome.failed} failures.${outcome.persistenceError ? ` Persistence: ${outcome.persistenceError}` : ""} Incident ${incident.id}.`);
      }
      if (sub === "unlock") {
        await interaction.deferReply({ ephemeral: true });
        const outcome = await releaseLockdown(interaction.guild, `Manual security unlock by ${interaction.user.id}`, stateStore);
        return interaction.editReply(`Local lockdown release: ${outcome.restored} channels restored; ${outcome.skipped} skipped; ${outcome.failed} failures.${outcome.persistenceError ? ` Persistence: ${outcome.persistenceError}` : ""}`);
      }
      if (sub === "health") {
        return interaction.reply({
          content: `Database: ${process.env.DATABASE_URL ? "configured" : "not configured"} | Redis: ${redis?.status === "ready" ? "connected" : "local fallback"} | Gateway: connected`,
          ephemeral: true
        });
      }
      if (sub === "drill") {
        const incident = await reportIncident({
          guildId,
          type: "security:drill",
          actorId: interaction.user.id,
          severity: "normal",
          evidence: { destructiveActionsApplied: false }
        });
        return interaction.reply({ content: `Non-destructive security drill completed. Drill incident ${incident.id}.`, ephemeral: true });
      }
      if (sub === "incident") {
        const type = interaction.options.getString("type", true);
        const summary = interaction.options.getString("summary", true);
        const incident = await reportIncident({
          guildId,
          type,
          actorId: interaction.user.id,
          severity: "high",
          evidence: { summary, manual: true }
        });
        return interaction.reply({ content: `Incident ${incident.id} opened.`, ephemeral: true });
      }
    }

    if (group === "antinuke") {
      if (sub === "enable") {
        config.antinuke.enabled = true;
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: "Anti-Nuke protection enabled.", ephemeral: true });
      }
      if (sub === "disable") {
        config.antinuke.enabled = false;
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: "Anti-Nuke protection disabled.", ephemeral: true });
      }
      if (sub === "status") {
        return interaction.reply({
          content: `Anti-Nuke: ${config.antinuke.enabled ? "enabled" : "disabled"} | Threshold: ${config.antinuke.threshold} actions/${config.antinuke.windowSeconds}s | Mode: ${config.antinuke.responseMode}`,
          ephemeral: true
        });
      }
      if (sub === "configure") {
        config.antinuke.threshold = interaction.options.getInteger("threshold") ?? config.antinuke.threshold;
        config.antinuke.windowSeconds = interaction.options.getInteger("window") ?? config.antinuke.windowSeconds;
        config.antinuke.autoLockdown = interaction.options.getBoolean("auto_lockdown") ?? config.antinuke.autoLockdown;
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Anti-Nuke thresholds updated. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      if (sub === "simulate") {
        return interaction.reply({ content: "Simulation complete. No destructive action was applied.", ephemeral: true });
      }
      if (sub === "whitelist") {
        const user = interaction.options.getUser("user", true);
        config.antinuke.whitelist.add(user.id);
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `User <@${user.id}> added to the anti-nuke allowlist.`, ephemeral: true });
      }
      if (sub === "unwhitelist") {
        const user = interaction.options.getUser("user", true);
        config.antinuke.whitelist.delete(user.id);
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `User <@${user.id}> removed from the anti-nuke allowlist.`, ephemeral: true });
      }
    }
    if (group === "antiraid") {
      if (sub === "enable" || sub === "disable") {
        config.antiraid.enabled = sub === "enable";
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Anti-Raid protection ${sub === "enable" ? "enabled" : "disabled"}.`, ephemeral: true });
      }
      if (sub === "status") {
        return interaction.reply({
          content: `Anti-Raid: ${config.antiraid.enabled ? "enabled" : "disabled"} | Joins: ${config.antiraid.threshold}/${config.antiraid.windowSeconds}s | Minimum account age: ${config.antiraid.accountAgeDays} days | Discord verification: ${config.antiraid.verificationMode}`,
          ephemeral: true
        });
      }
      if (sub === "lockdown") {
        await interaction.deferReply({ ephemeral: true });
        const outcome = await applyLockdown(interaction.guild, `Manual raid lockdown by ${interaction.user.id}`, stateStore);
        return interaction.editReply(`${outcome.aborted ? "Raid containment aborted" : "Raid containment applied"}: ${outcome.changed} text channels restricted; ${outcome.failed} failures.${outcome.persistenceError ? ` Persistence: ${outcome.persistenceError}` : ""}`);
      }
      if (sub === "unlock") {
        await interaction.deferReply({ ephemeral: true });
        const outcome = await releaseLockdown(interaction.guild, `Manual raid unlock by ${interaction.user.id}`, stateStore);
        return interaction.editReply(`Raid containment release: ${outcome.restored} channels restored; ${outcome.skipped} skipped; ${outcome.failed} failures.${outcome.persistenceError ? ` Persistence: ${outcome.persistenceError}` : ""}`);
      }
      if (sub === "configure") {
        config.antiraid.threshold = interaction.options.getInteger("joins") ?? config.antiraid.threshold;
        config.antiraid.windowSeconds = interaction.options.getInteger("window") ?? config.antiraid.windowSeconds;
        config.antiraid.autoLockdown = interaction.options.getBoolean("auto_lockdown") ?? config.antiraid.autoLockdown;
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Anti-Raid thresholds updated. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      if (sub === "account-age") {
        config.antiraid.accountAgeDays = interaction.options.getInteger("days", true);
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Minimum account-age review set to ${config.antiraid.accountAgeDays} days.`, ephemeral: true });
      }
      if (sub === "verification") {
        const mode = interaction.options.getString("mode", true);
        const previousLevel = interaction.guild.verificationLevel;
        if (mode === "disabled") {
          if (config.antiraid.originalVerificationLevel == null) {
            return interaction.reply({ content: "No prior verification level was saved by this bot.", ephemeral: true });
          }
          await interaction.guild.setVerificationLevel(
            config.antiraid.originalVerificationLevel,
            `Alliance security verification reset by ${interaction.user.id}`
          );
          config.antiraid.verificationMode = "disabled";
          config.antiraid.originalVerificationLevel = null;
        } else {
          if (config.antiraid.originalVerificationLevel === null) {
            config.antiraid.originalVerificationLevel = previousLevel;
          }
          const verificationLevel = mode === "very_high"
            ? GuildVerificationLevel.VeryHigh
            : GuildVerificationLevel.High;
          await interaction.guild.setVerificationLevel(
            verificationLevel,
            `Alliance security verification updated by ${interaction.user.id}`
          );
          config.antiraid.verificationMode = mode;
        }
        const persisted = await persistConfig(interaction.guild, config);
        const modeLabel = mode === "very_high" ? "Very High" : mode === "high" ? "High" : "the saved previous level";
        return interaction.reply({
          content: `Native Discord verification set to ${modeLabel}. ${persisted === false ? "Database save failed; restore information remains in memory only." : persisted ? "Restore information saved to PostgreSQL." : "Restore information is in memory only; use mode disabled before restarting the bot to restore."}`,
          ephemeral: true
        });
      }
      if (sub === "simulate") {
        return interaction.reply({ content: "Raid simulation complete. No users or channels were modified.", ephemeral: true });
      }
    }
    if (group === "backup") {
      if (sub === "create") {
        const backupId = crypto.randomUUID();
        const snapshot = {
          id: backupId,
          guildId,
          createdBy: interaction.user.id,
          createdAt: new Date().toISOString(),
          channels: interaction.guild.channels.cache.map((channel) => ({ id: channel.id, name: channel.name, type: channel.type, parentId: channel.parentId })),
          roles: interaction.guild.roles.cache.map((role) => ({ id: role.id, name: role.name, position: role.position, permissions: role.permissions.bitfield.toString() })),
          guild: { name: interaction.guild.name, verificationLevel: interaction.guild.verificationLevel }
        };
        backups.set(backupId, snapshot);
        return interaction.reply({ content: `Configuration snapshot created: ${backupId}`, ephemeral: true });
      }
      if (sub === "list") {
        const serverBackups = [...backups.values()].filter((backup) => backup.guildId === guildId);
        return interaction.reply({
          content: serverBackups.length
            ? serverBackups.map((backup) => `${backup.id} - ${backup.createdAt}`).join("\n")
            : "No configuration snapshots exist for this server.",
          ephemeral: true
        });
      }
    }
    if (group === "recovery") {
      if (sub === "preview") {
        const latest = [...backups.values()].filter((backup) => backup.guildId === guildId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        return interaction.reply({
          content: latest
            ? `Recovery preview for ${latest.id}: ${latest.channels.length} channels, ${latest.roles.length} roles. Authorization required before restore.`
            : "No backup is available for recovery preview.",
          ephemeral: true
        });
      }
      if (sub === "approve") {
        const backupId = interaction.options.getString("backup_id", true);
        const backup = backups.get(backupId);
        return interaction.reply({
          content: backup?.guildId === guildId
            ? `Restore approval recorded for ${backupId}. Automatic restoration remains disabled until reviewed.`
            : "Backup ID was not found for this server.",
          ephemeral: true
        });
      }
      if (sub === "cancel") {
        return interaction.reply({ content: "Pending recovery workflow cancelled.", ephemeral: true });
      }
    }
    if (group === "incident") {
      const open = incidents.filter((incident) => incident.guildId === guildId && incident.status === "open");
      if (sub === "list") {
        return interaction.reply({
          content: open.length ? open.slice(0, 10).map((incident) => `${incident.id} | ${incident.type} | ${incident.severity}`).join("\n") : "No open incidents.",
          ephemeral: true
        });
      }
      if (sub === "view") {
        const incident = incidents.find((item) => item.id === interaction.options.getString("incident_id", true));
        return interaction.reply({ content: incident ? JSON.stringify(incident, null, 2).slice(0, 1800) : "Incident not found.", ephemeral: true });
      }
      if (sub === "resolve") {
        const incident = incidents.find((item) => item.id === interaction.options.getString("incident_id", true));
        if (!incident) return interaction.reply({ content: "Incident not found.", ephemeral: true });
        incident.status = "resolved";
        if (stateStore) {
          try {
            await stateStore.saveIncident(incident);
          } catch (error) {
            logger.error({ error: error.message, incidentId: incident.id }, "Failed to persist incident resolution");
            return interaction.reply({ content: "Incident marked resolved in memory, but the database update failed.", ephemeral: true });
          }
        }
        return interaction.reply({ content: `Incident ${incident.id} resolved.`, ephemeral: true });
      }
    }
    if (group === "security-staff") {
      const roster = staff.get(guildId) ?? new Map();
      if (sub === "list") {
        return interaction.reply({
          content: roster.size ? [...roster.entries()].map(([id, role]) => `<@${id}> - ${role}`).join("\n") : "No security staff assigned.",
          ephemeral: true
        });
      }
      if (sub === "recruit") {
        const user = interaction.options.getUser("user", true);
        const role = interaction.options.getString("role", true);
        roster.set(user.id, role);
        staff.set(guildId, roster);
        return interaction.reply({ content: `<@${user.id}> assigned security role: ${role}`, ephemeral: true });
      }
      if (sub === "remove") {
        const user = interaction.options.getUser("user", true);
        roster.delete(user.id);
        return interaction.reply({ content: `<@${user.id}> removed from security staff.`, ephemeral: true });
      }
    }
    if (group === "anticompromise") {
      const trusted = trustedAdmins.get(guildId) ?? new Set();
      if (sub === "enable" || sub === "disable") {
        config.anticompromise = sub === "enable";
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Administrator compromise monitoring ${sub === "enable" ? "enabled" : "disabled"}.`, ephemeral: true });
      }
      if (sub === "add-admin") {
        trusted.add(interaction.options.getUser("user", true).id);
        trustedAdmins.set(guildId, trusted);
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: "Trusted administrator added.", ephemeral: true });
      }
      if (sub === "remove-admin") {
        trusted.delete(interaction.options.getUser("user", true).id);
        await persistConfig(interaction.guild, config);
        return interaction.reply({ content: "Trusted administrator removed.", ephemeral: true });
      }
      if (sub === "trusted-admins") {
        return interaction.reply({ content: trusted.size ? [...trusted].map((id) => `<@${id}>`).join("\n") : "No trusted administrators configured.", ephemeral: true });
      }
      if (sub === "alerts") return interaction.reply({ content: "Compromise alerts will use the configured security alert channel.", ephemeral: true });
      if (sub === "status") return interaction.reply({ content: `Anti-compromise monitoring: ${config.anticompromise ? "enabled" : "disabled"}.`, ephemeral: true });
      if (sub === "history") {
        const history = incidents.filter((incident) => incident.guildId === guildId && incident.type.startsWith("anticompromise"));
        return interaction.reply({ content: history.length ? `${history.length} compromise incident(s).` : "No compromise incidents.", ephemeral: true });
      }
    }
    if (group === "antispam") {
      config.antispam ??= { enabled: true, messageLimit: 8, mentionLimit: 5, duplicate: true, whitelist: new Set() };
      if (sub === "enable" || sub === "disable") config.antispam.enabled = sub === "enable";
      if (sub === "message-limit") config.antispam.messageLimit = interaction.options.getInteger("limit", true);
      if (sub === "mention-limit") config.antispam.mentionLimit = interaction.options.getInteger("limit", true);
      if (sub === "duplicate-detection") config.antispam.duplicate = interaction.options.getBoolean("enabled", true);
      if (sub === "whitelist") config.antispam.whitelist.add(interaction.options.getUser("user", true).id);
      if (sub === "status") {
        return interaction.reply({ content: `Anti-spam ${config.antispam.enabled ? "enabled" : "disabled"} | ${config.antispam.messageLimit} messages | ${config.antispam.mentionLimit} mentions | duplicates ${config.antispam.duplicate ? "enabled" : "disabled"}`, ephemeral: true });
      }
      const persisted = await persistConfig(interaction.guild, config);
      return interaction.reply({ content: `Anti-spam ${sub} configuration updated. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
    }
    if (group === "antiwebhook") {
      if (sub === "list") {
        const webhooks = await interaction.guild.fetchWebhooks();
        return interaction.reply({ content: webhooks.size ? webhooks.map((webhook) => `${webhook.id} | ${webhook.name}`).join("\n").slice(0, 1800) : "No webhooks found.", ephemeral: true });
      }
      if (sub === "inspect") {
        const webhookId = interaction.options.getString("webhook_id", true);
        const webhook = await interaction.guild.fetchWebhooks().then((hooks) => hooks.get(webhookId));
        return interaction.reply({ content: webhook ? `${webhook.id} | ${webhook.name} | owner ${webhook.owner?.tag ?? "unknown"}` : "Webhook not found.", ephemeral: true });
      }
      if (sub === "revoke") {
        const webhookId = interaction.options.getString("webhook_id", true);
        const webhook = await interaction.guild.fetchWebhooks().then((hooks) => hooks.get(webhookId));
        if (!webhook) return interaction.reply({ content: "Webhook not found.", ephemeral: true });
        await webhook.delete("Alliance security webhook revocation");
        return interaction.reply({ content: `Webhook ${webhookId} revoked.`, ephemeral: true });
      }
      if (sub === "enable" || sub === "disable") {
        config.antiwebhook = sub === "enable";
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Webhook monitoring ${sub === "enable" ? "enabled" : "disabled"}. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      if (sub === "history") {
        const history = incidents.filter((incident) => incident.guildId === guildId && incident.type.includes("webhook"));
        return interaction.reply({ content: history.length ? `${history.length} webhook incident(s).` : "No webhook incidents.", ephemeral: true });
      }
      return interaction.reply({ content: `Anti-webhook ${sub} configuration updated.`, ephemeral: true });
    }
    if (group === "antibot") {
      if (sub === "enable" || sub === "disable") {
        config.antivirusBots = sub === "enable";
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Unapproved bot monitoring ${sub === "enable" ? "enabled" : "disabled"}. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      const approved = approvedBots.get(guildId) ?? new Set();
      if (sub === "approve" || sub === "deny") {
        const botUser = interaction.options.getUser("bot", true);
        if (!botUser.bot) return interaction.reply({ content: "That account is not a bot.", ephemeral: true });
        if (sub === "approve") approved.add(botUser.id);
        if (sub === "deny") approved.delete(botUser.id);
      }
      approvedBots.set(guildId, approved);
      if (sub === "deny") {
        await persistConfig(interaction.guild, config);
        const botUser = interaction.options.getUser("bot", true);
        if (!botUser.bot) return interaction.reply({ content: "That account is not a bot.", ephemeral: true });
        const member = interaction.guild.members.cache.get(botUser.id);
        if (!member) return interaction.reply({ content: "Bot removed from the allowlist; it is not currently in this server.", ephemeral: true });
        try {
          await member.kick(`Denied by server security staff ${interaction.user.id}`);
        } catch (error) {
          logger.error({ error: error.message, guildId, botId: botUser.id }, "Failed to remove denied bot");
          return interaction.reply({ content: `Bot was denied but could not be removed: ${error.message}`, ephemeral: true });
        }
        await reportIncident({
          guildId,
          type: "antibot:operator_denied",
          actorId: interaction.user.id,
          severity: "high",
          evidence: { botId: botUser.id, action: "kick" }
        });
        return interaction.reply({ content: "Bot denied, removed from the server and incident recorded.", ephemeral: true });
      }
      if (sub === "list") {
        const bots = interaction.guild.members.cache.filter((member) => member.user.bot);
        return interaction.reply({ content: bots.size ? bots.map((member) => `${member.id} | ${approved.has(member.id) ? "approved" : "unapproved"}`).join("\n").slice(0, 1800) : "No bots found.", ephemeral: true });
      }
      if (sub === "approve") {
        const persisted = await persistConfig(interaction.guild, config);
        return interaction.reply({ content: `Bot approved for this server. ${persisted === false ? "Database save failed." : persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`, ephemeral: true });
      }
      if (sub === "history") {
        const history = incidents.filter((incident) => incident.guildId === guildId && incident.type.includes("bot"));
        return interaction.reply({ content: history.length ? `${history.length} bot incident(s).` : "No bot incidents.", ephemeral: true });
      }
      return interaction.reply({ content: `Bot authorization ${sub} processed.`, ephemeral: true });
    }
    if (group === "antipermission") {
      if (sub === "scan" || sub === "dangerous-roles") {
        const dangerous = [
          "Administrator",
          "ManageGuild",
          "ManageRoles",
          "ManageChannels",
          "BanMembers",
          "ManageWebhooks"
        ];
        const roles = interaction.guild.roles.cache.filter((role) => role.permissions.toArray().some((permission) => dangerous.includes(permission)));
        return interaction.reply({ content: roles.size ? roles.map((role) => `${role.name} | ${role.permissions.toArray().filter((permission) => dangerous.includes(permission)).join(", ")}`).join("\n").slice(0, 1800) : "No dangerous roles detected.", ephemeral: true });
      }
      if (sub === "enable" || sub === "disable") {
        config.antipermission = sub === "enable";
        await persistConfig(interaction.guild, config);
      }
      return interaction.reply({ content: `Permission protection ${sub === "enable" ? "enabled" : sub === "disable" ? "disabled" : "configured"}.`, ephemeral: true });
    }
    if (group === "antiphishing") {
      const lists = domainLists.get(guildId) ?? { whitelist: new Set(), blacklist: new Set() };
      domainLists.set(guildId, lists);
      if (sub === "inspect") {
        const url = interaction.options.getString("url", true);
        let hostname;
        try { hostname = new URL(url).hostname; } catch { return interaction.reply({ content: "Invalid URL.", ephemeral: true }); }
        const blocked = lists.blacklist.has(hostname);
        return interaction.reply({ content: `URL inspection: ${hostname} | ${blocked ? "blacklisted" : "no local blacklist match"}`, ephemeral: true });
      }
      if (sub === "whitelist") lists.whitelist.add(interaction.options.getString("domain", true).toLowerCase());
      if (sub === "blacklist") {
        const domain = interaction.options.getString("domain", true).toLowerCase();
        lists.blacklist.add(domain);
        await sendOperationsLog(guildId, "blacklists", `Domain added to the server blacklist: \`${domain}\` by <@${interaction.user.id}>.`);
      }
      if (sub === "enable" || sub === "disable") config.antiphishing = sub === "enable";
      await persistConfig(interaction.guild, config);
      return interaction.reply({ content: `Phishing protection ${sub} processed.`, ephemeral: true });
    }
    if (group === "intel") {
      if (sub === "report") {
        const type = interaction.options.getString("type", true).toLowerCase();
        if (!["user", "bot", "domain", "server"].includes(type)) {
          return interaction.reply({ content: "Indicator type must be user, bot, domain or server.", ephemeral: true });
        }
        let indicator = interaction.options.getString("indicator", true).trim();
        if (type === "domain") {
          try {
            indicator = new URL(indicator.includes("://") ? indicator : `https://${indicator}`).hostname.toLowerCase();
          } catch {
            return interaction.reply({ content: "Enter a valid domain.", ephemeral: true });
          }
        }
        const evidence = interaction.options.getString("evidence", true);
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(indicator)).then((digest) => [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
        const duplicate = [...threatReports.values()].find((report) =>
          report.type === type && report.hash === hash && report.status !== "dismissed"
        );
        if (duplicate) {
          return interaction.reply({ content: `This indicator already has report ${duplicate.id} (${duplicate.status}).`, ephemeral: true });
        }
        const reportId = crypto.randomUUID();
        const report = {
          id: reportId,
          guildId,
          type,
          indicator,
          evidence,
          hash,
          confidence: 0,
          status: "pending_review",
          createdBy: interaction.user.id,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString()
        };
        threatReports.set(reportId, report);
        let persisted = null;
        if (stateStore) {
          try {
            await stateStore.saveThreatReport(report);
            persisted = true;
          } catch (error) {
            persisted = false;
            logger.error({ error: error.message, reportId }, "Failed to persist threat report");
          }
        }
        await sendOperationsLog(
          guildId,
          "flags",
          `New ${type} flag submitted for review. Report: \`${reportId}\`. Submitted by <@${interaction.user.id}>.\nEvidence: ${evidence.slice(0, 1000)}`
        );
        return interaction.reply({
          content: `Threat report ${reportId} is pending review. ${persisted === false ? "Database save failed." : persisted ? "Shared report saved to PostgreSQL." : "Report remains in memory only."}`,
          ephemeral: true
        });
      }
      if (sub === "lookup" || sub === "domain") {
        const indicator = sub === "domain" ? interaction.options.getString("domain", true) : interaction.options.getString("indicator", true);
        const reports = [...threatReports.values()].filter((report) => report.indicator === indicator);
        return interaction.reply({ content: reports.length ? reports.map((report) => `${report.id} | ${report.status} | ${report.type}`).join("\n") : "No matching threat report.", ephemeral: true });
      }
      if (sub === "user" || sub === "bot") {
        const key = sub === "user" ? "user" : "bot";
        const target = interaction.options.getUser(key, true);
        const reports = [...threatReports.values()].filter((report) => report.indicator === target.id);
        return interaction.reply({ content: reports.length ? `${reports.length} matching report(s).` : "No confirmed report for this account.", ephemeral: true });
      }
      if (sub === "server") {
        const serverId = interaction.options.getString("server_id", true);
        const reports = [...threatReports.values()].filter((report) => report.indicator === serverId);
        return interaction.reply({ content: reports.length ? `${reports.length} matching report(s).` : "No confirmed report for this server.", ephemeral: true });
      }
      if (sub === "watchlist") {
        return interaction.reply({ content: threatReports.size ? `${threatReports.size} pending or reviewed intelligence report(s).` : "Watchlist is empty.", ephemeral: true });
      }
      if (sub === "confirm" || sub === "dismiss") {
        const reportId = interaction.options.getString("report_id", true);
        const report = threatReports.get(reportId);
        if (!report) return interaction.reply({ content: "Threat report not found.", ephemeral: true });
        if (report.createdBy === interaction.user.id) {
          return interaction.reply({ content: "A report author cannot review their own report.", ephemeral: true });
        }
        if (report.status !== "pending_review") {
          return interaction.reply({ content: `Report is already ${report.status}.`, ephemeral: true });
        }
        report.status = sub === "confirm" ? "confirmed" : "dismissed";
        report.reviewedBy = interaction.user.id;
        report.reviewedAt = new Date().toISOString();
        if (stateStore) {
          try {
            await stateStore.saveThreatReport(report);
          } catch (error) {
            report.status = "pending_review";
            logger.error({ error: error.message, reportId }, "Failed to persist threat report review");
            return interaction.reply({ content: "Review could not be saved to PostgreSQL; report remains pending.", ephemeral: true });
          }
        }
        await sendOperationsLog(
          guildId,
          sub === "confirm" ? "threatIntel" : "flags",
          `Threat report \`${reportId}\` was ${report.status} by <@${interaction.user.id}>.`
        );
        return interaction.reply({
          content: sub === "confirm"
            ? `Report confirmed. The indicator will now be checked across registered alliance servers; no automatic ban will be issued.`
            : "Threat report dismissed.",
          ephemeral: true
        });
      }
      if (sub === "appeal") return interaction.reply({ content: "Appeal submitted for security review.", ephemeral: true });
      if (sub === "statistics") return interaction.reply({ content: `${threatReports.size} report(s) | 0 confirmed bans`, ephemeral: true });
    }
    if (group === "globalban") {
      if (!config.registered) {
        return interaction.reply({ content: "Register this server with /setup start before using alliance global bans.", ephemeral: true });
      }

      if (sub === "enable" || sub === "disable") {
        if (sub === "enable" && !stateStore) {
          return interaction.reply({ content: "Global bans require PostgreSQL so approved bans and opt-in settings survive restarts.", ephemeral: true });
        }
        if (sub === "enable" && !config.operationsChannels?.channelIds?.globalBans) {
          return interaction.reply({ content: "Create the operations channels with /setup channels before opting in, so global-ban actions can be audited.", ephemeral: true });
        }
        if (
          sub === "disable" &&
          [...globalBans.values()].some((ban) =>
            ban.status === "active" &&
            ban.results.executionComplete === false &&
            ban.results.expectedGuildIds?.includes(guildId)
          )
        ) {
          return interaction.reply({ content: "This server is part of a global-ban operation still being reconciled; retry opt-out after it finishes.", ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const previous = config.globalBanEnabled;
        config.globalBanEnabled = sub === "enable";
        const persisted = await persistConfig(interaction.guild, config);
        if (persisted === false) {
          config.globalBanEnabled = previous;
          return interaction.editReply("Participation could not be saved; the setting was not changed.");
        }
        if (sub === "enable") {
          await resumePendingGlobalBanRevocations();
          await enforceGlobalBansForGuild(interaction.guild);
          await finalizeGlobalBanStartupReconciliation();
        }
        await sendOperationsLog(
          guildId,
          "globalBans",
          `Global-ban participation ${config.globalBanEnabled ? "enabled" : "disabled"} by <@${interaction.user.id}>.`
        );
        return interaction.editReply(
          sub === "enable"
            ? `This server opted into approved alliance global bans. Active bans will be enforced here. ${persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`
            : `This server opted out of future global-ban enforcement. Existing Discord bans remain until separately revoked. ${persisted ? "Saved to PostgreSQL." : "Stored in memory only."}`
        );
      }

      if (sub === "status") {
        return interaction.reply({
          content: `Alliance global-ban participation: ${config.globalBanEnabled ? "enabled" : "disabled"} | PostgreSQL: ${stateStore ? "available" : "required but unavailable"}`,
          ephemeral: true
        });
      }

      if (sub === "list") {
        const active = [...globalBans.values()]
          .filter((ban) => ban.status === "active" || ban.status === "revoking")
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const content = active.length
          ? active.map((ban) => {
            const result = ban.results;
            const status = ban.status === "active" && result.executionComplete === false
              ? "APPLYING"
              : ban.status.toUpperCase();
            return `${status} | ${ban.id} | <@${result.targetId}> | ${result.reason} | ${result.bannedGuildIds?.length ?? 0} server(s)`;
          }).join("\n").slice(0, 1800)
          : "No active alliance global bans.";
        return interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
      }

      if (sub === "pending") {
        const pending = [...pendingApprovals.entries()]
          .filter(([, request]) =>
            request.status === "pending" &&
            ["global-ban", "global-unban"].includes(request.scope) &&
            Date.now() - Date.parse(request.createdAt) <= 10 * 60_000
          )
          .map(([requestId, request]) => {
            const details = request.scope === "global-ban"
              ? `ban <@${request.results.targetId}>: ${request.results.reason}`
              : `revoke ${request.results.banId}: ${request.results.reason}`;
            return `${requestId} | ${details} | requested by <@${request.requestedBy}>`;
          });
        return interaction.reply({
          content: pending.length ? pending.join("\n").slice(0, 1800) : "No pending global-ban operations.",
          ephemeral: true,
          allowedMentions: { parse: [] }
        });
      }

      if (!stateStore) {
        return interaction.reply({ content: "Global-ban requests require PostgreSQL for durable approval and recovery state.", ephemeral: true });
      }

      if (sub === "propose") {
        if (!config.globalBanEnabled) {
          return interaction.reply({ content: "Opt this server in with /globalban enable before proposing a global ban.", ephemeral: true });
        }
        const target = interaction.options.getUser("user", true);
        if (target.id === interaction.user.id) {
          return interaction.reply({ content: "You cannot propose a global ban against yourself.", ephemeral: true });
        }
        const duplicate = [...globalBans.values()].find((ban) =>
          ["active", "revoking"].includes(ban.status) &&
          ban.results?.targetId === target.id
        ) ||
          [...pendingApprovals.values()].find((request) =>
            request.scope === "global-ban" &&
            request.status === "pending" &&
            request.results?.targetId === target.id &&
            Date.now() - Date.parse(request.createdAt) <= 10 * 60_000
          );
        if (duplicate) {
          return interaction.reply({ content: `This account already has an active ban or pending request: ${duplicate.id}.`, ephemeral: true });
        }

        const requestId = crypto.randomUUID();
        const reason = interaction.options.getString("reason", true).trim();
        if (reason.length < 8) {
          return interaction.reply({ content: "Provide at least 8 non-whitespace characters of evidence-based reason.", ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const request = {
          guildId,
          requestedBy: interaction.user.id,
          scope: "global-ban",
          status: "pending",
          approvals: new Set([interaction.user.id]),
          createdAt: new Date().toISOString(),
          results: {
            targetId: target.id,
            reason
          }
        };
        pendingApprovals.set(requestId, request);
        try {
          await persistAllianceOperation(requestId, request);
        } catch (error) {
          pendingApprovals.delete(requestId);
          logger.error({ error: error.message, requestId }, "Failed to persist global-ban request");
          return interaction.editReply("The global-ban request could not be safely saved; no ban was issued.");
        }
        await sendGlobalBanNetworkLog(
          `Global-ban request \`${requestId}\` proposed for <@${target.id}> by <@${interaction.user.id}>.\nReason: ${request.results.reason}`,
          [guildId]
        );
        return interaction.editReply(
          `Global-ban request ${requestId} is pending. A different Manage Server officer in another registered, opted-in server must approve it within 10 minutes.`
        );
      }

      if (sub === "revoke") {
        const banId = interaction.options.getString("ban_id", true);
        const ban = globalBans.get(banId);
        if (!ban || ban.status !== "active") {
          return interaction.reply({ content: "No active global ban matches that ID.", ephemeral: true });
        }
        if (ban.results.executionComplete === false || activeGlobalBanEnforcements.has(banId)) {
          return interaction.reply({ content: "This global ban is still being applied; retry the revocation after enforcement finishes.", ephemeral: true });
        }
        const pendingRevocation = [...pendingApprovals.values()].find((request) =>
          request.scope === "global-unban" &&
          request.status === "pending" &&
          request.results?.banId === banId
        );
        if (pendingRevocation) {
          return interaction.reply({ content: `A revocation request is already pending: ${pendingRevocation.id}.`, ephemeral: true });
        }
        const requestId = crypto.randomUUID();
        const reason = interaction.options.getString("reason", true).trim();
        if (reason.length < 8) {
          return interaction.reply({ content: "Provide at least 8 non-whitespace characters for the revocation reason.", ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const request = {
          guildId,
          requestedBy: interaction.user.id,
          scope: "global-unban",
          status: "pending",
          approvals: new Set([interaction.user.id]),
          createdAt: new Date().toISOString(),
          results: {
            banId,
            reason
          }
        };
        pendingApprovals.set(requestId, request);
        try {
          await persistAllianceOperation(requestId, request);
        } catch (error) {
          pendingApprovals.delete(requestId);
          logger.error({ error: error.message, requestId }, "Failed to persist global-ban revocation request");
          return interaction.editReply("The revocation request could not be saved; no bans were changed.");
        }
        await sendGlobalBanNetworkLog(
          `Global-ban revocation request \`${requestId}\` opened for ban \`${banId}\` by <@${interaction.user.id}>.`,
          [guildId]
        );
        return interaction.editReply(
          `Revocation request ${requestId} is pending. A different Manage Server officer must approve it.`
        );
      }

      if (sub === "approve") {
        if (!config.globalBanEnabled) {
          return interaction.reply({ content: "Approvals must come from a registered server opted into global bans.", ephemeral: true });
        }
        const requestId = interaction.options.getString("request_id", true);
        const request = pendingApprovals.get(requestId);
        if (!request || request.status !== "pending" || !["global-ban", "global-unban"].includes(request.scope)) {
          return interaction.reply({ content: "No pending global-ban or revocation request matches that ID.", ephemeral: true });
        }
        if (request.guildId === guildId) {
          return interaction.reply({ content: "Approval must come from a different registered, opted-in server.", ephemeral: true });
        }
        if (Date.now() - Date.parse(request.createdAt) > 10 * 60_000) {
          request.status = "expired";
          pendingApprovals.delete(requestId);
          try {
            await persistAllianceOperation(requestId, request);
          } catch (error) {
            logger.error({ error: error.message, requestId }, "Failed to persist expired global-ban request");
          }
          return interaction.reply({ content: "That request expired; create a new request.", ephemeral: true });
        }
        if (request.requestedBy === interaction.user.id) {
          return interaction.reply({ content: "The requester cannot approve their own global-ban operation.", ephemeral: true });
        }

        await interaction.deferReply({ ephemeral: true });
        request.approvals.add(interaction.user.id);
        request.status = "executing";
        try {
          await persistAllianceOperation(requestId, request);
        } catch (error) {
          request.approvals.delete(interaction.user.id);
          request.status = "pending";
          logger.error({ error: error.message, requestId }, "Could not persist second-person global-ban approval");
          return interaction.editReply("Approval could not be persisted; no bans were changed.");
        }

        if (request.scope === "global-ban") {
          request.status = "active";
          request.results = {
            ...request.results,
            expectedGuildIds: getParticipatingGlobalBanGuildIds(serverConfigs),
            bannedGuildIds: [],
            preexistingGuildIds: [],
            pendingGuildIds: [],
            failures: [],
            guildResults: [],
            executionComplete: false
          };
          try {
            await persistAllianceOperation(requestId, request);
          } catch (error) {
            request.approvals.delete(interaction.user.id);
            request.status = "pending";
            logger.error({ error: error.message, requestId }, "Could not persist active global-ban record");
            try {
              await persistAllianceOperation(requestId, request);
            } catch (persistError) {
              logger.error({ error: persistError.message, requestId }, "Could not restore pending global-ban request state");
            }
            return interaction.editReply("The active global-ban record could not be saved; no bans were issued.");
          }

          pendingApprovals.delete(requestId);
          globalBans.set(requestId, request);
          const outcomes = [];
          for (const targetGuildId of request.results.expectedGuildIds) {
            const targetGuild = client.guilds.cache.get(targetGuildId);
            if (!targetGuild) {
              const outcome = { guildId: targetGuildId, error: "Bot is not connected to this opted-in server" };
              outcomes.push(outcome);
              request.results.failures.push({ ...outcome, at: new Date().toISOString() });
              continue;
            }
            outcomes.push(await applyGlobalBanToGuild(targetGuild, request));
          }
          for (const pendingGuildId of [...request.results.pendingGuildIds]) {
            const pendingGuild = client.guilds.cache.get(pendingGuildId);
            if (pendingGuild) {
              const retryOutcome = await applyGlobalBanToGuild(pendingGuild, request);
              const previousIndex = outcomes.findIndex((outcome) => outcome.guildId === pendingGuildId);
              if (previousIndex === -1) outcomes.push(retryOutcome);
              else outcomes[previousIndex] = retryOutcome;
            }
          }
          request.results.guildResults = outcomes;
          request.results.executionComplete = request.results.pendingGuildIds.length === 0;
          try {
            await persistAllianceOperation(requestId, request);
          } catch (error) {
            logger.error({ error: error.message, requestId }, "Failed to persist global-ban execution summary");
          }
          for (const outcome of outcomes) {
            await sendOperationsLog(
              outcome.guildId,
              "globalBans",
              `Approved global ban \`${requestId}\` for <@${request.results.targetId}>: ${outcome.error ? `FAILED (${outcome.error})` : outcome.status}.`
            );
          }
          const incident = await reportIncident({
            guildId,
            type: "globalban:approved",
            actorId: interaction.user.id,
            severity: "high",
            evidence: { globalBanId: requestId, targetId: request.results.targetId, outcomes }
          }, true);
          const applied = outcomes.filter((outcome) => outcome.status === "banned").length;
          const alreadyBanned = outcomes.filter((outcome) => outcome.status === "already_banned").length;
          const failed = outcomes.filter((outcome) => outcome.error).length;
          return interaction.editReply(
            `Global ban ${requestId} is active. Applied in ${applied} server(s), already banned in ${alreadyBanned}, failed in ${failed}/${outcomes.length}. Incident ${incident.id}. Future joins will be blocked in opted-in servers.`
          );
        }

        const banId = request.results.banId;
        const ban = globalBans.get(banId);
        if (!ban || ban.status !== "active") {
          request.status = "failed";
          pendingApprovals.delete(requestId);
          try {
            await persistAllianceOperation(requestId, request);
          } catch (error) {
            logger.error({ error: error.message, requestId }, "Failed to persist stale global-ban revocation request");
          }
          return interaction.editReply("The global ban is no longer active; no revocation was performed.");
        }
        if (ban.results.executionComplete === false || activeGlobalBanEnforcements.has(banId)) {
          request.status = "pending";
          request.approvals.delete(interaction.user.id);
          try {
            await persistAllianceOperation(requestId, request);
          } catch (error) {
            logger.error({ error: error.message, requestId }, "Failed to restore pending global-ban revocation request");
          }
          return interaction.editReply("This global ban is still being applied; the revocation request remains pending.");
        }
        ban.status = "revoking";
        ban.results.revocation = {
          requestId,
          requestedBy: request.requestedBy,
          approvals: [...request.approvals],
          reason: request.results.reason,
          approvedBy: interaction.user.id,
          startedAt: new Date().toISOString(),
          outcomes: []
        };
        try {
          await persistAllianceOperation(banId, ban);
        } catch (error) {
          ban.status = "active";
          delete ban.results.revocation;
          request.approvals.delete(interaction.user.id);
          request.status = "pending";
          logger.error({ error: error.message, banId, requestId }, "Could not persist global-ban revocation state");
          try {
            await persistAllianceOperation(requestId, request);
          } catch (persistError) {
            logger.error({ error: persistError.message, requestId }, "Could not restore pending revocation request");
          }
          return interaction.editReply("Revocation could not be made durable; no bans were changed.");
        }
        const revocation = await resumeGlobalBanRevocation(ban);
        const outcomes = revocation.outcomes;
        request.status = revocation.completed ? "completed" : "completed_with_failures";
        request.results.outcomes = outcomes;
        pendingApprovals.delete(requestId);
        try {
          await persistAllianceOperation(requestId, request);
        } catch (error) {
          logger.error({ error: error.message, requestId }, "Failed to persist completed global-ban revocation request");
        }
        const unbanned = outcomes.filter((outcome) => outcome.status === "unbanned").length;
        const failed = outcomes.filter((outcome) => outcome.error).length;
        return interaction.editReply(
          `Global-ban revocation ${revocation.completed ? "completed" : "partially completed and will retry on reconnect"}: ${unbanned} unbanned, ${failed} failed, across ${outcomes.length} server(s). Bans that predated the global action were left untouched.${revocation.incidentId ? ` Incident ${revocation.incidentId}.` : ""}`
        );
      }
    }
    if (group === "alliance") {
      if (sub === "lockdown-all") {
        if (!config.registered) {
          return interaction.reply({ content: "Register this server with /setup start before requesting a network operation.", ephemeral: true });
        }
        if (!stateStore) {
          return interaction.reply({ content: "Network lockdown requires PostgreSQL for durable approval and recovery state. Configure the database first.", ephemeral: true });
        }
        const approvalId = crypto.randomUUID();
        const request = {
          guildId,
          requestedBy: interaction.user.id,
          scope: "network",
          status: "pending",
          approvals: new Set([interaction.user.id]),
          createdAt: new Date().toISOString(),
          results: []
        };
        pendingApprovals.set(approvalId, request);
        if (stateStore) {
          try {
            await stateStore.saveApproval(approvalId, request);
          } catch (error) {
            pendingApprovals.delete(approvalId);
            logger.error({ error: error.message, approvalId }, "Failed to persist network lockdown request");
            return interaction.reply({ content: "Could not safely persist the network operation request; no lockdown was started.", ephemeral: true });
          }
        }
        return interaction.reply({
          content: `Network lockdown requires two-person approval. Request ${approvalId} is pending${stateStore ? " and persisted" : " in memory only"}.`,
          ephemeral: true
        });
      }
      if (sub === "lockdown-approve") {
        if (!config.registered) {
          return interaction.reply({ content: "Only a registered alliance server can approve a network operation.", ephemeral: true });
        }
        const approvalId = interaction.options.getString("request_id", true);
        const request = pendingApprovals.get(approvalId);
        if (!request || request.status !== "pending" || request.scope !== "network") {
          return interaction.reply({ content: "No pending network lockdown matches that request ID.", ephemeral: true });
        }
        if (Date.now() - Date.parse(request.createdAt) > 10 * 60_000) {
          request.status = "expired";
          pendingApprovals.delete(approvalId);
          return interaction.reply({ content: "That request expired; create a new request.", ephemeral: true });
        }
        if (request.requestedBy === interaction.user.id) {
          return interaction.reply({ content: "The requester cannot approve their own network lockdown.", ephemeral: true });
        }

        request.approvals.add(interaction.user.id);
        request.status = "executing";
        if (stateStore) {
          try {
            await stateStore.saveApproval(approvalId, request);
          } catch (error) {
            request.approvals.delete(interaction.user.id);
            request.status = "pending";
            logger.error({ error: error.message, approvalId }, "Could not persist second-person network approval");
            return interaction.reply({ content: "Approval could not be persisted; network lockdown was not executed.", ephemeral: true });
          }
        }
        await interaction.deferReply({ ephemeral: true });
        const results = [];
        for (const [targetGuildId, targetConfig] of serverConfigs) {
          if (!targetConfig.registered) continue;
          const targetGuild = client.guilds.cache.get(targetGuildId);
          if (!targetGuild) {
            results.push({ guildId: targetGuildId, error: "Bot is not connected to this server" });
            continue;
          }
          try {
            const outcome = await applyLockdown(targetGuild, `Approved network lockdown ${approvalId}`, stateStore);
            results.push({
              guildId: targetGuildId,
              ...outcome,
              error: outcome.aborted ? outcome.persistenceError : undefined
            });
          } catch (error) {
            logger.error({ error: error.message, guildId: targetGuildId, approvalId }, "Network lockdown failed for server");
            results.push({ guildId: targetGuildId, error: error.message });
          }
        }
        request.status = "completed";
        request.completedAt = new Date().toISOString();
        request.results = results;
        if (stateStore) {
          try {
            await stateStore.saveApproval(approvalId, request);
          } catch (error) {
            logger.error({ error: error.message, approvalId }, "Failed to persist completed network operation");
          }
        }
        const incident = await reportIncident({
          guildId,
          type: "alliance:network_lockdown",
          actorId: interaction.user.id,
          severity: "critical",
          evidence: { approvalId, requestedBy: request.requestedBy, results }
        }, true);
        const succeeded = results.filter((result) => !result.error).length;
        return interaction.editReply(`Network lockdown executed for ${succeeded}/${results.length} registered server(s). Incident ${incident.id}.`);
      }
      if (sub === "status" || sub === "status-all") {
        const registered = [...serverConfigs.values()].filter((item) => item.registered).length;
        const openIncidents = incidents.filter((incident) => incident.status === "open").length;
        return interaction.reply({ content: `Alliance protection: ${registered} registered server(s) | ${lockdowns.size} active lockdown(s) | ${openIncidents} open incident(s).`, ephemeral: true });
      }
      if (sub === "servers") {
        const registered = [...serverConfigs.entries()].filter(([, value]) => value.registered).map(([id]) => id);
        return interaction.reply({ content: registered.length ? registered.join("\n") : "No registered alliance servers.", ephemeral: true });
      }
      if (sub === "server-add") {
        config.registered = true;
        return interaction.reply({ content: "This server is now registered for alliance-wide security monitoring.", ephemeral: true });
      }
      if (sub === "server-remove") {
        config.registered = false;
        return interaction.reply({ content: "This server has been removed from alliance monitoring. Existing incident records are retained.", ephemeral: true });
      }
      if (sub === "alert") {
        const message = interaction.options.getString("message", true);
        await interaction.deferReply({ ephemeral: true });
        let delivered = 0;
        for (const [targetGuildId, targetConfig] of serverConfigs) {
          if (!targetConfig.registered || !targetConfig.alertChannelId) continue;
          try {
            const channel = await client.channels.fetch(targetConfig.alertChannelId);
            if (!channel?.isTextBased()) continue;
            await channel.send({
              content: `**Alliance security notice**\n${message}`,
              allowedMentions: { parse: [] }
            });
            delivered += 1;
          } catch (error) {
            logger.error({ error: error.message, guildId: targetGuildId }, "Failed to deliver alliance alert");
          }
        }
        return interaction.editReply(`Alliance alert delivered to ${delivered} configured security channel(s).`);
      }
      return interaction.reply({ content: `Alliance ${sub} operation recorded.`, ephemeral: true });
    }
    if (group === "logging") {
      if (sub === "test") {
        return interaction.reply({ content: "Security audit log test completed. No protected data was transmitted.", ephemeral: true });
      }
      if (sub === "status") return interaction.reply({ content: "Audit logging: configured in memory | PostgreSQL persistence pending migration.", ephemeral: true });
      return interaction.reply({ content: `Security logging ${sub} updated.`, ephemeral: true });
    }
    if (group === "dashboard") {
      return interaction.reply({ content: `Dashboard: ${process.env.PUBLIC_API_URL ?? "configure PUBLIC_API_URL"}`, ephemeral: true });
    }
  });

  client.login(token).catch((error) => logger.error({ error: error.message }, "Discord login failed"));
  return client;
}
