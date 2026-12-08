import test from "node:test";
import assert from "node:assert/strict";
import { commands } from "../src/bot/commands.js";

test("all slash command definitions serialize without schema errors", () => {
  const definitions = commands.map((command) => command.toJSON());
  const names = new Set(definitions.map((command) => command.name));
  assert.ok(names.has("antinuke"));
  assert.ok(names.has("antiraid"));
  assert.ok(names.has("alliance"));
  assert.ok(names.has("intel"));

  const antiraid = definitions.find((command) => command.name === "antiraid");
  const verification = antiraid.options.find((option) => option.name === "verification");
  assert.ok(verification);
  assert.deepEqual(
    verification.options[0].choices.map((choice) => choice.value),
    ["disabled", "high", "very_high"]
  );

  const setup = definitions.find((command) => command.name === "setup");
  assert.ok(setup.options.some((option) => option.name === "channels"));

  const globalBan = definitions.find((command) => command.name === "globalban");
  assert.ok(globalBan);
  assert.deepEqual(
    globalBan.options.map((option) => option.name),
    ["enable", "disable", "status", "propose", "approve", "revoke", "pending", "list"]
  );
  const ranks = definitions.find((command) => command.name === "ranks");
  assert.ok(ranks);
  assert.deepEqual(
    ranks.options.map((option) => option.name),
    ["configure", "category", "category-clear", "preview", "apply", "restore", "status"]
  );
  assert.equal(globalBan.default_member_permissions, null);
});
