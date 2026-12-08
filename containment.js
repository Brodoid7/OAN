import { PermissionFlagsBits } from "discord.js";
import { lockdowns } from "../state.js";

export async function applyLockdown(guild, reason, stateStore = null) {
  const existing = lockdowns.get(guild.id);
  if (existing?.active) {
    return { changed: 0, failed: 0, alreadyLocked: true };
  }

  const channels = await guild.channels.fetch();
  const previous = [];
  let failed = 0;

  for (const channel of channels.values()) {
    if (!channel.isTextBased() || channel.isThread()) continue;
    const overwrite = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
    if (overwrite?.deny.has(PermissionFlagsBits.SendMessages)) continue;

    const prior = {
      channelId: channel.id,
      allow: overwrite?.allow.has(PermissionFlagsBits.SendMessages) ?? false,
      deny: overwrite?.deny.has(PermissionFlagsBits.SendMessages) ?? false
    };

    try {
      await channel.permissionOverwrites.edit(
        guild.roles.everyone,
        { SendMessages: false },
        { reason }
      );
      previous.push(prior);
    } catch (error) {
      failed += 1;
    }
  }

  const state = {
    active: true,
    reason,
    startedAt: new Date().toISOString(),
    previous
  };
  lockdowns.set(guild.id, state);
  let persistenceError = stateStore ? null : "No database configured; unlock state is memory-only";
  if (stateStore) {
    try {
      await stateStore.saveLockdown(guild.id, state);
    } catch (error) {
      persistenceError = error.message;
    }
  }
  if (stateStore && persistenceError) {
    const rollback = await releaseLockdown(guild, "Rollback because lockdown state could not be persisted");
    return {
      changed: 0,
      failed,
      alreadyLocked: false,
      aborted: true,
      rolledBack: rollback.restored,
      rollbackFailures: rollback.failed,
      persistenceError
    };
  }
  return { changed: previous.length, failed, alreadyLocked: false, persistenceError };
}

export async function releaseLockdown(guild, reason, stateStore = null) {
  const state = lockdowns.get(guild.id);
  if (!state?.active) return { restored: 0, skipped: 0, failed: 0 };

  let restored = 0;
  let skipped = 0;
  let failed = 0;
  const retry = [];

  for (const prior of state.previous) {
    const channel = guild.channels.cache.get(prior.channelId);
    if (!channel || !channel.isTextBased()) {
      skipped += 1;
      continue;
    }

    const overwrite = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
    if (!overwrite?.deny.has(PermissionFlagsBits.SendMessages)) {
      skipped += 1;
      continue;
    }

    const value = prior.deny ? false : prior.allow ? true : null;
    try {
      await channel.permissionOverwrites.edit(
        guild.roles.everyone,
        { SendMessages: value },
        { reason }
      );
      restored += 1;
    } catch (error) {
      failed += 1;
      retry.push(prior);
    }
  }

  if (retry.length) {
    lockdowns.set(guild.id, { ...state, previous: retry });
  } else {
    lockdowns.delete(guild.id);
  }
  let persistenceError = null;
  if (stateStore && !retry.length) {
    try {
      await stateStore.deleteLockdown(guild.id);
    } catch (error) {
      persistenceError = error.message;
    }
  } else if (stateStore && retry.length) {
    try {
      await stateStore.saveLockdown(guild.id, { ...state, previous: retry });
    } catch (error) {
      persistenceError = error.message;
    }
  }
  return { restored, skipped, failed, persistenceError };
}
