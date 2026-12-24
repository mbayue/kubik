import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "sweep expired relay blobs",
  { minutes: 10 },
  internal.sessions.internalSweepExpiredRelayBlobs,
  {},
);

crons.daily(
  "prune expired history",
  { hourUTC: 3, minuteUTC: 30 },
  internal.retention.internalPruneExpiredHistory,
  {},
);

export default crons;
