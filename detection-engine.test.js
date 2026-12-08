import test from "node:test";
import assert from "node:assert/strict";
import { DetectionEngine } from "../src/security/detection-engine.js";

test("raises threshold only after repeated actor actions", async () => {
  const engine = new DetectionEngine();
  const event = {
    guildId: "guild-1",
    actorId: "actor-1",
    type: "channel-delete",
    threshold: 3,
    windowSeconds: 15
  };

  assert.equal((await engine.evaluate(event)).status, "normal");
  assert.equal((await engine.evaluate(event)).status, "normal");
  assert.equal((await engine.evaluate(event)).status, "threshold_exceeded");
});

test("does not evaluate events without actor evidence", async () => {
  const engine = new DetectionEngine();
  assert.equal((await engine.evaluate({
    guildId: "guild-1",
    actorId: null,
    type: "role-delete"
  })).status, "insufficient_evidence");
});

test("scores repeated high-impact actions as critical at the configured threshold", async () => {
  const engine = new DetectionEngine();
  const event = {
    guildId: "guild-risk",
    actorId: "actor-risk",
    type: "role-delete",
    threshold: 3,
    windowSeconds: 15,
    points: 30
  };
  await engine.evaluate(event);
  await engine.evaluate(event);
  const result = await engine.evaluate(event);
  assert.equal(result.status, "threshold_exceeded");
  assert.equal(result.score, 90);
  assert.equal(result.tier, "critical");
});
