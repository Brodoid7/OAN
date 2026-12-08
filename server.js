import { timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import {
  incidents,
  lockdowns,
  monitoringState,
  pendingApprovals,
  serverConfigs,
  serverNames,
  threatReports
} from "../state.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));

const moduleDefinitions = [
  { name: "Anti-Nuke", enabled: (config) => Boolean(config.antinuke?.enabled) },
  { name: "Anti-Raid", enabled: (config) => Boolean(config.antiraid?.enabled) },
  { name: "Anti-Spam", enabled: (config) => Boolean(config.antispam?.enabled) },
  { name: "Anti-Phishing", enabled: (config) => Boolean(config.antiphishing) },
  { name: "Anti-Webhook", enabled: (config) => Boolean(config.antiwebhook) },
  { name: "Anti-Bot", enabled: (config) => Boolean(config.antivirusBots) },
  { name: "Anti-Permission", enabled: (config) => config.antipermission !== false }
];

function getRegisteredServers() {
  return [...serverConfigs.entries()].filter(([, config]) => config.registered);
}

function getModuleStatus(servers) {
  return moduleDefinitions.map(({ name, enabled }) => {
    const enabledServers = servers.filter(([, config]) => enabled(config)).length;
    const totalServers = servers.length;
    const status = totalServers === 0
      ? "not configured"
      : enabledServers === totalServers
        ? "enabled"
        : enabledServers > 0
          ? "partial"
          : "disabled";
    return { name, status, enabledServers, totalServers };
  });
}

function tokenMatches(provided, expected) {
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function requireDashboardToken(token) {
  return async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (typeof token !== "string" || token.length < 32 || /\s/.test(token)) {
      return reply.code(503).send({
        error: "Dashboard access is not configured. Set DASHBOARD_TOKEN to a random secret with at least 32 characters."
      });
    }

    const authorization = request.headers.authorization ?? "";
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!match || !tokenMatches(match[1], token)) {
      return reply.code(401).send({ error: "A valid dashboard token is required." });
    }
  };
}

export function createApi({ logger, dashboardToken = process.env.DASHBOARD_TOKEN } = {}) {
  const app = Fastify({ loggerInstance: logger });
  const authenticated = { preHandler: requireDashboardToken(dashboardToken) };

  app.register(fastifyStatic, {
    root: path.join(here, "../../public"),
    prefix: "/"
  });

  app.get("/api/health", async () => ({
    status: "ok",
    timestamp: new Date().toISOString()
  }));

  app.get("/api/status", authenticated, async () => {
    const servers = getRegisteredServers();
    const openIncidents = incidents.filter((incident) => incident.status === "open");
    const approvals = [...pendingApprovals.values()].filter((approval) => approval.status === "pending");
    const reports = [...threatReports.values()];
    const modules = getModuleStatus(servers);

    return {
      protectedServers: servers.length,
      connectedServers: servers.filter(([guildId]) =>
        monitoringState.connected && monitoringState.connectedGuildIds.has(guildId)
      ).length,
      activeIncidents: openIncidents.length,
      criticalIncidents: openIncidents.filter((incident) => incident.severity === "critical").length,
      pendingApprovals: approvals.length,
      confirmedIndicators: reports.filter((report) => report.status === "confirmed").length,
      monitoring: monitoringState.connected ? "active" : "offline",
      connectedAt: monitoringState.connectedAt,
      modules,
      updatedAt: new Date().toISOString()
    };
  });

  app.get("/api/incidents", authenticated, async (request) => {
    const status = typeof request.query?.status === "string" ? request.query.status : null;
    const filtered = status ? incidents.filter((incident) => incident.status === status) : incidents;
    return {
      incidents: [...filtered]
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
        .slice(0, 100)
        .map((incident) => ({
          ...incident,
          serverName: serverNames.get(incident.guildId) ?? incident.guildId
        }))
    };
  });

  app.get("/api/servers", authenticated, async () => {
    const servers = getRegisteredServers();
    return {
      servers: servers.map(([guildId, config]) => ({
        id: guildId,
        name: serverNames.get(guildId) ?? guildId,
        connected: monitoringState.connected && monitoringState.connectedGuildIds.has(guildId),
        lockdown: lockdowns.has(guildId),
        protections: {
          antiNuke: Boolean(config.antinuke?.enabled),
          antiRaid: Boolean(config.antiraid?.enabled),
          antiSpam: Boolean(config.antispam?.enabled),
          antiPhishing: Boolean(config.antiphishing),
          antiWebhook: Boolean(config.antiwebhook),
          antiBot: Boolean(config.antivirusBots),
          antiPermission: config.antipermission !== false
        }
      })).sort((left, right) => left.name.localeCompare(right.name))
    };
  });

  app.get("/api/operations", authenticated, async () => {
    const approvals = [...pendingApprovals.entries()]
      .filter(([, approval]) => approval.status === "pending")
      .map(([id, approval]) => ({
        id,
        guildId: approval.guildId,
        scope: approval.scope,
        requestedBy: approval.requestedBy,
        approvalCount: approval.approvals?.size ?? 0,
        createdAt: approval.createdAt
      }));
    const reports = [...threatReports.values()]
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, 50)
      .map((report) => ({
        id: report.id,
        type: report.type,
        indicator: report.indicator ?? null,
        status: report.status,
        confidence: report.confidence ?? 0,
        createdAt: report.createdAt,
        expiresAt: report.expiresAt ?? null
      }));

    return {
      approvals,
      threatIntelligence: {
        confirmed: reports.filter((report) => report.status === "confirmed").length,
        pendingReview: reports.filter((report) => report.status === "pending_review").length,
        reports
      },
      modules: getModuleStatus(getRegisteredServers())
    };
  });

  return app;
}
