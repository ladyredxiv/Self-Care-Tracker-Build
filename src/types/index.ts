export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday

export type TimeOfDay = "morning" | "afternoon" | "evening" | "anytime";

/**
 * How a task recurs. These are genuinely different kinds of recurrence rather
 * than variations on one:
 *
 * - `daily`    — non-negotiables, due every day.
 * - `weekdays` — tied to the calendar, e.g. therapy homework on Tuesdays.
 * - `interval` — every N days *since last done*, for maintenance like showers or
 *                sheets. Unlike weekdays this can't be lost by being skipped: it
 *                stays due and accrues waiting time, and a week has an odd number
 *                of days so weekday sets can't express "every other day" anyway.
 * - `once`     — a single occurrence that disappears once done.
 */
export type ScheduleType = "daily" | "weekdays" | "interval" | "once";

/** How per-task progress is shown. "recent" is the default because it doesn't punish crashes. */
export type ProgressStyle = "recent" | "streak" | "hidden";

export interface Task {
  id: number;
  name: string;
  energyCost: number;
  category: string;
  timeOfDay: TimeOfDay;
  scheduleType: ScheduleType;
  daysOfWeek: DayOfWeek[]; // only meaningful for "weekdays"; empty = every day
  intervalDays: number | null; // only meaningful for "interval"
  /**
   * Always gets a spoon: allocated before anything else regardless of cost or how
   * long other things have waited. For medication, hygiene — the things that
   * mustn't be crowded out by a long-neglected chore.
   */
  isEssential: boolean;
  /**
   * Optional emoji shown beside the task, for recognising a row at a glance.
   *
   * An emoji rather than a fixed icon set: people track wildly different things,
   * and any list we shipped would be wrong for someone. Emoji also need no asset,
   * no dependency, and so no rebuild.
   */
  icon: string | null;
  reminderEnabled: boolean;
  reminderTime: string | null; // "HH:MM", 24-hour, local time
  createdAt: string;
  /** Household this task is shared with, or null for a task that's only yours. */
  householdId: string | null;
  /**
   * Stable identity for a shared task across devices, null for a personal one.
   *
   * `id` is a rowid and means nothing on anyone else's phone, so everything that
   * travels between members — task edits, completions — is keyed on this instead.
   */
  sharedId: string | null;
}

export interface Completion {
  id: number;
  taskId: number;
  date: string; // YYYY-MM-DD
  completedAt: string;
  /**
   * Spoons this completion actually cost, captured at the time. Recorded rather
   * than derived from the task so editing a cost can't rewrite history.
   */
  spoonsSpent: number | null;
  /**
   * Display name of the household member this completion came in from, or null
   * when it was this device's own user.
   *
   * Null is the load-bearing case: it's what separates "I did this, charge it to my
   * budget" from "a housemate did this, so the task is done but it cost me nothing".
   * Every query that reports personal spend or progress filters on it.
   */
  completedBy: string | null;
  /**
   * That member's opaque id, null exactly when `completedBy` is. Attribution is
   * matched on this rather than the name, which isn't unique and can change.
   */
  completedById: string | null;
}

/**
 * The household this device belongs to, if any.
 *
 * One at a time, deliberately: the spoon budget is personal and a single shared
 * list is the whole point, so nothing ever has to ask which household a task is
 * for. Joining another household requires leaving this one.
 */
export interface Household {
  /** Shared across every member's device; generated once by whoever created it. */
  id: string;
  name: string;
  /**
   * This device's own opaque identity within the household.
   *
   * Separate from the display name on purpose, and the only thing attribution is
   * ever decided on: names aren't unique, so matching on one would have two
   * housemates called Sam each claim the other's chores — and charge themselves
   * spoons they never spent. It also survives a rename.
   */
  memberId: string;
  /** How this device's completions are labelled for the rest of the household. */
  memberName: string;
  createdAt: string;
  /**
   * Where this household's sync worker lives, or null for file-only sharing.
   *
   * Both sync fields are null together: either the household syncs over the
   * network or it exchanges files, and a URL without a key is not a usable
   * halfway state. See src/sync.ts.
   */
  syncEndpoint: string | null;
  /**
   * The household's shared sync secret.
   *
   * NOT the household id, which is built to be read aloud and screenshotted
   * (see randomId's alphabet in utils/householdFormat.ts) and so is the opposite
   * of a secret. This is generated separately, longer, and travels only inside
   * share files.
   */
  syncKey: string | null;
}

export interface DailyBudget {
  date: string; // YYYY-MM-DD
  budget: number;
}

/** How many spoons the day was rated as having gone, 1 (rough) to 5 (great). */
export type DayRating = 1 | 2 | 3 | 4 | 5;

/**
 * What the user said about a day, as opposed to what they did in it.
 *
 * Kept separate from completions and budgets because it records outcome rather
 * than activity — whether the pacing actually worked, which is the only thing that
 * makes overspend patterns interpretable.
 */
export interface DayLog {
  date: string; // YYYY-MM-DD
  /** Whether capacity was confirmed for the day, vs. silently inherited. */
  checkedIn: boolean;
  rating: DayRating | null;
  note: string | null;
}

/**
 * Raw table contents for a backup. Rows stay in their on-disk shape (daysOfWeek as
 * a JSON string, booleans as 0/1) so a restore is a straight reinsert.
 */
export interface DatabaseSnapshot {
  tasks: any[];
  completions: any[];
  dailyBudgets: any[];
  settings: any[];
  /** Optional: absent from backups written before day logs existed. */
  dayLogs?: any[];
  /** Optional: absent from backups written before households existed. */
  household?: any[];
}

export interface TaskWithStatus extends Task {
  completedToday: boolean;
  /**
   * The housemate who completed it today, or null when it was you (or nobody).
   * Their doing it marks the task done without costing you anything.
   */
  completedByOther: string | null;
  /**
   * Spoons *you* logged today, which may be less than energyCost for a partial.
   * Null when a housemate did it, since none of it came out of your day.
   */
  spoonsSpentToday: number | null;
  fitsRemainingBudget: boolean;
  scheduledToday: boolean;
  streak: number;
  /** Completions within the recent window, for the non-punishing progress measure. */
  recentCompletions: number;
  /**
   * Days elapsed since an interval task became due — 0 if due today, or for any
   * other schedule type. Drives both display and budget priority.
   */
  daysWaiting: number;
}
