// The nine checks of Goal 1, one file each, in the order of the design.
import type { Scenario } from "../context.ts";
import { offlineSend } from "./offline-send.ts";
import { lostResponse } from "./lost-response.ts";
import { sequenceGap } from "./sequence-gap.ts";
import { largeGap } from "./large-gap.ts";
import { forcedResync } from "./forced-resync.ts";
import { dependentWrites } from "./dependent-writes.ts";
import { hiddenElsewhere } from "./hidden-elsewhere.ts";
import { leaderHandoff } from "./leader-handoff.ts";
import { upgrade } from "./upgrade.ts";

export const CHECKS: readonly Scenario[] = [
  offlineSend,
  lostResponse,
  sequenceGap,
  largeGap,
  forcedResync,
  dependentWrites,
  hiddenElsewhere,
  leaderHandoff,
  upgrade,
];
