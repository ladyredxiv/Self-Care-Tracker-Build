/**
 * The household share file — the format members exchange — plus the pure merge
 * planning that decides what an incoming file changes on this device.
 *
 * Why a file: Spoons has no server and no accounts. Everything lives on the
 * device, and AGENTS.md rules out push infrastructure (local notifications only,
 * no FCM, no Play Services), so there is nothing for devices to sync through.
 * Sharing therefore takes the route backups already take — the OS share sheet —
 * and syncing is an explicit action rather than something that happens in the
 * background.
 *
 * Everything here is keyed on `sharedId` rather than local rowids, so a real sync
 * service could later replace the file exchange without touching the tables or
 * any of this merge logic.
 *
 * Pure: no SQLite, no Expo, no filesystem, so it can be unit-tested directly —
 * see householdFormat.test.ts. All I/O lives in src/household.ts.
 */

import { DayOfWeek, ScheduleType, TimeOfDay } from "../types";

export const HOUSEHOLD_APP_ID = "spoons-household";

/** Bumped when the shape below changes incompatibly. */
export const HOUSEHOLD_FORMAT_VERSION = 1;

/** Identity of the household itself, carried by every share file. */
export interface SharedHousehold {
  id: string;
  name: string;
}

/**
 * A household task as it travels between devices.
 *
 * Reminder settings are deliberately absent: a reminder is a personal
 * arrangement, and sharing one would schedule notifications on a housemate's
 * phone that they never asked for. Each member sets their own.
 */
export interface SharedTask {
  sharedId: string;
  name: string;
  energyCost: number;
  category: string;
  timeOfDay: TimeOfDay;
  scheduleType: ScheduleType;
  daysOfWeek: DayOfWeek[];
  intervalDays: number | null;
  isEssential: boolean;
  icon: string | null;
}

export interface SharedCompletion {
  sharedId: string;
  date: string; // YYYY-MM-DD
  completedAt: string;
  spoonsSpent: number | null;
  /**
   * Opaque, stable identity of the member who did it — NOT their name.
   *
   * This is what decides whether an incoming completion is the recipient's own
   * work coming home from a round trip, and so whether it is charged to their
   * budget. Names can't carry that: two housemates called Sam would each claim
   * the other's chores, and silently lose or gain spoons for them.
   */
  completedById: string;
  /** Their display name when the file was written, for showing on the row. */
  completedBy: string;
}

/**
 * How to reach the household's sync worker, when it has one.
 *
 * This is why a share file is enough to join a syncing household: the recipient
 * gets the endpoint and key by opening the file, and never types either. It also
 * makes the file secret-bearing — anyone holding it can read and write the
 * household's list — which is the tradeoff for not having accounts.
 */
export interface SharedSyncConfig {
  endpoint: string;
  key: string;
}

export interface HouseholdShareFile {
  app: typeof HOUSEHOLD_APP_ID;
  formatVersion: number;
  sharedAt: string;
  household: SharedHousehold;
  /** Who exported it, so a recipient can tell whose list they're being handed. */
  sharedBy: string;
  /** The sharer's member id, which is what lets a rename be picked up. */
  sharedById: string;
  tasks: SharedTask[];
  completions: SharedCompletion[];
  /**
   * Absent on files from a household that shares by file only, and on every file
   * written before sync existed. Optional rather than versioned on purpose: a
   * reader that ignores it still merges the file correctly, so adding it did not
   * need a HOUSEHOLD_FORMAT_VERSION bump.
   */
  sync?: SharedSyncConfig;
}

export type HouseholdParseResult =
  | { ok: true; file: HouseholdShareFile }
  | { ok: false; error: string };

/**
 * Characters that can't be misread aloud or in a screenshot — no l/1, no 0/o.
 * Household ids get passed around by people, not just by files.
 */
const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/**
 * Opaque identifier for a household, a member or a shared task. `random` is
 * injectable so tests get a deterministic id rather than asserting on randomness.
 */
export function randomId(length: number = 12, random: () => number = Math.random): string {
  let id = "";
  for (let i = 0; i < length; i++) {
    id += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length)] ?? ID_ALPHABET[0];
  }
  return id;
}

/**
 * How far back a share file carries completions.
 *
 * The full history would grow without limit and have every member's file
 * carrying every other member's past forever. Nothing downstream needs more than
 * this: interval scheduling only wants the most recent completion, and the
 * progress measures look back 30 days. A chore nobody has touched for longer than
 * the window arrives looking never done, which still leaves it due — a recipient
 * who joined today sees its waiting count start from their join rather than from
 * whenever it was last actually done.
 *
 * Merging never deletes, so a windowed file can't retract history a recipient
 * already holds.
 */
