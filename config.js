import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  DISCORD_TOKEN: z.string().optional(),
  DISCORD_CLIENT_ID: z.string().optional(),
  DISCORD_GUILD_ID: z.string().optional(),
  DASHBOARD_TOKEN: z.string().refine((value) =>
    value.length === 0 || (value.length >= 32 && !/\s/.test(value)), {
    message: "DASHBOARD_TOKEN must be empty or at least 32 characters with no whitespace"
  }).optional(),
  API_PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development")
});

export const config = schema.parse(process.env);
