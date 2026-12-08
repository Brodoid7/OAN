import test from "node:test";
import assert from "node:assert/strict";
import pino from "pino";
import { createApi } from "../src/api/server.js";
import { getServerConfig, serverConfigs, serverNames } from "../src/state.js";

test("health and status endpoints respond", async () => {
  const token = "local-test-dashboard-token-0123456789abcdef";
  const app = createApi({
    logger: pino({ level: "silent" }),
    dashboardToken: token
  });
  await app.ready();

  const health = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().status, "ok");

  const dashboard = await app.inject({ method: "GET", url: "/" });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /Network overview/);

  const unauthorized = await app.inject({ method: "GET", url: "/api/status" });
  assert.equal(unauthorized.statusCode, 401);

  const status = await app.inject({
    method: "GET",
    url: "/api/status",
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().monitoring, "offline");
  assert.equal(status.json().protectedServers, 0);

  await app.close();
});

test("dashboard data is unavailable until a strong token is configured", async () => {
  const app = createApi({
    logger: pino({ level: "silent" }),
    dashboardToken: ""
  });
  await app.ready();

  const status = await app.inject({ method: "GET", url: "/api/status" });
  assert.equal(status.statusCode, 503);
  assert.match(status.json().error, /DASHBOARD_TOKEN/);

  await app.close();
});

test("dashboard server and module metrics reflect registered server state", async () => {
  const token = "local-test-dashboard-token-0123456789abcdef";
  const guildId = "dashboard-test-server";
  const config = getServerConfig(guildId);
  config.registered = true;
  config.antinuke.enabled = false;
  serverNames.set(guildId, "Test Alliance Server");
  const app = createApi({
    logger: pino({ level: "silent" }),
    dashboardToken: token
  });
  await app.ready();

  try {
    const headers = { authorization: `Bearer ${token}` };
    const status = await app.inject({ method: "GET", url: "/api/status", headers });
    assert.equal(status.json().protectedServers, 1);
    assert.equal(
      status.json().modules.find((module) => module.name === "Anti-Nuke").status,
      "disabled"
    );

    const servers = await app.inject({ method: "GET", url: "/api/servers", headers });
    assert.equal(servers.json().servers[0].name, "Test Alliance Server");
    assert.equal(servers.json().servers[0].protections.antiNuke, false);
  } finally {
    serverConfigs.delete(guildId);
    serverNames.delete(guildId);
    await app.close();
  }
});
