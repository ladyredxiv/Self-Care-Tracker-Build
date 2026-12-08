/**
 * Household sync over the network: the transport that replaces passing files
 * around by hand, for households that have set a worker up.
 *
 * This module is TRANSPORT ONLY. It does not decide what a merge means — it
 * fetches other members' snapshots, hands each one to the same
 * parseHouseholdShare and applyHouseholdShare the file route uses, and pushes
 * this device's snapshot back. Everything in utils/householdFormat.ts stays
 * untouched and remains the single definition of what a household is; that was
 * the point of keying the format on `sharedId` rather than on local rowids.
 *
 * The file route in src/household.ts is NOT replaced and must keep working. It
 * is how sync gets bootstrapped (the endpoint and key travel in a share file),
 * and it is the fallback when there is no worker or no internet.
 *
 * Nothing here pushes. Sync happens when the app comes to the foreground and
 * when someone taps "Sync now" — never while the app is closed, which would
 * need FCM and Play Services and is ruled out by AGENTS.md.
 *
 * No new dependencies: `fetch` and `AbortController` are both built in, which is
 * what keeps this shippable as an OTA update under the appVersion runtime policy.
 */

import { getHousehold, setHouseholdSync } from "./db/database";
import { applyHouseholdShare, buildShareForHousehold } from "./db/selectors";
import {
  HouseholdShareFile,
  MergeOutcome,
  parseHouseholdShare,
  randomSyncKey,
  serializeHouseholdShare,
} from "./utils/householdFormat";

/**
 * How long to wait on the worker before giving up.
 *
 * Short on purpose: this runs on app open, and a sync that hangs would hold up
 * a screen someone is trying to read. Failing is cheap — the next foreground
 * tries again, and nothing is lost by a skipped round.
 */
const TIMEOUT_MS = 12_000;

export type SyncResult =
  | {
      status: "ok";
      /** How many housemates' snapshots were read and merged. */
      pulled: number;
      outcome: MergeOutcome;
      /** Problems with individual snapshots that didn't stop the rest. */
      warnings: string[];
    }
  | { status: "not-configured" }
  | { status: "error"; error: string };

/** Whether this device has somewhere to sync to. Both fields or neither. */
export function isSyncConfigured(): boolean {
  const household = getHousehold();
  return !!household?.syncEndpoint && !!household?.syncKey;
}

/**
 * Turns sync on for this household and returns the generated key.
 *
 * The key is generated here rather than typed, and is never the household id —
 * that is built to be read aloud and screenshotted, which is the opposite of a
 * secret. It reaches the other devices inside the next share file.
 */
export function enableSync(endpoint: string): { ok: true; key: string } | { ok: false; error: string } {
  const household = getHousehold();
  if (!household) return { ok: false, error: "This device isn't in a household yet." };

  const trimmed = endpoint.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: "That doesn't look like a web address." };
  }
  // The key rides in an Authorization header, so plain http would hand it to
  // anyone on the network. Refused rather than warned about.
  if (url.protocol !== "https:") {
    return { ok: false, error: "The address has to start with https:// so the key stays private." };
  }

  // An existing key is kept: rotating it would silently cut off every housemate
  // who hasn't been sent a new share file yet. Rotation is its own action.
  const key = household.syncKey ?? randomSyncKey();
  setHouseholdSync({ endpoint: trimmed, key });
  return { ok: true, key };
}

/** A fresh key, cutting off anyone who hasn't had the new share file. */
export function rotateSyncKey(): { ok: true; key: string } | { ok: false; error: string } {
  const household = getHousehold();
  if (!household?.syncEndpoint) return { ok: false, error: "Sync isn't set up on this device." };

  const key = randomSyncKey();
  setHouseholdSync({ endpoint: household.syncEndpoint, key });
  return { ok: true, key };
}

/**
 * Stops syncing and removes this device's snapshot from the worker.
 *
 * The delete is best-effort: if it fails there is a stale snapshot left behind,
 * which is untidy but harmless — housemates would merge a list that no longer
 * changes, and merging never deletes anything they hold. Blocking the local
 * change on a network call would be worse.
 */
export async function disableSync(): Promise<void> {
  const household = getHousehold();
  if (!household?.syncEndpoint || !household?.syncKey) return;

  try {
    await request(household.syncEndpoint, household.syncKey, `/sync/${household.memberId}`, {
      method: "DELETE",
    });
  } catch (err) {
    console.warn("Couldn't remove this device's snapshot:", err);
  }
  setHouseholdSync(null);
}

/**
 * One full round: read everyone else's snapshot, merge them, then publish ours.
 *
 * PULL BEFORE PUSH, deliberately. The snapshot we publish is built from the
 * database after merging, so it carries everything this device knows rather than
 * only its own work. That makes any single snapshot sufficient to catch a third
 * device up, instead of it needing to collect one from every member.
 */
