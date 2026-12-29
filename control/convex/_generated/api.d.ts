/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as asks from "../asks.js";
import type * as attachments from "../attachments.js";
import type * as auth from "../auth.js";
import type * as bots from "../bots.js";
import type * as handovers from "../handovers.js";
import type * as crons from "../crons.js";
import type * as helpEvents from "../helpEvents.js";
import type * as leftovers from "../leftovers.js";
import type * as lib_account from "../lib/account.js";
import type * as lib_helpEvents from "../lib/helpEvents.js";
import type * as lib_service from "../lib/service.js";
import type * as lib_together from "../lib/together.js";
import type * as oauth from "../oauth.js";
import type * as githubApps from "../githubApps.js";
import type * as personAsks from "../personAsks.js";
import type * as personal from "../personal.js";
import type * as push from "../push.js";
import type * as records from "../records.js";
import type * as repos from "../repos.js";
import type * as revisions from "../revisions.js";
import type * as routines from "../routines.js";
import type * as sessionBackups from "../sessionBackups.js";
import type * as sessions from "../sessions.js";
import type * as turns from "../turns.js";
import type * as teams from "../teams.js";
import type * as users from "../users.js";
import type * as voices from "../voices.js";
import type * as wakes from "../wakes.js";
import type * as widgets from "../widgets.js";
import type * as work from "../work.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  asks: typeof asks;
  attachments: typeof attachments;
  auth: typeof auth;
  bots: typeof bots;
  handovers: typeof handovers;
  crons: typeof crons;
  helpEvents: typeof helpEvents;
  leftovers: typeof leftovers;
  "lib/account": typeof lib_account;
  "lib/helpEvents": typeof lib_helpEvents;
  "lib/service": typeof lib_service;
  "lib/together": typeof lib_together;
  oauth: typeof oauth;
  githubApps: typeof githubApps;
  personAsks: typeof personAsks;
  personal: typeof personal;
  push: typeof push;
  records: typeof records;
  repos: typeof repos;
  revisions: typeof revisions;
  routines: typeof routines;
  sessionBackups: typeof sessionBackups;
  sessions: typeof sessions;
  turns: typeof turns;
  teams: typeof teams;
  users: typeof users;
  voices: typeof voices;
  wakes: typeof wakes;
  widgets: typeof widgets;
  work: typeof work;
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

export declare const components: {};
