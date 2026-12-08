const { Events } = require("discord.js");
const db = require("./db");
const { isAdmin, isGlobalMod, isOwner, isStaff } = require("./util");
const commandRegistry = require("./commands");

const activeModules = [
  "applications",
  "appeals",
  "banlookup",
  "bulletin",
  "hr",
  "messages",
  "partnership",
  "tickets",
  "welcome"
];

const activeCommandNames = new Set([
  "apps",
  "appeals",
  "autoresponse",
  "avatar",
  "ban",
  "afk",
  "bulletin",
  "help",
  "hr",
  "infract",
  "infractions",
  "investigation",
  "kick",
  "partnership",
  "promote",
  "purge",
  "queue",
  "resume",
  "serverinfo",
  "shutdown",
  "skip",
  "staff",
  "staffprofile",
  "startup",
  "stop",
  "suspend",
  "ticket",
  "timeout",
  "trainee",
  "unsuspend",
  "userinfo",
  "volume",
  "welcome",
  "whitelist",
  "play",
  "pause",
  "ping"
]);

const commands = commandRegistry
  .filter((command) => activeCommandNames.has(command.data.name))
  .map((command) => {
    command.commandName = `guardian-${command.data.name}`;
    command.data.setName(command.commandName);
    return command;
  });
const commandsByName = new Map(commands.map((command) => [command.commandName, command]));

function isAllowed(command, interaction, rankAuthorized = false) {
  const permissions = {
    owner: isOwner(interaction.user.id),
    globalmod: isGlobalMod(interaction.member),
    guildowner: isOwner(interaction.user.id) || interaction.user.id === interaction.guild.ownerId,
    admin: isAdmin(interaction.member) || rankAuthorized,
    staff: isStaff(interaction.member) || rankAuthorized
  };
  return command.perm ? permissions[command.perm] ?? true : true;
}

function respondToError(interaction, logger, error) {
  logger.error(
    { error: error.message, commandName: interaction.commandName },
    "Guardian compatibility command failed"
  );
  const response = { content: "❌ Something went wrong.", ephemeral: true };
  const reply = interaction.deferred || interaction.replied
    ? interaction.followUp(response)
    : interaction.reply(response);
  reply.catch((replyError) => {
    logger.error({ error: replyError.message }, "Could not report Guardian command failure");
  });
}

function install(client, logger, authorizeRank = () => null) {
  for (const moduleName of activeModules) {
    require(`./${moduleName}`)(client);
  }

  require("./music").init(client).catch((error) => {
    logger.error({ error: error.message }, "Guardian music initialization failed");
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || !interaction.commandName.startsWith("guardian-")) return;
    if (!interaction.guild) {
      return interaction.reply({
        content: "This command must be used inside a server.",
        ephemeral: true
      });
    }

    if (db.isBlacklisted(interaction.user.id) && !isOwner(interaction.user.id)) {
      return interaction.reply({
        content: "🚫 You are blacklisted from this bot.",
        ephemeral: true
      });
    }

    const command = commandsByName.get(interaction.commandName);
    if (!command) return;
    const rankAccess = authorizeRank(interaction, command);
    if (rankAccess && !rankAccess.allowed) {
      return interaction.reply({
        content: `⛔ This command requires ${rankAccess.minimumRankLabel} rank or higher.`,
        ephemeral: true
      });
    }
    if (!isAllowed(command, interaction, Boolean(rankAccess?.allowed))) {
      return interaction.reply({
        content: `⛔ This command requires **${command.perm}** access.`,
        ephemeral: true
      });
    }

    try {
      await command.run(interaction);
    } catch (error) {
      respondToError(interaction, logger, error);
    }
  });
}

module.exports = {
  commands: commands.map((command) => command.data),
  install
};