export async function syncNow(): Promise<SyncResult> {
  const household = getHousehold();
  if (!household?.syncEndpoint || !household?.syncKey) return { status: "not-configured" };

  const { syncEndpoint: endpoint, syncKey: key } = household;
  const outcome: MergeOutcome = { created: 0, updated: 0, completionsAdded: 0 };
  const warnings: string[] = [];
  let pulled = 0;

  try {
    const body = await request(endpoint, key, "/sync", { method: "GET" });
    const members = Array.isArray(body?.members) ? body.members : [];

    // Applied in the order the worker returned them, which is oldest write
    // first. Task definitions are last-write-wins, so the freshest snapshot has
    // to land last or a stale one would overwrite it.
    for (const member of members) {
      if (!member || typeof member !== "object") continue;
      // Our own snapshot coming back. Skipping it isn't just an optimisation:
      // re-merging it is wasted work, and it can only ever tell us what we
      // already know.
      if (member.memberId === household.memberId) continue;

      const parsed = parseSnapshot(member.share);
      if (!parsed) {
        warnings.push(`Skipped an unreadable snapshot from ${describeMember(member)}.`);
        continue;
      }

      const applied = applyHouseholdShare(parsed, household.memberName);
      if (!applied.ok) {
        // One bad snapshot must not abort the round: the others are still good,
        // and the usual cause is a key shared across two different households.
        warnings.push(applied.error);
        continue;
      }

      pulled += 1;
      outcome.created += applied.outcome.created;
      outcome.updated += applied.outcome.updated;
      outcome.completionsAdded += applied.outcome.completionsAdded;
    }

    // Built after merging, so it reflects the post-merge state. Read fresh from
    // the database rather than reusing anything above, because the merge just
    // changed what a snapshot should say.
    const mine = buildShareForHousehold(new Date().toISOString());
    if (mine) {
      await request(endpoint, key, `/sync/${household.memberId}`, {
        method: "PUT",
        body: serializeHouseholdShare(mine),
      });
    }

    const result: SyncResult = { status: "ok", pulled, outcome, warnings };
    // After the push, so a listener that rebuilds a snapshot can't race the one
    // being written. Only when something actually changed: an unchanged round
    // happens on every app open and must not churn every mounted screen.
    if (syncChangedAnything(result)) emitSyncApplied();
    return result;
  } catch (err) {
    return { status: "error", error: describeError(err) };
  }
}

/** Whether a round actually changed anything locally, i.e. whether to re-derive. */
export function syncChangedAnything(result: SyncResult): boolean {
  if (result.status !== "ok") return false;
  const { created, updated, completionsAdded } = result.outcome;
  return created > 0 || updated > 0 || completionsAdded > 0;
}

const listeners = new Set<() => void>();

/**
 * Fires when a sync has changed the local database, so a mounted screen can
 * reload.
 *
 * Needed because foreground sync finishes *after* the screen is already up, and
 * useFocusEffect doesn't re-run when the app returns from the background — only
 * when screen focus changes. Without this, a chore your housemate ticked lands
 * in the database and stays invisible until you navigate away and back, which
 * looks exactly like sync not working.
 *
 * Returns its own unsubscribe, to be called from the effect's cleanup.
 */
export function onSyncApplied(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitSyncApplied() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err) {
      // One screen's reload throwing must not stop the others from reloading.
      console.warn("Sync listener failed:", err);
    }
  }
}

/**
 * Validates a snapshot from the network with the same parser the file route uses.
 *
 * Re-serialised and re-parsed rather than cast, which looks wasteful and isn't:
 * this JSON came off the internet, the worker stores whatever it is given without
 * understanding it, and parseHouseholdShare is the only thing that knows what a
 * valid share file is. Trusting the shape here would put an unchecked path into
 * the merge that the file route doesn't have.
 */
function parseSnapshot(share: unknown): HouseholdShareFile | null {
  if (typeof share !== "object" || share === null) return null;
  let text: string;
  try {
    text = JSON.stringify(share);
  } catch {
    return null;
  }
  const parsed = parseHouseholdShare(text);
  return parsed.ok ? parsed.file : null;
}

function describeMember(member: any): string {
  const name = member?.share?.sharedBy;
  return typeof name === "string" && name.trim() ? name.trim() : "a housemate";
}

async function request(
  endpoint: string,
  key: string,
  path: string,
  init: { method: string; body?: string }
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`${endpoint}${path}`, {
      method: init.method,
      // The key goes in a header, never in the URL, so it stays out of request
      // logs and out of anything that records paths.
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(await errorMessageFor(response));
    }

    const text = await response.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

/** The worker's own message when it sent one, since those are written to be read. */
async function errorMessageFor(response: Response): Promise<string> {
  try {
    const body = JSON.parse(await response.text());
    if (typeof body?.error === "string" && body.error) return body.error;
  } catch {
    // Not JSON — fall through to the status line.
  }

  if (response.status === 401) return "That sync key was refused.";
  if (response.status === 404) return "That sync address doesn't have Spoons sync on it.";
  return `The sync server returned ${response.status}.`;
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    // AbortError is what a timeout surfaces as, and "Aborted" tells nobody
    // anything useful about what to do next.
    if (err.name === "AbortError") return "The sync server didn't respond in time.";
    return err.message;
  }
  return String(err);
}