export const HOUSEHOLD_SHARE_WINDOW_DAYS = 120;

/**
 * Length of a sync key, which is the sole credential for a household's data.
 *
 * 20 characters of ID_ALPHABET is about 99 bits — far past guessing, and past
 * the worker's 24-character floor once you count the hyphen-free alphabet. The
 * household id stays 12 because it is meant to be read aloud; this never is.
 */
export const SYNC_KEY_LENGTH = 20;

/** A fresh sync key. `random` is injectable so tests aren't asserting on luck. */
export function randomSyncKey(random: () => number = Math.random): string {
  return randomId(SYNC_KEY_LENGTH, random);
}

export function buildHouseholdShare(input: {
  household: SharedHousehold;
  sharedBy: string;
  sharedById: string;
  tasks: SharedTask[];
  completions: SharedCompletion[];
  sharedAt: string;
  sync?: SharedSyncConfig | null;
}): HouseholdShareFile {
  return {
    app: HOUSEHOLD_APP_ID,
    formatVersion: HOUSEHOLD_FORMAT_VERSION,
    sharedAt: input.sharedAt,
    household: input.household,
    sharedBy: input.sharedBy,
    sharedById: input.sharedById,
    tasks: input.tasks,
    completions: input.completions,
    // Omitted entirely rather than written as null, so a file-only household's
    // share file carries no empty sync block to puzzle over.
    ...(input.sync ? { sync: input.sync } : {}),
  };
}

export function serializeHouseholdShare(file: HouseholdShareFile): string {
  return JSON.stringify(file, null, 2);
}

/** Filename with a sortable local timestamp, safe for Android/iOS filesystems. */
export function householdShareFileName(sharedAt: string): string {
  const stamp = sharedAt.slice(0, 19).replace(/[:T]/g, "-");
  return `spoons-household-${stamp}.json`;
}

const SCHEDULE_TYPES: ScheduleType[] = ["daily", "weekdays", "interval", "once"];
const TIMES_OF_DAY: TimeOfDay[] = ["morning", "afternoon", "evening", "anytime"];

/**
 * Validates an untrusted share file.
 *
 * Unlike a backup this doesn't wipe anything, but it does create tasks and
 * completions, so every field is checked rather than trusted — and every failure
 * produces a message worth putting in front of someone who just opened the wrong
 * file.
 */
export function parseHouseholdShare(text: string): HouseholdParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "That file isn't valid JSON." };
  }

  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "That file doesn't contain a household object." };
  }

  const candidate = raw as Partial<HouseholdShareFile>;

  if (candidate.app !== HOUSEHOLD_APP_ID) {
    return {
      ok: false,
      error: "That isn't a Spoons household file. A backup file won't work here.",
    };
  }

  if (typeof candidate.formatVersion !== "number") {
    return { ok: false, error: "That household file is missing its format version." };
  }

  if (candidate.formatVersion > HOUSEHOLD_FORMAT_VERSION) {
    return {
      ok: false,
      error: `That household file was written by a newer version of Spoons (format ${candidate.formatVersion}). Update the app first.`,
    };
  }

  const household = candidate.household;
  if (
    typeof household !== "object" ||
    household === null ||
    typeof household.id !== "string" ||
    household.id.length === 0 ||
    typeof household.name !== "string" ||
    household.name.length === 0
  ) {
    return { ok: false, error: "That household file doesn't say which household it's for." };
  }

  if (!Array.isArray(candidate.tasks) || !Array.isArray(candidate.completions)) {
    return { ok: false, error: "That household file is missing its task or completion list." };
  }

  const tasks: SharedTask[] = [];
  const known = new Set<string>();
  for (const task of candidate.tasks) {
    const normalised = normaliseSharedTask(task);
    if (!normalised) {
      return { ok: false, error: "That household file contains a task with no id or name." };
    }
    // A sharedId IS the task's identity, so a second claim on one is meaningless
    // and, left in, would breach the unique index and roll the whole merge back.
    // Keeping the first and dropping the rest degrades to a working sync, where
    // rejecting the file would wedge the household with nothing anyone can fix.
    if (known.has(normalised.sharedId)) continue;
    known.add(normalised.sharedId);
    tasks.push(normalised);
  }

  const sharedBy = typeof candidate.sharedBy === "string" ? candidate.sharedBy : "a housemate";
  const sync = normaliseSyncConfig(candidate.sync);

  const completions: SharedCompletion[] = [];
  for (const completion of candidate.completions) {
    const normalised = normaliseSharedCompletion(completion, known);
    // Dropped rather than rejected: a completion for a task the file no longer
    // lists is stale, not malformed, and shouldn't block the rest of the sync.
    if (normalised) completions.push(normalised);
  }

  return {
    ok: true,
    file: {
      app: HOUSEHOLD_APP_ID,
      formatVersion: candidate.formatVersion,
      sharedAt: typeof candidate.sharedAt === "string" ? candidate.sharedAt : "",
      household: { id: household.id, name: household.name },
      sharedBy,
      sharedById: memberIdFrom(candidate.sharedById, sharedBy),
      tasks,
      completions,
      ...(sync ? { sync } : {}),
    },
  };
}

