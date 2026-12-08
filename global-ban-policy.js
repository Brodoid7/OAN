export function getParticipatingGlobalBanGuildIds(serverConfigs) {
  return [...serverConfigs.entries()]
    .filter(([, config]) => config.registered && config.globalBanEnabled)
    .map(([guildId]) => guildId);
}

export function findActiveGlobalBan(globalBans, targetId) {
  return [...globalBans.values()].find((ban) =>
    ban.status === "active" && ban.results?.targetId === targetId
  );
}

export function isUnknownBanError(error) {
  return error?.code === 10026 || error?.rawError?.code === 10026;
}

export function isDefinitiveBanFailure(error) {
  const code = Number(error?.code ?? error?.rawError?.code);
  return [50001, 50013, 50035].includes(code);
}
