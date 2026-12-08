export const incidents = [];
export const serverConfigs = new Map();
export const serverNames = new Map();
export const backups = new Map();
export const lockdowns = new Map();
export const staff = new Map();
export const trustedAdmins = new Map();
export const approvedBots = new Map();
export const threatReports = new Map();
export const globalBans = new Map();
export const domainLists = new Map();
export const pendingApprovals = new Map();
export const monitoringState = {
  connected: false,
  connectedAt: null,
  connectedGuildIds: new Set()
};

export function getServerConfig(guildId) {
  if (!serverConfigs.has(guildId)) {
    serverConfigs.set(guildId, {
      registered: false,
      antinuke: {
        enabled: true,
        threshold: 3,
        windowSeconds: 15,
        responseMode: "alert",
        autoLockdown: false,
        whitelist: new Set()
      },
      antiraid: {
        enabled: true,
        threshold: 12,
        windowSeconds: 30,
        accountAgeDays: 7,
        autoLockdown: false,
        verificationMode: "disabled",
        originalVerificationLevel: null
      },
      antispam: {
        enabled: true,
        messageLimit: 8,
        mentionLimit: 5,
        duplicate: true,
        windowSeconds: 10,
        responseMode: "delete",
        whitelist: new Set()
      },
      antiphishing: false,
      antiwebhook: true,
      antivirusBots: true,
      anticompromise: true,
      antipermission: true,
      lockdown: false,
      globalBanEnabled: false,
      rankSystem: {
        roleIds: {},
        categoryAccess: {},
        applied: false,
        snapshot: null
      },
      alertChannelId: null,
      operationsChannels: { categoryId: null, channelIds: {} }
    });
  }
  return serverConfigs.get(guildId);
}

export function createIncident({ guildId, type, actorId, severity = "high", evidence = {} }) {
  const existing = incidents.find((incident) =>
    incident.guildId === guildId &&
    incident.type === type &&
    incident.actorId === (actorId ?? null) &&
    incident.status === "open" &&
    Date.now() - Date.parse(incident.createdAt) < 60_000
  );
  if (existing) {
    existing.repeatCount = (existing.repeatCount ?? 1) + 1;
    existing.lastSeenAt = new Date().toISOString();
    existing.evidence = { ...existing.evidence, ...evidence };
    return existing;
  }

  const relatedIncidents = actorId
    ? incidents.filter((incident) =>
      incident.actorId === actorId &&
      incident.guildId !== guildId &&
      incident.status === "open" &&
      Date.now() - Date.parse(incident.createdAt) < 5 * 60_000
    )
    : [];
  const networkCorrelations = relatedIncidents.map((related) => ({
    incidentId: related.id,
    guildId: related.guildId,
    type: related.type
  }));
  const incident = {
    id: crypto.randomUUID(),
    guildId,
    type,
    actorId: actorId ?? null,
    severity,
    status: "open",
    repeatCount: 1,
    networkCorrelations,
    evidence,
    createdAt: new Date().toISOString()
  };
  for (const related of relatedIncidents) {
    related.networkCorrelations ??= [];
    related.networkCorrelations.push({ incidentId: incident.id, guildId, type });
  }
  incidents.unshift(incident);
  return incident;
}
