import test from "node:test";
import assert from "node:assert/strict";
import { commands } from "../src/bot/commands.js";

test("Guardian commands are namespaced and do not replace alliance security handlers", () => {
  const names = commands.map((command) => command.toJSON().name);
  const guardianNames = names.filter((name) => name.startsWith("guardian-"));

  assert.ok(guardianNames.includes("guardian-apps"));
  assert.ok(guardianNames.includes("guardian-ticket"));
  assert.ok(guardianNames.includes("guardian-welcome"));
  assert.ok(guardianNames.includes("guardian-afk"));
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.length <= 100);

  for (const disabledName of [
    "guardian-antinuke",
    "guardian-antiraid",
    "guardian-globalban",
    "guardian-honeypot",
    "guardian-lockdown",
    "guardian-scamguard",
    "guardian-automod",
    "guardian-antiping"
  ]) {
    assert.ok(!names.includes(disabledName), `${disabledName} must not be registered`);
  }
});
