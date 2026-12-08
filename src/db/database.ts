import * as SQLite from "expo-sqlite";
import {
  DatabaseSnapshot,
  DayLog,
  DayOfWeek,
  DayRating,
  Household,
  ScheduleType,
  Task,
  TimeOfDay,
} from "../types";
import {
  MergeOutcome,
  MergePlan,
  randomId,
  SharedCompletion,
  SharedTask,
} from "../utils/householdFormat";

const db = SQLite.openDatabaseSync("selfcare.db");

export const DEFAULT_BUDGET_KEY = "defaultBudget";
export const PROGRESS_STYLE_KEY = "progressStyle";
export const STATUS_NOTIFICATION_KEY = "statusNotification";
export const STATUS_LAST_POSTED_KEY = "statusLastPosted";

export function initDatabase() {
  db.execSync(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      energyCost INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      timeOfDay TEXT NOT NULL DEFAULT 'anytime',
      daysOfWeek TEXT NOT NULL DEFAULT '[]',
      isRecurring INTEGER NOT NULL DEFAULT 1,
      reminderEnabled INTEGER NOT NULL DEFAULT 0,
      reminderTime TEXT,
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS completions (
      id INTEGER PRIMARY KEY NOT NULL,
      taskId INTEGER NOT NULL,
      date TEXT NOT NULL,
      completedAt TEXT NOT NULL,
      FOREIGN KEY (taskId) REFERENCES tasks (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS daily_budgets (
      date TEXT PRIMARY KEY NOT NULL,
      budget INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS day_logs (
      date TEXT PRIMARY KEY NOT NULL,
      checkedIn INTEGER NOT NULL DEFAULT 0,
      rating INTEGER,
      note TEXT,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS household (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      memberId TEXT NOT NULL,
      memberName TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
  `);

  ensureColumn("tasks", "reminderEnabled", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("tasks", "reminderTime", "TEXT");
  ensureColumn("tasks", "intervalDays", "INTEGER");
  ensureColumn("tasks", "isEssential", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("tasks", "icon", "TEXT");
  ensureColumn("tasks", "householdId", "TEXT");
  ensureColumn("tasks", "sharedId", "TEXT");
  ensureColumn("completions", "completedBy", "TEXT");
  ensureColumn("completions", "completedById", "TEXT");
  ensureMemberId();
  // Null on every existing household, which is exactly right: a household that
  // predates sync is a file-sharing household until someone sets sync up.
  ensureColumn("household", "syncEndpoint", "TEXT");
  ensureColumn("household", "syncKey", "TEXT");
  migrateCompletionSpoons();
  migrateToScheduleTypes();
  enforceOneCompletionPerTaskPerDay();

  db.execSync(`CREATE INDEX IF NOT EXISTS idx_completions_date ON completions (date)`);
  // NULLs are distinct in a SQLite unique index, so personal tasks (sharedId NULL)
  // are unaffected while a shared task can only ever land once per device.
  db.execSync(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_sharedId ON tasks (sharedId)`);
}

/**
 * Gives an existing membership row an opaque member id.
 *
 * Only reachable from a build of this feature that predates member ids, where
 * identity was the display name — which let two housemates with the same name
 * claim each other's completions. A membership can't be left without one, since
 * it's what every attribution decision is made on.
 */
function ensureMemberId() {
  if (!ensureColumn("household", "memberId", "TEXT")) return;
  db.runSync(`UPDATE household SET memberId = ? WHERE memberId IS NULL OR memberId = ''`, [
    randomId(),
  ]);
}

/**
 * Records what each completion actually cost, instead of inferring it from the
 * task's present cost.
 *
 * Historical spend used to be SUM(tasks.energyCost) joined to the live task row, so
 * editing a task's cost retroactively rewrote every past day that included it —
 * flipping days between within-budget and over-budget after the fact, and with them
 * the classification the payback analysis rests on.
 *
 * Existing rows are backfilled from current costs, which is the best available
 * guess: that is exactly what they already reported, so the migration changes no
 * displayed number. It only stops future edits from moving the past.
 */
function migrateCompletionSpoons() {
  const added = ensureColumn("completions", "spoonsSpent", "INTEGER");
  if (!added) return;

  db.execSync(`
    UPDATE completions
    SET spoonsSpent = (SELECT energyCost FROM tasks WHERE tasks.id = completions.taskId)
    WHERE spoonsSpent IS NULL
  `);
}

/**
 * Guarantees a task can only be completed once per day.
 *
 * Without this, a double-tap inserted two rows and getEnergySpentByDate's SUM
 * double-counted the energy forever. A UNIQUE table constraint can't be added to
 * an existing table, so we drop any duplicates already on disk (keeping the
 * earliest) and enforce it with a unique index instead.
 */
function enforceOneCompletionPerTaskPerDay() {
  db.execSync(`
    DELETE FROM completions
    WHERE id NOT IN (SELECT MIN(id) FROM completions GROUP BY taskId, date);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_completions_task_date
      ON completions (taskId, date);
  `);
}

/**
 * Adds a column to an existing table only if it isn't already there — portable
 * across SQLite builds that don't support "ADD COLUMN IF NOT EXISTS".
 * Returns whether it actually added the column, so callers can run a one-time
 * backfill without needing a separate migration-version record.
 */
function ensureColumn(table: string, column: string, definition: string): boolean {
  const columns = db.getAllSync<any>(`PRAGMA table_info(${table})`);
  if (columns.some((c) => c.name === column)) return false;
  db.execSync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

/**
 * Introduces the explicit scheduleType, derived from what the old boolean plus
 * weekday list implied:
 *   isRecurring = 0        -> 'once'
 *   no weekdays selected   -> 'daily'
 *   some weekdays selected -> 'weekdays'
 *
 * The backfill runs only on the migration step that adds the column, which is what
 * makes it idempotent — afterwards a task legitimately set to 'daily' is
 * indistinguishable from one that was never migrated.
 *
 * The now-redundant isRecurring column is left in place and kept in sync on write.
 * Dropping it would mean a table rebuild, and the risk of that failing at launch on
 * an app used daily isn't worth the tidiness.
 */
function migrateToScheduleTypes() {
  const added = ensureColumn("tasks", "scheduleType", "TEXT NOT NULL DEFAULT 'daily'");
  if (!added) return;

  db.execSync(`
    UPDATE tasks SET scheduleType = CASE
      WHEN isRecurring = 0 THEN 'once'
      WHEN daysOfWeek IS NULL OR daysOfWeek = '[]' THEN 'daily'
      ELSE 'weekdays'
    END
  `);
}

// ---- Tasks ----

/** Everything the form supplies; id and createdAt are assigned here. */
export interface TaskInput {
  name: string;
  energyCost: number;
  category: string;
  timeOfDay: TimeOfDay;
  scheduleType: ScheduleType;
  daysOfWeek: DayOfWeek[];
  intervalDays: number | null;
  isEssential: boolean;
  icon: string | null;
  reminderEnabled: boolean;
  reminderTime: string | null;
  /** Household to share it with, or null to keep it to yourself. */
  householdId: string | null;
}

export function createTask(task: TaskInput): number {
  const result = db.runSync(
    `INSERT INTO tasks (name, energyCost, category, timeOfDay, scheduleType, daysOfWeek, intervalDays, isEssential, icon, isRecurring, reminderEnabled, reminderTime, createdAt, householdId, sharedId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      task.name,
      task.energyCost,
      task.category,
      task.timeOfDay,
      task.scheduleType,
      JSON.stringify(task.daysOfWeek),
      task.intervalDays,
      task.isEssential ? 1 : 0,
      task.icon,
      // Legacy column, kept in sync so an older build reading this row still
      // behaves sensibly.
      task.scheduleType === "once" ? 0 : 1,
      task.reminderEnabled ? 1 : 0,
      task.reminderTime,
      new Date().toISOString(),
      task.householdId,
      task.householdId ? randomId() : null,
    ]
  );
  return result.lastInsertRowId;
}

export function getAllTasks(): Task[] {
  const rows = db.getAllSync<any>(`SELECT * FROM tasks ORDER BY energyCost ASC`);
  return rows.map(rowToTask);
}

export function getTaskById(id: number): Task | null {
  const row = db.getFirstSync<any>(`SELECT * FROM tasks WHERE id = ?`, [id]);
  return row ? rowToTask(row) : null;
}

export function deleteTask(id: number) {
  db.runSync(`DELETE FROM tasks WHERE id = ?`, [id]);
  db.runSync(`DELETE FROM completions WHERE taskId = ?`, [id]);
}

export function updateTask(id: number, task: TaskInput) {
  // A task turning shared needs an identity the rest of the household can refer
  // to; one turning personal keeps its history but drops out of every future
  // sync. An already-shared task must keep the id housemates already hold.
  const existing = db.getFirstSync<any>(`SELECT sharedId FROM tasks WHERE id = ?`, [id]);
  const sharedId = task.householdId
    ? typeof existing?.sharedId === "string" && existing.sharedId.length > 0
      ? existing.sharedId
      : randomId()
    : null;

  db.runSync(
    `UPDATE tasks SET name = ?, energyCost = ?, category = ?, timeOfDay = ?, scheduleType = ?, daysOfWeek = ?, intervalDays = ?, isEssential = ?, icon = ?, isRecurring = ?, reminderEnabled = ?, reminderTime = ?, householdId = ?, sharedId = ? WHERE id = ?`,
    [
      task.name,
      task.energyCost,
      task.category,
      task.timeOfDay,
      task.scheduleType,
      JSON.stringify(task.daysOfWeek),
      task.intervalDays,
      task.isEssential ? 1 : 0,
      task.icon,
      task.scheduleType === "once" ? 0 : 1,
      task.reminderEnabled ? 1 : 0,
      task.reminderTime,
      task.householdId,
      sharedId,
      id,
    ]
  );
}

const SCHEDULE_TYPES: ScheduleType[] = ["daily", "weekdays", "interval", "once"];

function rowToTask(row: any): Task {
  return {
    id: row.id,
    name: row.name,
    energyCost: row.energyCost,
    category: row.category,
    timeOfDay: row.timeOfDay,
    // Falls back rather than trusting the column blindly: a row written by a build
    // that predates scheduleType would otherwise yield undefined and break every
    // switch over it.
    scheduleType: SCHEDULE_TYPES.includes(row.scheduleType)
      ? row.scheduleType
      : row.isRecurring === 0
        ? "once"
        : "daily",
    daysOfWeek: JSON.parse(row.daysOfWeek),
    intervalDays: typeof row.intervalDays === "number" ? row.intervalDays : null,
    isEssential: !!row.isEssential,
    icon: typeof row.icon === "string" && row.icon.length > 0 ? row.icon : null,
    reminderEnabled: !!row.reminderEnabled,
    reminderTime: row.reminderTime ?? null,
    createdAt: row.createdAt,
    householdId: typeof row.householdId === "string" && row.householdId.length > 0
      ? row.householdId
      : null,
    sharedId: typeof row.sharedId === "string" && row.sharedId.length > 0 ? row.sharedId : null,
  };
}

// ---- Completions ----

/**
 * Restricts a completions query to this device's own work.
 *
 * `completedBy` is NULL for everything the person using this phone did, and names
 * a housemate for anything that arrived in a household sync — paired with a
 * `completedById`, which is the opaque identity the matching is actually done on.
 * Personal spend, averages, progress and cost calibration must all count only
 * the former: a housemate doing the washing up doesn't come out of your day, even
 * though it does mark the task done for both of you.
 */
const MINE_ONLY = `completions.completedBy IS NULL`;

/**
 * Logs a completion. `spoonsSpent` allows a reduced amount for "did a bit of it";
 * omitting it charges the task's current cost.
 *
 * `completedBy` is left NULL, which is what marks it as this device's own work.
 */
export function completeTask(taskId: number, date: string, spoonsSpent?: number) {
  const amount = spoonsSpent ?? getTaskById(taskId)?.energyCost ?? 0;
  db.runSync(
    `INSERT OR IGNORE INTO completions (taskId, date, completedAt, spoonsSpent) VALUES (?, ?, ?, ?)`,
    [taskId, date, new Date().toISOString(), amount]
  );
}

/** Spoons this device's user actually logged per task for a date. */
export function getSpoonsSpentForDate(date: string): Map<number, number> {
  const rows = db.getAllSync<any>(
    `SELECT taskId, spoonsSpent FROM completions WHERE date = ? AND ${MINE_ONLY}`,
    [date]
  );
  const byTask = new Map<number, number>();
  for (const row of rows) {
    if (typeof row.spoonsSpent === "number") byTask.set(row.taskId, row.spoonsSpent);
  }
  return byTask;
}

/**
 * Housemate who completed each task on a date, for the shared tasks they got to
 * first. Only other members appear here, so a task in this map is one that is
 * done without having cost you anything.
 */
export function getCompletedByForDate(date: string): Map<number, string> {
  const rows = db.getAllSync<any>(
    `SELECT taskId, completedBy FROM completions WHERE date = ? AND completedBy IS NOT NULL`,
    [date]
  );
  const byTask = new Map<number, string>();
  for (const row of rows) {
    if (typeof row.completedBy === "string") byTask.set(row.taskId, row.completedBy);
  }
  return byTask;
}

/** Average logged cost per task over a range, for cost-calibration suggestions. */
export function getLoggedCostStats(
  startDate: string,
  endDate: string
): { taskId: number; times: number; averageSpent: number }[] {
  return db.getAllSync<any>(
    `SELECT taskId, COUNT(*) as times, AVG(spoonsSpent) as averageSpent
     FROM completions
     WHERE date BETWEEN ? AND ? AND spoonsSpent IS NOT NULL AND ${MINE_ONLY}
     GROUP BY taskId`,
    [startDate, endDate]
  );
}

/**
 * Un-ticks a day, including a shared task a housemate ticked.
 *
 * That removal is local only — there is no way to retract something from someone
 * else's phone, and it comes back if their list is opened again while it still
 * contains it. It's allowed anyway so a mistaken shared completion isn't
 * permanently stuck on everyone's day; the action sheet says as much.
 */
export function uncompleteTask(taskId: number, date: string) {
  db.runSync(`DELETE FROM completions WHERE taskId = ? AND date = ?`, [taskId, date]);
}

export function getCompletionsForDate(date: string): number[] {
  const rows = db.getAllSync<any>(`SELECT taskId FROM completions WHERE date = ?`, [date]);
  return rows.map((r) => r.taskId);
}

/**
 * Every completion date, grouped by task — anyone's, including a housemate's.
 *
 * This answers questions about the TASK: whether it's due, how long it's been
 * waiting, whether a reminder should still fire. For a shared chore "how long
 * since this was last done" means since anyone in the household did it, which is
 * the whole point of putting it on the household list.
 *
 * Questions about the PERSON — their streak, their count over the last 30 days —
 * take getOwnCompletedDatesByTask instead. That split is the rule: anything
 * describing you counts only your own work; anything describing the task counts
 * everyone's.
 *
 * Loading the whole table at once keeps this a single query instead of one per
 * task; a personal tracker's completion history stays small.
 */
export function getCompletedDatesByTask(): Map<number, Set<string>> {
  return groupDatesByTask(db.getAllSync<any>(`SELECT taskId, date FROM completions`));
}

/**
 * Completion dates for this device's own work only, for the progress measures.
 *
 * A streak or a "12× in 30d" on a shared row describes the person looking at it,
 * so counting a housemate's turns would overstate what they themselves managed —
 * the same reason a housemate's chore stays out of their spend.
 */
export function getOwnCompletedDatesByTask(): Map<number, Set<string>> {
  return groupDatesByTask(
    db.getAllSync<any>(`SELECT taskId, date FROM completions WHERE ${MINE_ONLY}`)
  );
}

function groupDatesByTask(rows: any[]): Map<number, Set<string>> {
  const byTask = new Map<number, Set<string>>();
  for (const row of rows) {
    let dates = byTask.get(row.taskId);
    if (!dates) {
      dates = new Set<string>();
      byTask.set(row.taskId, dates);
    }
    dates.add(row.date);
  }
  return byTask;
}

// ---- Daily budget ----

export function getBudgetForDate(date: string): number | null {
  const row = db.getFirstSync<any>(`SELECT budget FROM daily_budgets WHERE date = ?`, [date]);
  return row ? row.budget : null;
}

export function setBudgetForDate(date: string, budget: number) {
  db.runSync(
    `INSERT INTO daily_budgets (date, budget) VALUES (?, ?)
     ON CONFLICT(date) DO UPDATE SET budget = excluded.budget`,
    [date, budget]
  );
}

/**
 * Freezes a day's effective budget the first time that day is opened, returning
 * whatever budget applies. Without this, past days with no saved budget were
 * rendered using the *current* default, so raising today's budget retroactively
 * rewrote every untouched day in the trend chart.
 */
export function materializeBudgetForDate(date: string, fallback: number): number {
  const existing = getBudgetForDate(date);
  if (existing !== null) return existing;
  setBudgetForDate(date, fallback);
  return fallback;
}

/** Energy expended and energy given back, for one date. */
export interface DayEnergy {
  spent: number;
  restored: number;
}

/**
 * Energy per date, split into what was expended and what was given back.
 *
 * Kept apart rather than netted because a day whose restoratives outweigh its
 * costs nets to a negative number — which can't be drawn as a bar and reads as
 * nonsense in a figure like "usually spent −0.5". Callers wanting the net take
 * spent minus restored.
 */
export function getEnergyByDate(startDate: string, endDate: string): Record<string, DayEnergy> {
  const amount = "COALESCE(completions.spoonsSpent, tasks.energyCost)";
  const rows = db.getAllSync<any>(
    `SELECT completions.date as date,
            SUM(CASE WHEN ${amount} > 0 THEN ${amount} ELSE 0 END) as spent,
            SUM(CASE WHEN ${amount} < 0 THEN -${amount} ELSE 0 END) as restored
     FROM completions
     JOIN tasks ON tasks.id = completions.taskId
     WHERE completions.date BETWEEN ? AND ? AND ${MINE_ONLY}
     GROUP BY completions.date`,
    [startDate, endDate]
  );

  const result: Record<string, DayEnergy> = {};
  for (const row of rows) {
    result[row.date] = { spent: row.spent ?? 0, restored: row.restored ?? 0 };
  }
  return result;
}

// ---- Day logs (capacity check-in and end-of-day reflection) ----

export function getDayLog(date: string): DayLog | null {
  const row = db.getFirstSync<any>(`SELECT * FROM day_logs WHERE date = ?`, [date]);
  return row ? rowToDayLog(row) : null;
}

export function getDayLogsBetween(startDate: string, endDate: string): DayLog[] {
  const rows = db.getAllSync<any>(
    `SELECT * FROM day_logs WHERE date BETWEEN ? AND ? ORDER BY date`,
    [startDate, endDate]
  );
  return rows.map(rowToDayLog);
}

/** Records that capacity for the day was actively confirmed rather than inherited. */
export function markCheckedIn(date: string) {
  db.runSync(
    `INSERT INTO day_logs (date, checkedIn, updatedAt) VALUES (?, 1, ?)
     ON CONFLICT(date) DO UPDATE SET checkedIn = 1, updatedAt = excluded.updatedAt`,
    [date, new Date().toISOString()]
  );
}

export function setDayReflection(date: string, rating: DayRating | null, note: string | null) {
  db.runSync(
    `INSERT INTO day_logs (date, rating, note, updatedAt) VALUES (?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       rating = excluded.rating,
       note = excluded.note,
       updatedAt = excluded.updatedAt`,
    [date, rating, note, new Date().toISOString()]
  );
}

function rowToDayLog(row: any): DayLog {
  const rating = typeof row.rating === "number" && row.rating >= 1 && row.rating <= 5
    ? (row.rating as DayRating)
    : null;
  return {
    date: row.date,
    checkedIn: !!row.checkedIn,
    rating,
    note: row.note ?? null,
  };
}

/**
 * Completions per task over a date range, for the summary report. Own work only:
 * the summary describes what the person it's about actually did.
 */
export function getCompletionCountsByTask(
  startDate: string,
  endDate: string
): { taskId: number; completions: number }[] {
  return db.getAllSync<any>(
    `SELECT taskId, COUNT(*) as completions
     FROM completions WHERE date BETWEEN ? AND ? AND ${MINE_ONLY} GROUP BY taskId`,
    [startDate, endDate]
  );
}

/** Energy spent per task category over a date range, for the load breakdown. */
export function getEnergySpentByCategory(
  startDate: string,
  endDate: string
): { category: string; spent: number }[] {
  return db.getAllSync<any>(
    `SELECT tasks.category as category,
            SUM(CASE WHEN COALESCE(completions.spoonsSpent, tasks.energyCost) > 0
                     THEN COALESCE(completions.spoonsSpent, tasks.energyCost) ELSE 0 END) as spent
     FROM completions
     JOIN tasks ON tasks.id = completions.taskId
     WHERE completions.date BETWEEN ? AND ? AND ${MINE_ONLY}
     GROUP BY tasks.category`,
    [startDate, endDate]
  );
}

// ---- Settings (e.g. default budget) ----

export function getSetting(key: string): string | null {
  const row = db.getFirstSync<any>(`SELECT value FROM settings WHERE key = ?`, [key]);
  return row ? row.value : null;
}

export function setSetting(key: string, value: string) {
  db.runSync(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value]
  );
}

// ---- Household ----

/** The household this device belongs to, or null if it isn't in one. */
export function getHousehold(): Household | null {
  const row = db.getFirstSync<any>(`SELECT * FROM household LIMIT 1`);
  return row ? rowToHousehold(row) : null;
}

/**
 * Records membership of a household, replacing any current one.
 *
 * Only ever one row: a device is in at most one household, so nothing downstream
 * has to ask which household a task belongs to.
 */
export function setHousehold(household: Household) {
  db.withTransactionSync(() => {
    db.runSync(`DELETE FROM household`);
    db.runSync(
      `INSERT INTO household (id, name, memberId, memberName, createdAt, syncEndpoint, syncKey)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        household.id,
        household.name,
        household.memberId,
        household.memberName,
        household.createdAt,
        household.syncEndpoint,
        household.syncKey,
      ]
    );
  });
}

/**
 * Turns network sync on for this household, or off again when both are null.
 *
 * Separate from updateHousehold because this is the one household change that
 * has to reach the other devices: the endpoint and key are what they need to
 * find each other, so they ride along in every share file from here on.
 */
export function setHouseholdSync(sync: { endpoint: string; key: string } | null) {
  db.runSync(`UPDATE household SET syncEndpoint = ?, syncKey = ?`, [
    sync?.endpoint ?? null,
    sync?.key ?? null,
  ]);
}

/**
 * Renames the household, or changes how this device's completions are labelled.
 *
 * The member id is deliberately not touched: it's this device's identity within
 * the household, and changing it would make every completion already recorded
 * elsewhere look like a stranger's.
 */
export function updateHousehold(fields: { name?: string; memberName?: string }) {
  if (fields.name !== undefined) {
    db.runSync(`UPDATE household SET name = ?`, [fields.name]);
  }
  if (fields.memberName !== undefined) {
    db.runSync(`UPDATE household SET memberName = ?`, [fields.memberName]);
  }
}

/**
 * Leaves the household, keeping its tasks as personal ones.
 *
 * Deleting them would take their completion history with them — including the
 * share of it this person did themselves — and an app about pacing shouldn't
 * silently rewrite someone's past because of an admin action. They simply stop
 * being shared: clearing `sharedId` is what drops them out of every future sync.
 */
export function leaveHousehold() {
  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE tasks SET householdId = NULL, sharedId = NULL WHERE householdId IS NOT NULL`
    );
    db.runSync(`DELETE FROM household`);
  });
}

function rowToHousehold(row: any): Household {
  return {
    id: row.id,
    name: row.name,
    memberId: row.memberId,
    memberName: row.memberName,
    createdAt: row.createdAt,
    // Normalised to null rather than passed through: the columns are nullable and
    // an empty string from a hand-edited row must not read as "sync is set up".
    syncEndpoint: typeof row.syncEndpoint === "string" && row.syncEndpoint ? row.syncEndpoint : null,
    syncKey: typeof row.syncKey === "string" && row.syncKey ? row.syncKey : null,
  };
}

/** The household's shared task list, in the shape that travels between devices. */
export function getSharedTasks(householdId: string): SharedTask[] {
  const rows = db.getAllSync<any>(
    `SELECT * FROM tasks WHERE householdId = ? AND sharedId IS NOT NULL ORDER BY id`,
    [householdId]
  );
  return rows.map((row) => {
    const task = rowToTask(row);
    return {
      sharedId: task.sharedId as string,
      name: task.name,
      energyCost: task.energyCost,
      category: task.category,
      timeOfDay: task.timeOfDay,
      scheduleType: task.scheduleType,
      daysOfWeek: task.daysOfWeek,
      intervalDays: task.intervalDays,
      isEssential: task.isEssential,
      icon: task.icon,
    };
  });
}

/**
 * Completions of the household's shared tasks since `fromDate`, attributed for
 * export. See HOUSEHOLD_SHARE_WINDOW_DAYS for why the range is bounded.
 *
 * This device's own completions carry a NULL `completedBy`/`completedById`
 * locally, so they're stamped with the member's own identity on the way out —
 * otherwise they'd arrive on a housemate's phone looking like that housemate's
 * own work and be charged to their budget.
 */
export function getSharedCompletions(
  householdId: string,
  member: { id: string; name: string },
  fromDate: string
): SharedCompletion[] {
  const rows = db.getAllSync<any>(
    `SELECT tasks.sharedId as sharedId, completions.date as date,
            completions.completedAt as completedAt, completions.spoonsSpent as spoonsSpent,
            completions.completedBy as completedBy,
            completions.completedById as completedById
     FROM completions
     JOIN tasks ON tasks.id = completions.taskId
     WHERE tasks.householdId = ? AND tasks.sharedId IS NOT NULL AND completions.date >= ?
     ORDER BY completions.date`,
    [householdId, fromDate]
  );
  return rows.map((row) => ({
    sharedId: row.sharedId,
    date: row.date,
    completedAt: row.completedAt,
    spoonsSpent: typeof row.spoonsSpent === "number" ? row.spoonsSpent : null,
    completedById: typeof row.completedById === "string" ? row.completedById : member.id,
    completedBy: typeof row.completedBy === "string" ? row.completedBy : member.name,
  }));
}

/** `sharedId`s already on this device, which is what decides create vs. update. */
export function getKnownSharedIds(): Set<string> {
  const rows = db.getAllSync<any>(`SELECT sharedId FROM tasks WHERE sharedId IS NOT NULL`);
  return new Set(rows.map((row) => row.sharedId as string));
}

/**
 * Applies a merge plan from a housemate's share file, in one transaction so a
 * failure part-way can't leave the shared list half-updated.
 *
 * Reported counts come from what was actually written: the one-completion-per-
 * task-per-day index drops anything already recorded, and calling those new would
 * overstate every sync.
 */
export function applyHouseholdMerge(
  householdId: string,
  plan: MergePlan,
  sharer: { id: string; name: string }
): MergeOutcome {
  let completionsAdded = 0;

  db.withTransactionSync(() => {
    for (const task of plan.create) insertSharedTask(householdId, task);
    for (const task of plan.update) updateSharedTask(task);

    // Every row in the file that is the sharer's own carries their current name,
    // so this is the moment their rename can be picked up on the work we already
    // hold. Keyed on the member id, which is exactly what survives a rename.
    db.runSync(`UPDATE completions SET completedBy = ? WHERE completedById = ?`, [
      sharer.name,
      sharer.id,
    ]);

    for (const completion of plan.completions) {
      const row = db.getFirstSync<any>(`SELECT id FROM tasks WHERE sharedId = ?`, [
        completion.sharedId,
      ]);
      if (!row) continue;
      const result = db.runSync(
        `INSERT OR IGNORE INTO completions (taskId, date, completedAt, spoonsSpent, completedBy, completedById)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          completion.date,
          completion.completedAt,
          completion.spoonsSpent,
          completion.completedBy,
          completion.completedById,
        ]
      );
      completionsAdded += result.changes;
    }
  });

  return { created: plan.create.length, updated: plan.update.length, completionsAdded };
}

