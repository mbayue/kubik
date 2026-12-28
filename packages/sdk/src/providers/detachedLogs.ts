/**
 * Bounded detached log slicing for token log directories.
 *
 * The canonical implementations live in `guestExec.js`, which consolidates
 * every shared guest-shell subsystem behind one interface; this module keeps
 * the original import path stable for Daytona, Blaxel and Docker guests.
 */
export {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  detachedLogDirForToken,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  wrapDetachedCommandWithLogFiles,
} from "./guestExec.js";
