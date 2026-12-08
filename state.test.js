import test from "node:test";
import assert from "node:assert/strict";
import { createIncident, incidents } from "../src/state.js";

test("correlates the same actor across distinct guilds", () => {
  const actorId = crypto.randomUUID();
  const firstGuild = crypto.randomUUID();
  const secondGuild = crypto.randomUUID();

  const first = createIncident({
    guildId: firstGuild,
    type: "antinuke:channel-delete",
    actorId
  });
  const second = createIncident({
    guildId: secondGuild,
    type: "antinuke:role-delete",
    actorId
  });

  assert.equal(second.networkCorrelations.length, 1);
  assert.equal(second.networkCorrelations[0].guildId, firstGuild);
  assert.equal(first.networkCorrelations[0].guildId, secondGuild);
  incidents.splice(incidents.indexOf(first), 1);
  incidents.splice(incidents.indexOf(second), 1);
});