/**
 * Validates an incoming sync config, or returns null to leave the recipient on
 * file-only sharing.
 *
 * Dropped rather than rejected: a file whose sync block is unusable is still a
 * perfectly good task list, and refusing it outright would leave someone unable
 * to sync at all rather than merely unable to sync automatically.
 *
 * HTTPS IS REQUIRED. The sync key travels in an Authorization header, so an
 * http endpoint would hand it to anyone on the network — and this URL arrives
 * inside a file from outside the app, which is precisely the input that must not
 * be trusted to be benign.
 */
export function normaliseSyncConfig(raw: unknown): SharedSyncConfig | null {
  if (typeof raw !== "object" || raw === null) return null;

  const candidate = raw as Partial<SharedSyncConfig>;
  if (typeof candidate.endpoint !== "string" || typeof candidate.key !== "string") return null;
  if (candidate.key.length < SYNC_KEY_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(candidate.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;

  // Stored without a trailing slash so sync.ts can append paths unconditionally.
  return { endpoint: candidate.endpoint.replace(/\/+$/, ""), key: candidate.key };
}

/**
 * A member id, falling back to one derived from the display name.
 *
 * Only reachable from a file written before member ids existed or one edited by
 * hand. The `name:` prefix can never collide with a generated id, so the fallback
 * degrades to the old name-matching behaviour for those files instead of
 * accidentally matching a real member.
 */
function memberIdFrom(raw: unknown, name: string): string {
  if (typeof raw === "string" && raw.length > 0) return raw;
  return `name:${name}`;
}

function normaliseSharedTask(raw: any): SharedTask | null {
  if (typeof raw?.sharedId !== "string" || raw.sharedId.length === 0) return null;
  if (typeof raw?.name !== "string" || raw.name.trim().length === 0) return null;

  const scheduleType: ScheduleType = SCHEDULE_TYPES.includes(raw.scheduleType)
    ? raw.scheduleType
    : "daily";
  const daysOfWeek = Array.isArray(raw.daysOfWeek)
    ? raw.daysOfWeek.filter(
        (day: unknown): day is DayOfWeek =>
          typeof day === "number" && Number.isInteger(day) && day >= 0 && day <= 6
      )
    : [];

  return {
    sharedId: raw.sharedId,
    name: raw.name.trim(),
    energyCost: typeof raw.energyCost === "number" ? Math.round(raw.energyCost) : 0,
    category: typeof raw.category === "string" && raw.category.length > 0 ? raw.category : "general",
    timeOfDay: TIMES_OF_DAY.includes(raw.timeOfDay) ? raw.timeOfDay : "anytime",
    scheduleType,
    daysOfWeek,
    intervalDays:
      typeof raw.intervalDays === "number" && raw.intervalDays >= 1
        ? Math.floor(raw.intervalDays)
        : null,
    isEssential: !!raw.isEssential,
    icon: typeof raw.icon === "string" && raw.icon.length > 0 ? raw.icon : null,
  };
}

function normaliseSharedCompletion(
  raw: any,
  knownTaskIds: ReadonlySet<string>
): SharedCompletion | null {
  if (typeof raw?.sharedId !== "string" || !knownTaskIds.has(raw.sharedId)) return null;
  if (typeof raw?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) return null;

  const completedBy =
    typeof raw.completedBy === "string" && raw.completedBy.trim().length > 0
      ? raw.completedBy.trim()
      : "a housemate";

  return {
    sharedId: raw.sharedId,
    date: raw.date,
    completedAt: typeof raw.completedAt === "string" ? raw.completedAt : raw.date,
    spoonsSpent: typeof raw.spoonsSpent === "number" ? raw.spoonsSpent : null,
    completedById: memberIdFrom(raw.completedById, completedBy),
    completedBy,
  };
}

/** One line for the confirmation dialog, before anything is written. */
export function describeHouseholdShare(file: HouseholdShareFile): string {
  const tasks = `${file.tasks.length} shared task${file.tasks.length === 1 ? "" : "s"}`;
  const when = file.sharedAt ? file.sharedAt.slice(0, 10) : "an unknown date";
  const line = `"${file.household.name}" — ${tasks}, shared by ${file.sharedBy} on ${when}`;
  // Said out loud because accepting this file is also what points the app at a
  // server, and that shouldn't happen silently just because a list came with it.
  return file.sync ? `${line}\n\nThis household syncs over the internet.` : line;
}

/** A completion ready to insert, with attribution resolved against this device. */
export interface PlannedCompletion {
  sharedId: string;
  date: string;
  completedAt: string;
  spoonsSpent: number | null;
  /** Both null together once it turns out to be this device's own work. */
  completedById: string | null;
  completedBy: string | null;
}

export interface MergePlan {
  /** Shared tasks the file has and this device doesn't. */
  create: SharedTask[];
  /** Shared tasks both have, where the file's definition should be taken. */
  update: SharedTask[];
  completions: PlannedCompletion[];
}

export interface MergeContext {
  /** `sharedId`s of household tasks already on this device. */
  knownTaskIds: ReadonlySet<string>;
  /**
   * This device's own member id, so its work doesn't return as a housemate's.
   * Matched on the id and never on the name: see SharedCompletion.completedById.
   */
  memberId: string;
}

/**
 * What an incoming share file changes locally.
 *
 * The file wins on task definitions. A household list belongs to the household
 * rather than to whoever happens to hold a copy, and with a manual file exchange
 * there's no clock to arbitrate with — so the rule is simply last-sync-wins, and
 * an edit can be overwritten by syncing an older file. Completions merge instead
 * of overwriting: they're facts about things that happened, and the database's
 * one-completion-per-task-per-day index already settles collisions.
 *
 * Tasks the file omits are left alone rather than deleted, because a stale file
 * must not be able to wipe a list.
 */
export function planMerge(file: HouseholdShareFile, context: MergeContext): MergePlan {
  const create: SharedTask[] = [];
  const update: SharedTask[] = [];

  for (const task of file.tasks) {
    if (context.knownTaskIds.has(task.sharedId)) update.push(task);
    else create.push(task);
  }

  const completions: PlannedCompletion[] = file.completions.map((completion) => {
    // Our own completions come back to us on any round trip — through a housemate
    // who synced from us, say. Attributing those to "someone else" would hide
    // them from our own spend, so they're claimed back here. On the member id,
    // never the name: claiming a same-named housemate's chore would charge us
    // spoons we never spent.
    const ours = completion.completedById === context.memberId;
    return {
      sharedId: completion.sharedId,
      date: completion.date,
      completedAt: completion.completedAt,
      spoonsSpent: completion.spoonsSpent,
      completedById: ours ? null : completion.completedById,
      completedBy: ours ? null : completion.completedBy,
    };
  });

  return { create, update, completions };
}

/**
 * What a merge actually wrote. Counted by the applying code rather than taken
 * from the plan, since the uniqueness index silently drops completions already
 * recorded and reporting those as new would overstate every sync.
 */
export interface MergeOutcome {
  created: number;
  updated: number;
  completionsAdded: number;
}

/** What a merge did, for the dialog shown afterwards. */
export function describeMerge(outcome: MergeOutcome, joined: boolean): string {
  const parts: string[] = [];
  if (outcome.created > 0) {
    parts.push(`${outcome.created} new shared task${outcome.created === 1 ? "" : "s"}`);
  }
  if (outcome.updated > 0) {
    parts.push(`${outcome.updated} updated`);
  }
  if (outcome.completionsAdded > 0) {
    parts.push(
      `${outcome.completionsAdded} completion${outcome.completionsAdded === 1 ? "" : "s"}`
    );
  }

  const changes = parts.length > 0 ? parts.join(", ") : "nothing new";
  return joined ? `You're in. Brought over ${changes}.` : `Synced: ${changes}.`;
}
