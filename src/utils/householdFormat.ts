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
  /** Member who did it. Always named in the file, even for the sharer's own. */
  completedBy: string;
}

export interface HouseholdShareFile {
  app: typeof HOUSEHOLD_APP_ID;
  formatVersion: number;
  sharedAt: string;
  household: SharedHousehold;
  /** Who exported it, so a recipient can tell whose list they're being handed. */
  sharedBy: string;
  tasks: SharedTask[];
  completions: SharedCompletion[];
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
 * Opaque identifier for a household or a shared task. `random` is injectable so
 * tests get a deterministic id rather than asserting on randomness.
 */
export function randomId(length: number = 12, random: () => number = Math.random): string {
  let id = "";
  for (let i = 0; i < length; i++) {
    id += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length)] ?? ID_ALPHABET[0];
  }
  return id;
}

export function buildHouseholdShare(input: {
  household: SharedHousehold;
  sharedBy: string;
  tasks: SharedTask[];
  completions: SharedCompletion[];
  sharedAt: string;
}): HouseholdShareFile {
  return {
    app: HOUSEHOLD_APP_ID,
    formatVersion: HOUSEHOLD_FORMAT_VERSION,
    sharedAt: input.sharedAt,
    household: input.household,
    sharedBy: input.sharedBy,
    tasks: input.tasks,
    completions: input.completions,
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
  for (const task of candidate.tasks) {
    const normalised = normaliseSharedTask(task);
    if (!normalised) {
      return { ok: false, error: "That household file contains a task with no id or name." };
    }
    tasks.push(normalised);
  }

  const known = new Set(tasks.map((t) => t.sharedId));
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
      sharedBy: typeof candidate.sharedBy === "string" ? candidate.sharedBy : "a housemate",
      tasks,
      completions,
    },
  };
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

  return {
    sharedId: raw.sharedId,
    date: raw.date,
    completedAt: typeof raw.completedAt === "string" ? raw.completedAt : raw.date,
    spoonsSpent: typeof raw.spoonsSpent === "number" ? raw.spoonsSpent : null,
    completedBy:
      typeof raw.completedBy === "string" && raw.completedBy.trim().length > 0
        ? raw.completedBy.trim()
        : "a housemate",
  };
}

/** One line for the confirmation dialog, before anything is written. */
export function describeHouseholdShare(file: HouseholdShareFile): string {
  const tasks = `${file.tasks.length} shared task${file.tasks.length === 1 ? "" : "s"}`;
  const when = file.sharedAt ? file.sharedAt.slice(0, 10) : "an unknown date";
  return `"${file.household.name}" — ${tasks}, shared by ${file.sharedBy} on ${when}`;
}

/** A completion ready to insert, with attribution resolved against this device. */
export interface PlannedCompletion extends Omit<SharedCompletion, "completedBy"> {
  /** Null once it turns out to be this device's own work. */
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
  /** This device's member name, so its own work doesn't return as a housemate's. */
  memberName: string;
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

  const completions = file.completions.map(({ completedBy, ...rest }) => ({
    ...rest,
    // Our own completions come back to us on any round trip — through a housemate
    // who synced from us, say. Attributing those to "someone else" would hide
    // them from our own spend, so they're claimed back here.
    completedBy: completedBy === context.memberName ? null : completedBy,
  }));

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
