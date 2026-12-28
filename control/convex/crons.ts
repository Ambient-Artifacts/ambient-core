// Scheduled jobs.
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api.js";

const crons = cronJobs();

// oidc-provider's expired rows (oauth.ts).
crons.hourly("sweep expired OAuth rows", { minuteUTC: 17 }, internal.oauth.sweepExpired, {});
// AI-app clients that registered but never connected (oauth.ts).
crons.hourly("sweep unused OAuth clients", { minuteUTC: 41 }, internal.oauth.sweepUnusedClients, {});
// Bots widgets that went silent: signed out offline, or a phone long off (widgets.ts).
crons.daily("sweep silent widgets", { hourUTC: 3, minuteUTC: 29 }, internal.widgets.sweepSilent, {});

export default crons;
