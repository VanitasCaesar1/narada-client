// The scenarios beyond the nine checks (design, Testing → "Scenarios beyond the nine checks").
import type { Scenario } from "../context.ts";
import { coldStart1000 } from "./cold-start-1000.ts";
import { firstRender } from "./first-render.ts";
import { followerEdit } from "./follower-edit.ts";
import { hiddenLeader } from "./hidden-leader.ts";
import { websocketRefused } from "./websocket-refused.ts";

export const EXTRAS: readonly Scenario[] = [followerEdit, coldStart1000, firstRender, websocketRefused, hiddenLeader];
