# Design: a personal wiki is a brain on your computer

Status: proposed, 2026-12-07. Decided: the target (below), the fallback, an opt-in rollout one person at a time.

## The model

**Every wiki is a brain: a git repository and the team server's code (search, upkeep, repo sync, links) on a computer. The apps are clients that keep a copy to read offline.**

- A team's brain runs on the team's computer (as now, "A team on its own computer" in architecture.md).
- A person's brain runs on **their own computer**: a team of one, with the same code.
- **One computer can run several brains**: your personal brain and the brains of the teams you own or administer.
- **Without a connected computer** (iPhone only), a personal wiki stays in the encrypted store on the gateway, as today. It's the fallback, not a second model: no new wiki feature is built for it alone; such a person gets the brain once they connect a computer.

Why: personal and team wikis have been two systems (encrypted store and phones vs a git checkout on a server), and every feature was built twice and drifted (repo layouts, path rules, link rules, merges, upkeep). With one model, a feature exists once.

## What stays, what moves

The gateway's `PersonalStore` does two jobs today. They split:

| | Stays in the gateway | Comes from the person's wiki backend |
|---|---|---|
| | Per-person keys and what they seal: routine secrets, repo tokens, voice prints, the work-session queue (`seal`, `open`, `sealBytes`, `openBytes`, `openWithKey`) | Pages and transcripts: `sync`, `changesSince`, `pages`, `readPage`, `reader`, `transcript`, `serverWrite`, `serverDelete`, `forget` |

`PersonalWiki` becomes an interface with two implementations:

- `StoreWiki`: today's encrypted pages in Convex (the fallback; unchanged code).
- `BrainWiki`: the person's brain, reached like a team server (`TeamLink`, through the runner's relay, `computer://…`).

Every caller (the app sync route, MCP, briefs, work sessions, the `me` page, the personal worker) asks `personalWiki(uid)` for the right one. **The app's sync API stays the same** (`POST /v1/app/personal/sync`), so moving a person to a brain needs no new app build; the gateway forwards their sync to their brain.

## The brain, for one person

The team server (`team/`) gains what the personal store does that a team server doesn't:

- **Device sync** (`POST /v1/personal/sync`): the same contract as the store's: ops from a device, per-device origin, a sequence number, deletions as tombstones, living pages merged with `tryMergeLiving` (Ambient's own pages) and pages Ambient didn't write kept whole (`spec/src/adopted.ts`). The state (seq, origins, tombstones) lives in the brain's SQLite next to the git checkout; every accepted change is a commit.
- **Transcripts** (`raw/`), served to their owner only.
- **Personal upkeep** stays in the gateway's personal worker, which already sends every model call to the person's own computer. It reads and writes through `PersonalWiki`, so it serves a brain as it serves the store; no second upkeep is built. (The brain's own nightly `consolidate` is a team's.)
- **The repo**: a personal brain connects its repo the way a team brain does (`/v1/repo`): its git checkout *is* the wiki, read as it is. The store's repo mirror (`gateway/src/repos/personal.ts`, the "top" layout from #138) stays for store users only.
- **Another repo**: connecting a repo that shares no history with the wiki makes it the wiki, for a team or a person alike. The pages the old repo brought in leave (the old repo still has them). Ambient's own records (notes, sessions, transcripts, decisions, `me`) stay and go into the new one; the app's "this repo has files" question says how many leave (#150).
- **Access**: only its owner's tokens (the gateway signs them for that person and that brain, `purpose` as for teams). No team member, admin or bot of a team reaches it.

## Several brains on one computer

The runner runs one brain today (`ambient-team.service`, `/var/lib/ambient-team`, one port). It becomes a list:

- The gateway's host sync answers `brains: [{ id, kind: "team" | "personal", name, version, sha256 }]` in place of `teamBrain` (old runners keep getting `teamBrain` for a team computer).
- One unit per brain, `ambient-brain@<id>.service`, data in `/var/lib/ambient-brain/<id>`, its own port on 127.0.0.1, its own secret.
- **Its own Linux user per personal brain** (`ambient-b-<id8>`), data mode 0700. Bots run as the routine user (or in containers) and so can't read a personal brain's files, even on a computer that also serves a team.
- The relay addresses a brain as `computer://<hostId>/<brainId>`; `computer://<hostId>` keeps meaning the one team brain for old addresses.
- Health: each brain answers `/health`; the runner reports each, the app shows each.

**Which computer may run a personal brain:** the person's own computer (`routineHosts.userId` is theirs). A team's shared computer only if its person explicitly chooses it for their own space (the rule for bots since core #121). A team brain runs where it runs now: the team's computer, by default its owner's.

## Moving a person (opt-in)

`users.personalBrain = { hostId, brainId, state: "moving" | "live", movedAt }` (Convex). Steps, one person at a time:

1. **Start the brain** on their computer (the runner starts it on the next sync). Only a computer that's on (seen in the last 10 minutes, a server rather than a laptop that sleeps) with runner 0.21.0 or newer.
2. **Copy** every page and transcript from the store into the brain (`admin personal brain <user>`): one batch, as the store has them, with their hashes. The brain's git gets one commit "moved from the encrypted store".
3. **Check**: page count and every hash equal on both sides; the brain's search answers.
4. **Switch**: `state: "live"`. From then on every personal call goes to the brain; the devices' sync continues against the same seq (the brain takes over the store's seq), so devices notice nothing.
5. **Keep the store as the backup** behind the brain: after each pass of the personal worker, what changed in the brain is written into the encrypted store, so a computer that dies takes no page with it, and the way back (`admin personal brain <user> --back`) only carries what changed since. A backup a day old is a health alert.
6. **A connected repo**: the store's mirror is disconnected and the brain connects the same repo (two-way, as it is). Ambient's own files in it from the mirror (`.ambient/`) are removed in that first commit.

The first person is one with their own computer and a repo of their own; then others one at a time, then a switch in the app ("Keep my wiki on my computer").

## When the computer is off

As for teams: reads and syncs fail with "your computer isn't reachable", the apps show their offline copy, and notes queue on the devices and go in when it's back. Ambient's chat and MCP say the wiki is on a computer that's off, instead of answering from nothing.

## Privacy

The store keeps pages encrypted with a key the gateway holds. A brain keeps them in plain files on the person's computer, readable by root and its own user there (not by the routine user, so not by bots). That's "your data is on your computer", the same as a team brain. The store stays as the encrypted backup behind the brain (see "Moving a person"), so the gateway keeps holding an encrypted copy, as it does today, and a computer that dies takes nothing with it.

## Order of work

1. `PersonalWiki` interface, `StoreWiki` = today's code moved (no behaviour change). (#145)
2. The sync shared (`wiki/src/personal-sync.ts` over a `PagePort`), the store and a brain each implementing it; the team server as a person's brain: device sync, transcripts, owner-only access; one contract test against both. (#147)
3. Runner and gateway: several brains per computer, a Linux user per personal brain, relay addresses.
4. `BrainWiki`, `users.personalBrain`, the move command with its check and way back; the personal worker through `PersonalWiki`.
5. Move the first person; then the app switch.
6. Apps: graph links read on the device (a Swift twin of `wiki/src/body-links.ts`, cross-checked against it in `scripts/test-core-linux.sh`), so the graph works for any wiki without asking the server.

## Open questions

- Upkeep cadence in the brain: after quiet periods like today, or every N minutes?
- Several personal computers (a laptop and a VPS): one brain, on the one the person picks; the others are clients.
- What Ambient's chat does with a personal wiki whose computer is off for days.
