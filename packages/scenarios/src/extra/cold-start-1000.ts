import type { Scenario } from "../context.ts";
import type { ConnectionView } from "../views.ts";

const ROOMS = 1000;

// A 1,000-room cold start against the server's default rate limits (design, "Scenarios beyond the
// nine checks"). The seed script made the user a member of 1,000 rooms. The scenario starts a
// client with an empty store and waits for the whole inbox; it fails if the client is blocked or
// signed out on the way (a rate limit must slow the sync down, never end it). The time is logged:
// the parent design's goal of 2 s is not asserted yet.
export const coldStart1000: Scenario = {
  name: "cold-start-1000",
  title: "1,000-room cold start",
  needs: [],
  timeoutMs: 360_000,
  async run(t) {
    const seed = t.env.seed?.();
    if (seed === undefined) throw new Error("this scenario needs the seed: run `node tools/server/seed.ts` first (it writes tools/server/.seed.json)");
    t.expect(seed.rooms.coldRooms.length === ROOMS, `the seed has ${ROOMS} cold rooms, found ${seed.rooms.coldRooms.length}`);
    const host = await t.host();
    const began = Date.now();
    await t.startOnline(host, seed.users.cold);
    await host.waitFor("inbox", "inbox_room_count_at_least", { params: { count: ROOMS }, timeoutMs: 300_000 });
    const seconds = (Date.now() - began) / 1000;
    t.log(`the first sync of ${ROOMS} rooms took ${seconds.toFixed(1)} s`);
    const inbox = await host.inbox();
    t.expectEqual(inbox.rooms.length, ROOMS, "the rooms in the inbox");
    const connection = await host.read<ConnectionView>("connection");
    t.expect(connection.state === "online", `the client is still online (${JSON.stringify(connection)})`);
  },
};
