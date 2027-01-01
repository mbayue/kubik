/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as apiKeys from "../apiKeys.js";
import type * as byok from "../byok.js";
import type * as cascade from "../cascade.js";
import type * as counters from "../counters.js";
import type * as crons from "../crons.js";
import type * as explanations from "../explanations.js";
import type * as explanations_nebius from "../explanations/nebius.js";
import type * as explanations_prompt from "../explanations/prompt.js";
import type * as guardrails from "../guardrails.js";
import type * as http from "../http.js";
import type * as leases from "../leases.js";
import type * as ownership from "../ownership.js";
import type * as providers from "../providers.js";
import type * as providers_adapter from "../providers/adapter.js";
import type * as providers_archil from "../providers/archil.js";
import type * as providers_archive from "../providers/archive.js";
import type * as providers_blaxel from "../providers/blaxel.js";
import type * as providers_boat from "../providers/boat.js";
import type * as providers_boxd from "../providers/boxd.js";
import type * as providers_daytona from "../providers/daytona.js";
import type * as providers_docker from "../providers/docker.js";
import type * as providers_executor from "../providers/executor.js";
import type * as providers_instabox from "../providers/instabox.js";
import type * as providers_lateCreateCleanup from "../providers/lateCreateCleanup.js";
import type * as providers_luxor from "../providers/luxor.js";
import type * as providers_modal from "../providers/modal.js";
import type * as providers_nodeRegistry from "../providers/nodeRegistry.js";
import type * as providers_registry from "../providers/registry.js";
import type * as providers_sentry from "../providers/sentry.js";
import type * as providers_smolmachines from "../providers/smolmachines.js";
import type * as providers_sprites from "../providers/sprites.js";
import type * as providers_utf8 from "../providers/utf8.js";
import type * as providers_vercel from "../providers/vercel.js";
import type * as races from "../races.js";
import type * as relayStorage from "../relayStorage.js";
import type * as retention from "../retention.js";
import type * as routing from "../routing.js";
import type * as routing_engine from "../routing/engine.js";
import type * as runner from "../runner.js";
import type * as runs from "../runs.js";
import type * as sessionRunner from "../sessionRunner.js";
import type * as sessions from "../sessions.js";
import type * as validators from "../validators.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  apiKeys: typeof apiKeys;
  byok: typeof byok;
  cascade: typeof cascade;
  counters: typeof counters;
  crons: typeof crons;
  explanations: typeof explanations;
  "explanations/nebius": typeof explanations_nebius;
  "explanations/prompt": typeof explanations_prompt;
  guardrails: typeof guardrails;
  http: typeof http;
  leases: typeof leases;
  ownership: typeof ownership;
  providers: typeof providers;
  "providers/adapter": typeof providers_adapter;
  "providers/archil": typeof providers_archil;
  "providers/archive": typeof providers_archive;
  "providers/blaxel": typeof providers_blaxel;
  "providers/boat": typeof providers_boat;
  "providers/boxd": typeof providers_boxd;
  "providers/daytona": typeof providers_daytona;
  "providers/docker": typeof providers_docker;
  "providers/executor": typeof providers_executor;
  "providers/instabox": typeof providers_instabox;
  "providers/lateCreateCleanup": typeof providers_lateCreateCleanup;
  "providers/luxor": typeof providers_luxor;
  "providers/modal": typeof providers_modal;
  "providers/nodeRegistry": typeof providers_nodeRegistry;
  "providers/registry": typeof providers_registry;
  "providers/sentry": typeof providers_sentry;
  "providers/smolmachines": typeof providers_smolmachines;
  "providers/sprites": typeof providers_sprites;
  "providers/utf8": typeof providers_utf8;
  "providers/vercel": typeof providers_vercel;
  races: typeof races;
  relayStorage: typeof relayStorage;
  retention: typeof retention;
  routing: typeof routing;
  "routing/engine": typeof routing_engine;
  runner: typeof runner;
  runs: typeof runs;
  sessionRunner: typeof sessionRunner;
  sessions: typeof sessions;
  validators: typeof validators;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  actionRetrier: import("@convex-dev/action-retrier/_generated/component.js").ComponentApi<"actionRetrier">;
  cascadeDelete: import("@convex-dev/cascade-delete/_generated/component.js").ComponentApi<"cascadeDelete">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  shardedCounter: import("@convex-dev/sharded-counter/_generated/component.js").ComponentApi<"shardedCounter">;
};
