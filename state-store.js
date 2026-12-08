import {
  getServerConfig,
  incidents,
  lockdowns,
  threatReports,
  approvedBots,
  trustedAdmins,
  domainLists,
  pendingApprovals,
  serverNames,
  globalBans
} from "../state.js";

export function createStateStore(pool, logger) {
  if (!pool) return null;
  const allianceId = process.env.ASN_ALLIANCE_ID || "00000000-0000-4000-8000-000000000001";

  return {
    async restore() {
      await pool.query(
        "INSERT INTO alliances (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [allianceId, process.env.ASN_ALLIANCE_NAME || "Alliance Security Network"]
      );
      const { rows: servers } = await pool.query(
        "SELECT discord_guild_id, name FROM servers WHERE status = 'active' AND protection_enabled = TRUE"
      );
      for (const server of servers) {
        const config = getServerConfig(server.discord_guild_id);
        config.registered = true;
        serverNames.set(server.discord_guild_id, server.name ?? server.discord_guild_id);
        const { rows } = await pool.query(
          "SELECT module, enabled, settings FROM security_configs WHERE server_id = (SELECT id FROM servers WHERE discord_guild_id = $1)",
          [server.discord_guild_id]
        );
        for (const row of rows) {
          if (row.module === "antinuke") {
            config.antinuke = {
              ...config.antinuke,
              ...row.settings,
              enabled: row.enabled,
              whitelist: new Set(row.settings.whitelist ?? [])
            };
          } else if (row.module === "antiraid") {
            config.antiraid = { ...config.antiraid, ...row.settings, enabled: row.enabled };
          } else if (row.module === "antispam") {
            config.antispam = {
              ...config.antispam,
              ...row.settings,
              enabled: row.enabled,
              whitelist: new Set(row.settings.whitelist ?? [])
            };
          } else if (row.module === "antiphishing") {
            config.antiphishing = row.enabled;
            domainLists.set(server.discord_guild_id, {
              whitelist: new Set(row.settings.whitelist ?? []),
              blacklist: new Set(row.settings.blacklist ?? [])
            });
          } else if (row.module === "antiwebhook") {
            config.antiwebhook = row.enabled;
          } else if (row.module === "antibot") {
            config.antivirusBots = row.enabled;
            approvedBots.set(server.discord_guild_id, new Set(row.settings.botIds ?? []));
          } else if (row.module === "trusted-admins") {
            trustedAdmins.set(server.discord_guild_id, new Set(row.settings.userIds ?? []));
          } else if (row.module === "logging") {
            config.alertChannelId = row.settings.alertChannelId ?? null;
            config.operationsChannels = row.settings.operationsChannels ?? config.operationsChannels;
          } else if (row.module === "globalban") {
            config.globalBanEnabled = row.enabled;
          } else if (row.module === "rank-system") {
            config.rankSystem = {
              ...config.rankSystem,
              ...row.settings,
              roleIds: row.settings.roleIds ?? config.rankSystem.roleIds,
              categoryAccess: row.settings.categoryAccess ?? config.rankSystem.categoryAccess
            };
          } else if (row.module === "anticompromise") {
            config.anticompromise = row.enabled;
          } else if (row.module === "antipermission") {
            config.antipermission = row.enabled;
          }
        }
      }

      const { rows: savedIncidents } = await pool.query(
        "SELECT id, discord_guild_id, incident_type, severity, status, evidence, opened_at FROM incidents WHERE alliance_id = $1 ORDER BY opened_at DESC LIMIT 1000",
        [allianceId]
      );
      incidents.splice(0, incidents.length, ...savedIncidents.map((row) => ({
        id: row.id,
        guildId: row.discord_guild_id,
        type: row.incident_type,
        actorId: row.evidence?.actorId ?? null,
        severity: row.severity,
        status: row.status,
        repeatCount: row.evidence?.repeatCount ?? 1,
        evidence: row.evidence ?? {},
        createdAt: new Date(row.opened_at).toISOString()
      })));

      const { rows: reports } = await pool.query(
        "SELECT id, alliance_id, indicator_type, indicator_hash, confidence, status, evidence, expires_at, created_at FROM threat_reports WHERE alliance_id = $1 AND (expires_at IS NULL OR expires_at > NOW())",
        [allianceId]
      );
      for (const row of reports) {
        const report = row.evidence ?? {};
        report.id = row.id;
        report.type = row.indicator_type;
        report.hash = row.indicator_hash;
        report.status = row.status;
        report.confidence = Number(row.confidence);
        report.createdAt = new Date(row.created_at).toISOString();
        report.expiresAt = row.expires_at?.toISOString() ?? null;
        threatReports.set(row.id, report);
      }

      const { rows: lockStates } = await pool.query(
        "SELECT discord_guild_id, reason, previous, locked_at FROM lockdown_states WHERE status = 'active'"
      );
      for (const row of lockStates) {
        lockdowns.set(row.discord_guild_id, {
          active: true,
          reason: row.reason,
          startedAt: new Date(row.locked_at).toISOString(),
          previous: row.previous
        });
      }

      const { rows: operations } = await pool.query(
        "SELECT id, source_guild_id, operation, status, requested_by, approvals, results, created_at FROM alliance_operations WHERE alliance_id = $1 AND status = 'pending'",
        [allianceId]
      );
      for (const row of operations) {
        pendingApprovals.set(row.id, {
          guildId: row.source_guild_id,
          requestedBy: row.requested_by,
          scope: row.operation,
          status: row.status,
          approvals: new Set(row.approvals ?? []),
          results: row.results ?? [],
          createdAt: new Date(row.created_at).toISOString()
        });
      }

      const { rows: savedGlobalBans } = await pool.query(
        "SELECT id, source_guild_id, requested_by, approvals, results, created_at, status FROM alliance_operations WHERE alliance_id = $1 AND operation = 'global-ban' AND status IN ('active', 'revoking')",
        [allianceId]
      );
      for (const row of savedGlobalBans) {
        if (!row.results?.targetId) {
          logger.error({ banId: row.id }, "Ignoring malformed persisted global ban");
          continue;
        }
        globalBans.set(row.id, {
          id: row.id,
          guildId: row.source_guild_id,
          requestedBy: row.requested_by,
          scope: "global-ban",
          status: row.status,
          approvals: new Set(row.approvals ?? []),
          results: row.results,
          createdAt: new Date(row.created_at).toISOString()
        });
      }
    },

    async saveServerConfig(guild, config) {
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        await connection.query(
          "INSERT INTO alliances (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
          [allianceId, process.env.ASN_ALLIANCE_NAME || "Alliance Security Network"]
        );
        const { rows } = await connection.query(
          `INSERT INTO servers (alliance_id, discord_guild_id, name, status, protection_enabled, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (discord_guild_id) DO UPDATE
           SET alliance_id = EXCLUDED.alliance_id, name = EXCLUDED.name, status = EXCLUDED.status,
               protection_enabled = EXCLUDED.protection_enabled, last_seen_at = NOW()
           RETURNING id`,
          [
            allianceId,
            guild.id,
            guild.name,
            config.registered ? "active" : "inactive",
            config.registered
          ]
        );
        const serverId = rows[0].id;
        const modules = [
          ["antinuke", config.antinuke.enabled, config.antinuke],
          ["antiraid", config.antiraid.enabled, config.antiraid],
          ["antispam", config.antispam.enabled, config.antispam],
          ["antiphishing", config.antiphishing, {
            whitelist: [...(domainLists.get(guild.id)?.whitelist ?? [])],
            blacklist: [...(domainLists.get(guild.id)?.blacklist ?? [])]
          }],
          ["antiwebhook", config.antiwebhook, {}],
          ["antibot", config.antivirusBots, { botIds: [...(approvedBots.get(guild.id) ?? [])] }],
          ["trusted-admins", true, { userIds: [...(trustedAdmins.get(guild.id) ?? [])] }],
          ["logging", Boolean(config.alertChannelId), {
            alertChannelId: config.alertChannelId,
            operationsChannels: config.operationsChannels
          }],
          ["globalban", config.globalBanEnabled, {}],
          ["rank-system", true, config.rankSystem],
          ["anticompromise", Boolean(config.anticompromise), {}],
          ["antipermission", config.antipermission !== false, {}]
        ];
        for (const [module, enabled, settings] of modules) {
          const serialized = module === "antinuke"
            ? { ...settings, whitelist: [...settings.whitelist] }
            : module === "antispam"
              ? { ...settings, whitelist: [...settings.whitelist] }
              : settings;
          await connection.query(
            `INSERT INTO security_configs (server_id, module, enabled, settings, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (server_id, module) DO UPDATE
             SET enabled = EXCLUDED.enabled, settings = EXCLUDED.settings, updated_at = NOW()`,
            [serverId, module, enabled, JSON.stringify(serialized)]
          );
        }
        await connection.query("COMMIT");
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        connection.release();
      }
    },

    async saveIncident(incident) {
      await pool.query(
        "INSERT INTO alliances (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [allianceId, process.env.ASN_ALLIANCE_NAME || "Alliance Security Network"]
      );
      const evidence = {
        ...incident.evidence,
        actorId: incident.actorId,
        repeatCount: incident.repeatCount,
        networkCorrelations: incident.networkCorrelations ?? []
      };
      await pool.query(
        `INSERT INTO incidents
         (id, alliance_id, server_id, discord_guild_id, incident_type, severity, status, confidence, summary, evidence, opened_at, closed_at)
         VALUES ($1, $2, (SELECT id FROM servers WHERE discord_guild_id = $3 AND alliance_id = $2), $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE
         SET severity = EXCLUDED.severity, status = EXCLUDED.status,
             evidence = EXCLUDED.evidence, closed_at = EXCLUDED.closed_at`,
        [
          incident.id,
          allianceId,
          incident.guildId,
          incident.type,
          incident.severity,
          incident.status,
          incident.evidence.score ?? null,
          incident.evidence.summary ?? null,
          JSON.stringify(evidence),
          incident.createdAt,
          incident.status === "resolved" ? new Date().toISOString() : null
        ]
      );
    },

    async saveThreatReport(report) {
      await pool.query(
        "INSERT INTO alliances (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [allianceId, process.env.ASN_ALLIANCE_NAME || "Alliance Security Network"]
      );
      await pool.query(
        `INSERT INTO threat_reports
         (id, alliance_id, indicator_type, indicator_hash, confidence, status, evidence, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (alliance_id, indicator_type, indicator_hash) DO UPDATE
         SET confidence = EXCLUDED.confidence, status = EXCLUDED.status,
             evidence = EXCLUDED.evidence, expires_at = EXCLUDED.expires_at`,
        [
          report.id,
          allianceId,
          report.type,
          report.hash,
          report.confidence ?? 0,
          report.status,
          JSON.stringify(report),
          report.expiresAt ?? null
        ]
      );
    },

    async saveLockdown(guildId, state) {
      await pool.query(
        `INSERT INTO lockdown_states (discord_guild_id, reason, previous, status, locked_at)
         VALUES ($1, $2, $3, 'active', $4)
         ON CONFLICT (discord_guild_id) DO UPDATE
         SET reason = EXCLUDED.reason, previous = EXCLUDED.previous,
             status = 'active', locked_at = EXCLUDED.locked_at`,
        [guildId, state.reason, JSON.stringify(state.previous), state.startedAt]
      );
    },

    async deleteLockdown(guildId) {
      await pool.query("DELETE FROM lockdown_states WHERE discord_guild_id = $1", [guildId]);
    },

    async saveApproval(id, operation) {
      await pool.query(
        "INSERT INTO alliances (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [allianceId, process.env.ASN_ALLIANCE_NAME || "Alliance Security Network"]
      );
      await pool.query(
        `INSERT INTO alliance_operations
         (id, alliance_id, source_guild_id, operation, status, requested_by, approvals, results, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (id) DO UPDATE
         SET status = EXCLUDED.status, approvals = EXCLUDED.approvals,
             results = EXCLUDED.results, updated_at = NOW()`,
        [
          id,
          allianceId,
          operation.guildId,
          operation.scope,
          operation.status,
          operation.requestedBy,
          JSON.stringify([...operation.approvals]),
          JSON.stringify(operation.results ?? [])
        ]
      );
    }
  };
}
