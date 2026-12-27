// Lets Node run the repo's TypeScript scripts directly (Node 22.18+ strips
// types natively). The SDK sources import each other with ".js" specifiers that
// point at ".ts" files, which Bun resolves but Node does not, so this hook
// retries a failed relative ".js" import as ".ts". Needed for scripts that must
// run under Node instead of Bun, such as the Vercel Sandbox probe and smoke:
//
//   node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/probe-sizes.ts vercel
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const isRelativeJs =
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js");
    if (!isRelativeJs) {
      return nextResolve(specifier, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (originalError) {
      try {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      } catch {
        throw originalError;
      }
    }
  },
});
