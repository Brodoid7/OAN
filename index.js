import pino from "pino";
import { config } from "./config.js";
import { createApi } from "./api/server.js";
import { createBot } from "./bot/client.js";

const logger = pino({ level: config.NODE_ENV === "test" ? "silent" : "info" });
const api = createApi({ logger, dashboardToken: config.DASHBOARD_TOKEN });

if (!config.DASHBOARD_TOKEN) {
  logger.warn("DASHBOARD_TOKEN is not set; dashboard data APIs are disabled");
}

if (config.DISCORD_TOKEN) {
  createBot({ token: config.DISCORD_TOKEN, logger });
} else {
  logger.warn("DISCORD_TOKEN is not set; Discord gateway disabled");
}

await api.listen({ port: config.API_PORT, host: "0.0.0.0" });
logger.info({ port: config.API_PORT }, "Alliance Security API listening");