/** Reminders start off: arming someone else's phone isn't ours to do. */
function insertSharedTask(householdId: string, task: SharedTask) {
  db.runSync(
    `INSERT INTO tasks (name, energyCost, category, timeOfDay, scheduleType, daysOfWeek, intervalDays, isEssential, icon, isRecurring, reminderEnabled, reminderTime, createdAt, householdId, sharedId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    [
      task.name,
      task.energyCost,
      task.category,
      task.timeOfDay,
      task.scheduleType,
      JSON.stringify(task.daysOfWeek),
      task.intervalDays,
      task.isEssential ? 1 : 0,
      task.icon,
      task.scheduleType === "once" ? 0 : 1,
      new Date().toISOString(),
      householdId,
      task.sharedId,
    ]
  );
}

/**
 * Takes a housemate's version of a shared task's definition.
 *
 * `reminderEnabled` and `reminderTime` are pointedly left alone: those are this
 * member's own arrangement with their own phone, and a sync of the shared list
 * must not silence or create their reminders.
 */
function updateSharedTask(task: SharedTask) {
  db.runSync(
    `UPDATE tasks SET name = ?, energyCost = ?, category = ?, timeOfDay = ?, scheduleType = ?, daysOfWeek = ?, intervalDays = ?, isEssential = ?, icon = ?, isRecurring = ?
     WHERE sharedId = ?`,
    [
      task.name,
      task.energyCost,
      task.category,
      task.timeOfDay,
      task.scheduleType,
      JSON.stringify(task.daysOfWeek),
      task.intervalDays,
      task.isEssential ? 1 : 0,
      task.icon,
      task.scheduleType === "once" ? 0 : 1,
      task.sharedId,
    ]
  );
}

// ---- Backup / restore ----

export function exportSnapshot(): DatabaseSnapshot {
  return {
    tasks: db.getAllSync<any>(`SELECT * FROM tasks ORDER BY id`),
    completions: db.getAllSync<any>(`SELECT * FROM completions ORDER BY id`),
    dailyBudgets: db.getAllSync<any>(`SELECT * FROM daily_budgets ORDER BY date`),
    settings: db.getAllSync<any>(`SELECT * FROM settings ORDER BY key`),
    dayLogs: db.getAllSync<any>(`SELECT * FROM day_logs ORDER BY date`),
    household: db.getAllSync<any>(`SELECT * FROM household`),
  };
}

/**
 * Replaces all local data with a snapshot, in a single transaction so a malformed
 * backup can't leave the database half-wiped.
 *
 * Completions are inserted with OR IGNORE: a backup taken before the uniqueness
 * index existed may itself contain duplicate (taskId, date) rows, and those must
 * not abort the whole restore.
 */
export function restoreSnapshot(snapshot: DatabaseSnapshot) {
  db.withTransactionSync(() => {
    db.runSync(`DELETE FROM completions`);
    db.runSync(`DELETE FROM tasks`);
    db.runSync(`DELETE FROM daily_budgets`);
    db.runSync(`DELETE FROM settings`);
    db.runSync(`DELETE FROM day_logs`);
    db.runSync(`DELETE FROM household`);

    // Two tasks claiming the same shared identity would breach the unique index
    // and abort the whole restore, so a second claim is demoted to a personal
    // task rather than losing the backup.
    const claimedSharedIds = new Set<string>();

    for (const t of snapshot.tasks) {
      const daysOfWeek =
        typeof t.daysOfWeek === "string" ? t.daysOfWeek : JSON.stringify(t.daysOfWeek ?? []);

      // Backups predating scheduleType only carry the isRecurring/daysOfWeek pair,
      // so the same derivation the schema migration uses is applied here.
      const scheduleType: ScheduleType = SCHEDULE_TYPES.includes(t.scheduleType)
        ? t.scheduleType
        : t.isRecurring === 0 || t.isRecurring === false
          ? "once"
          : daysOfWeek === "[]"
            ? "daily"
            : "weekdays";

      // Backups predating households carry neither field; a shared task needs
      // both to stay shared, so a half-populated pair falls back to personal.
      const sharedId =
        typeof t.sharedId === "string" &&
        t.sharedId.length > 0 &&
        typeof t.householdId === "string" &&
        t.householdId.length > 0 &&
        !claimedSharedIds.has(t.sharedId)
          ? t.sharedId
          : null;
      if (sharedId !== null) claimedSharedIds.add(sharedId);

      db.runSync(
        `INSERT INTO tasks (id, name, energyCost, category, timeOfDay, scheduleType, daysOfWeek, intervalDays, isEssential, icon, isRecurring, reminderEnabled, reminderTime, createdAt, householdId, sharedId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          t.id,
          t.name,
          t.energyCost,
          t.category ?? "general",
          t.timeOfDay ?? "anytime",
          scheduleType,
          daysOfWeek,
          typeof t.intervalDays === "number" ? t.intervalDays : null,
          t.isEssential ? 1 : 0,
          typeof t.icon === "string" && t.icon.length > 0 ? t.icon : null,
          scheduleType === "once" ? 0 : 1,
          t.reminderEnabled ? 1 : 0,
          t.reminderTime ?? null,
          t.createdAt ?? new Date().toISOString(),
          sharedId === null ? null : t.householdId,
          sharedId,
        ]
      );
    }

    for (const c of snapshot.completions) {
      // The two attribution columns are null together or set together: a name
      // without an id would read as another member's work that nothing could ever
      // match, so a half-populated pair is completed from the name it does have.
      const completedBy =
        typeof c.completedBy === "string" && c.completedBy.length > 0 ? c.completedBy : null;
      const completedById =
        completedBy === null
          ? null
          : typeof c.completedById === "string" && c.completedById.length > 0
            ? c.completedById
            : `name:${completedBy}`;

      db.runSync(
        `INSERT OR IGNORE INTO completions (taskId, date, completedAt, spoonsSpent, completedBy, completedById) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          c.taskId,
          c.date,
          c.completedAt ?? new Date().toISOString(),
          typeof c.spoonsSpent === "number" ? c.spoonsSpent : null,
          completedBy,
          completedById,
        ]
      );
    }

    for (const b of snapshot.dailyBudgets) {
      db.runSync(`INSERT OR REPLACE INTO daily_budgets (date, budget) VALUES (?, ?)`, [
        b.date,
        b.budget,
      ]);
    }

    for (const s of snapshot.settings) {
      db.runSync(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, [s.key, s.value]);
    }

    // Absent from backups written before day logs existed, hence the guard.
    for (const log of snapshot.dayLogs ?? []) {
      db.runSync(
        `INSERT OR REPLACE INTO day_logs (date, checkedIn, rating, note, updatedAt) VALUES (?, ?, ?, ?, ?)`,
        [
          log.date,
          log.checkedIn ? 1 : 0,
          typeof log.rating === "number" ? log.rating : null,
          log.note ?? null,
          log.updatedAt ?? new Date().toISOString(),
        ]
      );
    }

    // Also absent from older backups. Only the first row is taken: a device is in
    // one household, and restoring a backup should put it back in the one it was
    // in when the backup was written.
    for (const h of (snapshot.household ?? []).slice(0, 1)) {
      if (typeof h?.id !== "string" || typeof h?.name !== "string") continue;
      db.runSync(
        `INSERT OR REPLACE INTO household
           (id, name, memberId, memberName, createdAt, syncEndpoint, syncKey)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          h.id,
          h.name,
          // A membership without a member id could never be told apart from a
          // housemate's work, so one is minted rather than left empty.
          typeof h.memberId === "string" && h.memberId.length > 0 ? h.memberId : randomId(),
          typeof h.memberName === "string" && h.memberName.length > 0 ? h.memberName : "Me",
          h.createdAt ?? new Date().toISOString(),
          // Restored together or not at all. Dropping them would silently put a
          // syncing device back on file-only sharing, which looks exactly like
          // sync having broken; keeping only one of the pair is unusable.
          typeof h.syncEndpoint === "string" && h.syncEndpoint && typeof h.syncKey === "string" && h.syncKey
            ? h.syncEndpoint
            : null,
          typeof h.syncEndpoint === "string" && h.syncEndpoint && typeof h.syncKey === "string" && h.syncKey
            ? h.syncKey
            : null,
        ]
      );
    }
  });
}
