import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DayOfWeek, DayRating, ScheduleType, Task, TaskWithStatus } from "../types";
import {
  analysePayback,
  buildDayStatus,
  buildUsageTrend,
  capacityOptions,
  computeOnTimeStreak,
  computeStreak,
  DayRecord,
  describePayback,
  rankCategoryLoad,
  groupByTimeOfDay,
  dueInfoFor,
  filterTasks,
  intervalDueFrom,
  isDueOn,
  isOverBudgetToday,
  isRetiredOneOff,
  lastCompletionBefore,
  partialSpoons,
  pickStartHere,
  plannedReminders,
  recentCompletionCount,
  suggestCostAdjustments,
} from "./logic";

function makeTask(overrides: Partial<Task> & { id: number }): Task {
  return {
    name: `task-${overrides.id}`,
    energyCost: 1,
    category: "general",
    timeOfDay: "anytime",
    scheduleType: "daily" as ScheduleType,
    daysOfWeek: [],
    intervalDays: null,
    isEssential: false,
    icon: null,
    reminderEnabled: false,
    reminderTime: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    householdId: null,
    sharedId: null,
    ...overrides,
  };
}

const EVERY_DAY: DayOfWeek[] = [];
const MON_WED_FRI: DayOfWeek[] = [1, 3, 5];

// 2026-09-25 is a Friday.
const CREATED = "2026-01-01T00:00:00.000Z";
const FRIDAY = "2026-09-25";
const SATURDAY = "2026-09-26";

describe("isDueOn", () => {
  const none = new Set<string>();

  it("treats a daily task as always due", () => {
    const daily = { scheduleType: "daily" as ScheduleType, daysOfWeek: EVERY_DAY, intervalDays: null, createdAt: CREATED };
    assert.equal(isDueOn(daily, none, FRIDAY), true);
    assert.equal(isDueOn(daily, none, SATURDAY), true);
  });

  it("matches the local weekday for a weekdays task", () => {
    const weekly = { scheduleType: "weekdays" as ScheduleType, daysOfWeek: MON_WED_FRI, intervalDays: null, createdAt: CREATED };
    assert.equal(isDueOn(weekly, none, FRIDAY), true);
    assert.equal(isDueOn(weekly, none, SATURDAY), false);
  });

  it("treats an empty weekday list as every day", () => {
    const weekly = { scheduleType: "weekdays" as ScheduleType, daysOfWeek: EVERY_DAY, intervalDays: null, createdAt: CREATED };
    assert.equal(isDueOn(weekly, none, SATURDAY), true);
  });

  it("treats a one-off as due until it is done", () => {
    const once = { scheduleType: "once" as ScheduleType, daysOfWeek: MON_WED_FRI, intervalDays: null, createdAt: CREATED };
    assert.equal(isDueOn(once, none, SATURDAY), true);
  });
});

describe("analysePayback", () => {
  const day = (
    date: string,
    spent: number,
    rating: DayRating | null,
    budget = 10
  ): DayRecord => ({ date, budget, spent, rating });

  it("says nothing from a single overspend", () => {
    // One coincidence is not a pattern, and this is health-adjacent enough that
    // overstating it would be worse than staying quiet.
    const records = [day("2026-09-01", 14, null), day("2026-09-02", 5, 2)];
    const insight = analysePayback(records);
    assert.equal(insight.hasEnoughData, false);
    assert.match(describePayback(insight), /Not enough to compare/);
  });

  it("asks for ratings when there are none at all", () => {
    const insight = analysePayback([day("2026-09-01", 14, null)]);
    assert.equal(insight.ratedDays, 0);
    assert.match(describePayback(insight), /Rate how your days go/);
  });

  it("compares the days after overspending against the days after staying within", () => {
    const records = [
      day("2026-09-01", 14, 4), // over
      day("2026-09-02", 4, 2),
      day("2026-09-03", 15, 3), // over
      day("2026-09-04", 4, 1),
      day("2026-09-05", 13, 3), // over
      day("2026-09-06", 4, 2),
      day("2026-09-07", 5, 5), // within
      day("2026-09-08", 5, 5),
      day("2026-09-09", 5, 4),
    ];
    const insight = analysePayback(records);
    assert.equal(insight.overBudgetDays, 3);
    assert.equal(insight.comparableOverBudgetDays, 3);
    assert.equal(insight.hasEnoughData, true);
    assert.ok(
      (insight.avgRatingAfterOverBudget as number) <
        (insight.avgRatingAfterWithinBudget as number),
      "overspending should look worse in this data"
    );
    assert.match(describePayback(insight), /after going over budget/i);
  });

  it("reports no payback when overspending isn't followed by worse days", () => {
    const records = [
      day("2026-09-01", 14, 4),
      day("2026-09-02", 4, 4),
      day("2026-09-03", 15, 4),
      day("2026-09-04", 4, 4),
      day("2026-09-05", 13, 4),
      day("2026-09-06", 4, 4),
      day("2026-09-07", 4, 4),
    ];
    const insight = analysePayback(records);
    assert.equal(insight.hasEnoughData, true);
    assert.equal(insight.paybackDays, 0);
    assert.match(describePayback(insight), /hasn't been followed by worse days/);
  });

  it("only counts overspends that have a rated day after them", () => {
    // The final day is over budget but nothing follows it in the window.
    const records = [day("2026-09-01", 4, 3), day("2026-09-02", 99, null)];
    const insight = analysePayback(records);
    assert.equal(insight.overBudgetDays, 1);
    assert.equal(insight.comparableOverBudgetDays, 0);
  });

  it("treats spending exactly the budget as within it", () => {
    const insight = analysePayback([day("2026-09-01", 10, 3), day("2026-09-02", 10, 3)]);
    assert.equal(insight.overBudgetDays, 0);
  });

  it("looks the configured number of days ahead", () => {
    // Rating sits 2 days after the overspend, so a 1-day lag must not see it.
    const records = [day("2026-09-01", 14, null), day("2026-09-02", 4, null), day("2026-09-03", 4, 1)];
    assert.equal(analysePayback(records, 1).comparableOverBudgetDays, 0);
    assert.equal(analysePayback(records, 2).comparableOverBudgetDays, 1);
  });

  it("handles an empty window", () => {
    const insight = analysePayback([]);
    assert.equal(insight.overallAvgRating, null);
    assert.equal(insight.hasEnoughData, false);
  });
});

describe("computeOnTimeStreak", () => {
  it("counts completions that each landed within the interval", () => {
    // Every 2 days: 25th, 23rd, 21st — three on-time in a row.
    const dates = new Set(["2026-09-25", "2026-09-23", "2026-09-21"]);
    assert.equal(computeOnTimeStreak(dates, 2, FRIDAY), 3);
  });

  it("allows earlier-than-due completions", () => {
    // Done daily on an every-3-days task: still never late.
    const dates = new Set(["2026-09-25", "2026-09-24", "2026-09-23"]);
    assert.equal(computeOnTimeStreak(dates, 3, FRIDAY), 3);
  });

  it("breaks where the gap exceeded the interval", () => {
    // 6-day gap between the 19th and 25th on an every-2-days task.
    const dates = new Set(["2026-09-25", "2026-09-19", "2026-09-17"]);
    assert.equal(computeOnTimeStreak(dates, 2, FRIDAY), 1);
  });

  it("keeps the run while merely pending, before anything is late", () => {
    // Last done the 24th, due the 26th, evaluated on the 25th — nothing missed yet.
    const dates = new Set(["2026-09-24", "2026-09-22"]);
    assert.equal(computeOnTimeStreak(dates, 2, FRIDAY), 2);
  });

  it("returns 0 with no completions", () => {
    assert.equal(computeOnTimeStreak(new Set(), 2, FRIDAY), 0);
  });

  it("ignores completions after the evaluated date", () => {
    assert.equal(computeOnTimeStreak(new Set(["2026-10-01"]), 2, FRIDAY), 0);
  });

  it("treats a missing interval as daily", () => {
    const dates = new Set(["2026-09-25", "2026-09-24"]);
    assert.equal(computeOnTimeStreak(dates, null, FRIDAY), 2);
  });

  it("is reported for interval tasks through buildDayStatus", () => {
    const tasks = [makeTask({ id: 1, scheduleType: "interval", intervalDays: 2 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set([FRIDAY, "2026-09-23", "2026-09-21"])]]),
    });
    assert.equal(status.tasks[0].streak, 3);
  });
});

describe("filterTasks", () => {
  const withStatus = (
    id: number,
    overrides: Partial<TaskWithStatus> = {}
  ): TaskWithStatus => ({
    ...makeTask({ id }),
    completedToday: false,
    completedByOther: null,
    spoonsSpentToday: null,
    fitsRemainingBudget: true,
    scheduledToday: true,
    streak: 0,
    recentCompletions: 0,
    daysWaiting: 0,
    ...overrides,
  });

  const tasks = [
    withStatus(1),
    withStatus(2, { completedToday: true }),
    withStatus(3, { scheduledToday: false }),
  ];

  it("passes everything through unchanged for 'all'", () => {
    assert.deepEqual(
      filterTasks(tasks, "all").map((t) => t.id),
      [1, 2, 3]
    );
  });

  it("shows only outstanding work for 'due'", () => {
    // Completed and not-due tasks both drop out: "due today" means still to do.
    assert.deepEqual(
      filterTasks(tasks, "due").map((t) => t.id),
      [1]
    );
  });

  it("shows only what's been finished for 'done'", () => {
    assert.deepEqual(
      filterTasks(tasks, "done").map((t) => t.id),
      [2]
    );
  });

  it("includes a task completed on an off day under 'done'", () => {
    const offDayDone = [withStatus(9, { scheduledToday: false, completedToday: true })];
    assert.equal(filterTasks(offDayDone, "done").length, 1);
  });

  it("shows only the shared list for 'household'", () => {
    const mixed = [
      withStatus(1),
      withStatus(2, { householdId: "house1", sharedId: "dishes" }),
      withStatus(3, { householdId: "house1", sharedId: "bins", completedToday: true }),
    ];
    // Done or not: this is a view of the shared list, not of outstanding chores.
    assert.deepEqual(
      filterTasks(mixed, "household").map((t) => t.id),
      [2, 3]
    );
  });

  it("never mutates the list it was given", () => {
    const original = [...tasks];
    filterTasks(tasks, "due");
    assert.deepEqual(tasks, original);
  });
});

describe("pickStartHere", () => {
  const withStatus = (
    id: number,
    overrides: Partial<TaskWithStatus> = {}
  ): TaskWithStatus => ({
    ...makeTask({ id }),
    completedToday: false,
    completedByOther: null,
    spoonsSpentToday: null,
    fitsRemainingBudget: true,
    scheduledToday: true,
    streak: 0,
    recentCompletions: 0,
    daysWaiting: 0,
    ...overrides,
  });

  it("takes the first few in allocation order without re-ranking", () => {
    const tasks = [withStatus(1), withStatus(2), withStatus(3), withStatus(4)];
    assert.deepEqual(
      pickStartHere(tasks).map((t) => t.id),
      [1, 2, 3]
    );
  });

  it("skips anything already done", () => {
    const tasks = [withStatus(1, { completedToday: true }), withStatus(2)];
    assert.deepEqual(
      pickStartHere(tasks).map((t) => t.id),
      [2]
    );
  });

  it("skips what today's energy doesn't allow", () => {
    const tasks = [withStatus(1, { fitsRemainingBudget: false }), withStatus(2)];
    assert.deepEqual(
      pickStartHere(tasks).map((t) => t.id),
      [2]
    );
  });

  it("skips tasks that aren't due", () => {
    const tasks = [withStatus(1, { scheduledToday: false }), withStatus(2)];
    assert.deepEqual(
      pickStartHere(tasks).map((t) => t.id),
      [2]
    );
  });

  it("returns nothing when the day is done", () => {
    assert.deepEqual(pickStartHere([withStatus(1, { completedToday: true })]), []);
  });

  it("respects a custom limit", () => {
    const tasks = [withStatus(1), withStatus(2), withStatus(3)];
    assert.equal(pickStartHere(tasks, 1).length, 1);
  });
});

describe("isOverBudgetToday", () => {
  const withStatus = (overrides: Partial<TaskWithStatus> = {}): TaskWithStatus => ({
    ...makeTask({ id: 1 }),
    completedToday: false,
    completedByOther: null,
    spoonsSpentToday: null,
    fitsRemainingBudget: true,
    scheduledToday: true,
    streak: 0,
    recentCompletions: 0,
    daysWaiting: 0,
    ...overrides,
  });

  it("is true for due work the budget has no room for", () => {
    assert.equal(isOverBudgetToday(withStatus({ fitsRemainingBudget: false })), true);
  });

  it("is false for a task that simply isn't due today", () => {
    assert.equal(
      isOverBudgetToday(withStatus({ scheduledToday: false, fitsRemainingBudget: false })),
      false
    );
  });

  it("is false for due work that fits", () => {
    assert.equal(isOverBudgetToday(withStatus()), false);
  });

  it("is false for anything already done, over budget or not", () => {
    assert.equal(
      isOverBudgetToday(withStatus({ completedToday: true, fitsRemainingBudget: false })),
      false
    );
  });

  it("agrees with buildDayStatus that a not-yet-due interval task isn't over budget", () => {
    const task = makeTask({
      id: 1,
      scheduleType: "interval",
      intervalDays: 3,
      createdAt: CREATED,
    });
    const status = buildDayStatus({
      date: SATURDAY,
      budget: 5,
      tasks: [task],
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set([FRIDAY])]]),
    });
    assert.equal(status.tasks[0].scheduledToday, false);
    assert.equal(status.tasks[0].fitsRemainingBudget, false);
    assert.equal(isOverBudgetToday(status.tasks[0]), false);
  });
});

describe("partialSpoons", () => {
  it("halves an even cost", () => {
    assert.equal(partialSpoons(4), 2);
  });

  it("rounds an odd cost", () => {
    assert.equal(partialSpoons(3), 2);
    assert.equal(partialSpoons(5), 3);
  });

  it("never reduces a costed task to nothing", () => {
    // Doing part of a thing still takes something out of you.
    assert.equal(partialSpoons(1), 1);
  });

  it("never exceeds the full cost", () => {
    for (const cost of [1, 2, 3, 7, 20]) {
      assert.ok(partialSpoons(cost) <= cost, `partial of ${cost} exceeded it`);
    }
  });

  it("restores less for a partial restorative", () => {
    assert.equal(partialSpoons(-4), -2);
    assert.equal(partialSpoons(-1), -1);
  });

  it("leaves a zero-cost task at zero", () => {
    assert.equal(partialSpoons(0), 0);
  });
});

describe("buildDayStatus with logged spoons", () => {
  it("counts what was logged rather than what the task now costs", () => {
    // The point of recording per completion: editing a cost must not move history,
    // and a partial completion must not be charged in full.
    const tasks = [makeTask({ id: 1, energyCost: 6 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
      spoonsSpentByTask: new Map([[1, 3]]),
    });
    assert.equal(status.spent, 3);
    assert.equal(status.remaining, 7);
    assert.equal(status.tasks[0].spoonsSpentToday, 3);
  });

  it("falls back to the task's cost when nothing was logged", () => {
    const tasks = [makeTask({ id: 1, energyCost: 6 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
    });
    assert.equal(status.spent, 6);
    assert.equal(status.tasks[0].spoonsSpentToday, 6);
  });

  it("reports no logged spoons for an uncompleted task", () => {
    const tasks = [makeTask({ id: 1, energyCost: 6 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map(),
    });
    assert.equal(status.tasks[0].spoonsSpentToday, null);
  });
});

describe("buildDayStatus with shared household tasks", () => {
  const sharedTask = (id: number, energyCost: number) =>
    makeTask({ id, energyCost, householdId: "house1", sharedId: `shared-${id}` });

  it("charges a shared task you did yourself to your own day", () => {
    const status = buildDayStatus({
      tasks: [sharedTask(1, 4)],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
      completedByOther: new Map(),
    });
    assert.equal(status.spent, 4);
    assert.equal(status.tasks[0].completedByOther, null);
    assert.equal(status.tasks[0].spoonsSpentToday, 4);
  });

  it("counts a housemate's completion as done without charging you for it", () => {
    const status = buildDayStatus({
      tasks: [sharedTask(1, 4)],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
      completedByOther: new Map([[1, "Sam"]]),
    });
    assert.equal(status.tasks[0].completedToday, true);
    assert.equal(status.tasks[0].completedByOther, "Sam");
    // The whole point: it's off the list, but none of it came out of your day.
    assert.equal(status.spent, 0);
    assert.equal(status.remaining, 10);
    assert.equal(status.tasks[0].spoonsSpentToday, null);
  });

  it("leaves the rest of the budget intact for a housemate's chore", () => {
    // Without the exclusion, the 8-spoon chore Sam did would eat the day and leave
    // the personal task reading as over budget.
    const status = buildDayStatus({
      tasks: [sharedTask(1, 8), makeTask({ id: 2, energyCost: 5 })],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
      completedByOther: new Map([[1, "Sam"]]),
    });
    const personal = status.tasks.find((t) => t.id === 2);
    assert.equal(personal?.fitsRemainingBudget, true);
  });

  it("measures a shared interval task from whoever did it last", () => {
    // Sam did it 3 days ago on an every-2-days chore: due, and 1 day waiting.
    const status = buildDayStatus({
      tasks: [
        makeTask({
          id: 1,
          householdId: "house1",
          sharedId: "shared-1",
          scheduleType: "interval",
          intervalDays: 2,
        }),
      ],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set(["2026-09-22"])]]),
      completedByOther: new Map(),
    });
    assert.equal(status.tasks[0].scheduledToday, true);
    assert.equal(status.tasks[0].daysWaiting, 1);
  });

  it("treats an absent map as nobody else having done anything", () => {
    const status = buildDayStatus({
      tasks: [sharedTask(1, 4)],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
    });
    assert.equal(status.spent, 4);
    assert.equal(status.tasks[0].completedByOther, null);
  });

  it("counts only your own turns in your streak and recent count", () => {
    // The household did it four days running; you did two of them. "4 in a row"
    // would credit you with a housemate's turns.
    const everyones = new Set([FRIDAY, "2026-09-24", "2026-09-23", "2026-09-22"]);
    const mine = new Set([FRIDAY, "2026-09-24"]);
    const status = buildDayStatus({
      tasks: [sharedTask(1, 2)],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, everyones]]),
      ownCompletedDatesByTask: new Map([[1, mine]]),
    });
    assert.equal(status.tasks[0].streak, 2);
    assert.equal(status.tasks[0].recentCompletions, 2);
  });

  it("still measures the shared interval from everyone's completions", () => {
    // Same split, but the task's own schedule follows the household: Sam did it
    // yesterday on an every-2-days chore, so it isn't due again today.
    const status = buildDayStatus({
      tasks: [
        makeTask({
          id: 1,
          householdId: "house1",
          sharedId: "shared-1",
          scheduleType: "interval",
          intervalDays: 2,
        }),
      ],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set(["2026-09-24"])]]),
      ownCompletedDatesByTask: new Map(),
    });
    assert.equal(status.tasks[0].scheduledToday, false);
    assert.equal(status.tasks[0].streak, 0);
  });

  it("falls back to every completion when no own-work map is given", () => {
    // Anyone not in a household has no distinction to draw, and a missing map
    // must not silently zero their streaks.
    const status = buildDayStatus({
      tasks: [makeTask({ id: 1 })],
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set([FRIDAY, "2026-09-24"])]]),
    });
    assert.equal(status.tasks[0].streak, 2);
  });
});

describe("suggestCostAdjustments", () => {
  const entry = (overrides: Partial<Parameters<typeof suggestCostAdjustments>[0][0]> = {}) => ({
    taskId: 1,
    name: "shower",
    configuredCost: 3,
    times: 5,
    averageSpent: 4.4,
    ...overrides,
  });

  it("flags a task whose logged cost has drifted", () => {
    const [suggestion] = suggestCostAdjustments([entry()]);
    assert.equal(suggestion.name, "shower");
    assert.equal(suggestion.averageSpent, 4.4);
  });

  it("stays quiet below the sample threshold", () => {
    assert.deepEqual(suggestCostAdjustments([entry({ times: 2 })]), []);
  });

  it("stays quiet for drift under a whole spoon", () => {
    assert.deepEqual(suggestCostAdjustments([entry({ averageSpent: 3.6 })]), []);
  });

  it("flags tasks that cost less than expected too", () => {
    assert.equal(suggestCostAdjustments([entry({ averageSpent: 1.5 })]).length, 1);
  });

  it("orders by how far off the estimate is", () => {
    const suggestions = suggestCostAdjustments([
      entry({ taskId: 1, name: "small drift", averageSpent: 4.2 }),
      entry({ taskId: 2, name: "big drift", averageSpent: 8 }),
    ]);
    assert.deepEqual(
      suggestions.map((s) => s.name),
      ["big drift", "small drift"]
    );
  });
});

describe("recentCompletionCount", () => {
  it("counts completions inside the window", () => {
    const dates = new Set(["2026-09-25", "2026-09-20", "2026-09-10"]);
    assert.equal(recentCompletionCount(dates, FRIDAY, 30), 3);
  });

  it("excludes completions older than the window", () => {
    const dates = new Set(["2026-09-25", "2026-08-01"]);
    assert.equal(recentCompletionCount(dates, FRIDAY, 30), 1);
  });

  it("includes both ends of the window", () => {
    // A 7-day window ending Friday the 25th starts Saturday the 19th.
    const dates = new Set(["2026-09-19", "2026-09-25", "2026-09-18"]);
    assert.equal(recentCompletionCount(dates, FRIDAY, 7), 2);
  });

  it("ignores dates in the future", () => {
    assert.equal(recentCompletionCount(new Set(["2026-10-05"]), FRIDAY, 30), 0);
  });

  it("survives a two-day gap that would zero a streak", () => {
    // The whole point of offering this instead of a streak.
    const dates = new Set(["2026-09-25", "2026-09-24", "2026-09-21", "2026-09-20"]);
    assert.equal(recentCompletionCount(dates, FRIDAY, 30), 4);
    assert.equal(computeStreak(dates, EVERY_DAY, FRIDAY), 2);
  });
});

describe("rankCategoryLoad", () => {
  it("orders heaviest first", () => {
    assert.deepEqual(
      rankCategoryLoad([
        { category: "rest", spent: 3 },
        { category: "movement", spent: 9 },
        { category: "social", spent: 5 },
      ]).map((c) => c.category),
      ["movement", "social", "rest"]
    );
  });

  it("breaks ties by name so ordering is stable", () => {
    assert.deepEqual(
      rankCategoryLoad([
        { category: "zeta", spent: 4 },
        { category: "alpha", spent: 4 },
      ]).map((c) => c.category),
      ["alpha", "zeta"]
    );
  });
});

describe("capacityOptions", () => {
  it("scales the choices to the user's own baseline", () => {
    assert.deepEqual(
      capacityOptions(10).map((o) => o.spoons),
      [4, 7, 10, 13]
    );
  });

  it("keeps choices strictly increasing on a small baseline", () => {
    // Naive rounding would give 1, 1, 2, 3 — two buttons doing the same thing.
    assert.deepEqual(
      capacityOptions(2).map((o) => o.spoons),
      [1, 2, 3, 4]
    );
  });

  it("never offers zero spoons", () => {
    for (const baseline of [0, 1, -5]) {
      assert.ok(
        capacityOptions(baseline).every((o) => o.spoons >= 1),
        `baseline ${baseline} produced a zero option`
      );
    }
  });

  it("always offers four labelled choices", () => {
    assert.deepEqual(
      capacityOptions(8).map((o) => o.label),
      ["Rough", "Low", "Usual", "Good"]
    );
  });
});

describe("lastCompletionBefore", () => {
  it("finds the most recent completion strictly before the date", () => {
    const dates = new Set(["2026-09-20", "2026-09-23", "2026-09-25"]);
    assert.equal(lastCompletionBefore(dates, FRIDAY), "2026-09-23");
  });

  it("ignores completions on or after the date", () => {
    assert.equal(lastCompletionBefore(new Set([FRIDAY, SATURDAY]), FRIDAY), null);
  });

  it("returns null when there are none", () => {
    assert.equal(lastCompletionBefore(new Set(), FRIDAY), null);
  });
});

describe("interval scheduling", () => {
  const every2 = {
    scheduleType: "interval" as ScheduleType,
    daysOfWeek: EVERY_DAY,
    intervalDays: 2,
    createdAt: CREATED,
  };

  it("becomes due one interval after the last completion", () => {
    assert.equal(intervalDueFrom(every2, new Set(["2026-09-23"]), FRIDAY), "2026-09-25");
  });

  it("is due immediately when never completed", () => {
    // Due since it was created, so it has been waiting ever since.
    // CREATED is UTC midnight on Jan 1, which is 7pm on Dec 31 locally — the
    // local calendar date is what counts, consistently with every other date here.
    assert.equal(intervalDueFrom(every2, new Set(), FRIDAY), "2025-12-31");
  });

  it("is not due the day after being done", () => {
    const info = dueInfoFor(every2, new Set(["2026-09-24"]), FRIDAY);
    assert.equal(info.isDue, false);
    assert.equal(info.daysWaiting, 0);
  });

  it("is due exactly on the interval", () => {
    assert.deepEqual(dueInfoFor(every2, new Set(["2026-09-23"]), FRIDAY), {
      isDue: true,
      daysWaiting: 0,
    });
  });

  it("accrues waiting time when skipped instead of losing the occurrence", () => {
    // Done Sunday the 20th, so due Tuesday the 22nd; by Friday it has waited 3 days.
    // This is the case weekday scheduling handles badly: a missed Wednesday simply
    // vanished until Friday.
    assert.deepEqual(dueInfoFor(every2, new Set(["2026-09-20"]), FRIDAY), {
      isDue: true,
      daysWaiting: 3,
    });
  });

  it("measures from the last completion before the date, not the latest overall", () => {
    // Evaluating Friday must not be influenced by a completion on Saturday.
    const info = dueInfoFor(every2, new Set(["2026-09-20", SATURDAY]), FRIDAY);
    assert.equal(info.daysWaiting, 3);
  });

  it("expresses every other day, which no weekday set can", () => {
    const dates = new Set<string>();
    const due: string[] = [];
    let last = "2026-09-25";
    for (const date of ["2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29"]) {
      dates.add(last);
      if (dueInfoFor(every2, dates, date).isDue) {
        due.push(date);
        last = date;
      }
    }
    assert.deepEqual(due, ["2026-09-27", "2026-09-29"]);
  });

  it("treats a missing or nonsensical interval as daily", () => {
    for (const intervalDays of [null, 0, -3]) {
      assert.equal(
        intervalDueFrom({ ...every2, intervalDays }, new Set(["2026-09-24"]), FRIDAY),
        FRIDAY
      );
    }
  });

  it("falls back to being due now if createdAt is unparseable", () => {
    assert.equal(
      intervalDueFrom({ ...every2, createdAt: "not a date" }, new Set(), FRIDAY),
      FRIDAY
    );
  });
});

describe("isRetiredOneOff", () => {
  it("never retires a recurring task", () => {
    assert.equal(
      isRetiredOneOff({ scheduleType: "daily" }, new Set(["2026-09-24"]), FRIDAY),
      false
    );
  });

  it("keeps an uncompleted one-off around", () => {
    assert.equal(isRetiredOneOff({ scheduleType: "once" }, new Set(), FRIDAY), false);
  });

  it("keeps a one-off visible on the day it was completed", () => {
    assert.equal(isRetiredOneOff({ scheduleType: "once" }, new Set([FRIDAY]), FRIDAY), false);
  });

  it("retires a one-off on days after it was completed", () => {
    assert.equal(isRetiredOneOff({ scheduleType: "once" }, new Set([FRIDAY]), SATURDAY), true);
  });
});

describe("computeStreak", () => {
  it("counts consecutive daily completions", () => {
    const dates = new Set(["2026-09-25", "2026-09-24", "2026-09-23"]);
    assert.equal(computeStreak(dates, EVERY_DAY, FRIDAY), 3);
  });

  it("keeps the streak alive when today is not done yet", () => {
    const dates = new Set(["2026-09-24", "2026-09-23"]);
    assert.equal(computeStreak(dates, EVERY_DAY, FRIDAY), 2);
  });

  it("breaks on a missed earlier day", () => {
    const dates = new Set(["2026-09-25", "2026-09-23"]); // 24th missed
    assert.equal(computeStreak(dates, EVERY_DAY, FRIDAY), 1);
  });

  it("returns 0 with no completions", () => {
    assert.equal(computeStreak(new Set(), EVERY_DAY, FRIDAY), 0);
  });

  it("ignores unscheduled days for a Mon/Wed/Fri task", () => {
    // Fri 25th, Wed 23rd, Mon 21st — consecutive *scheduled* days.
    // The old day-by-day walk scored this 1 because Thu 24th had no completion.
    const dates = new Set(["2026-09-25", "2026-09-23", "2026-09-21"]);
    assert.equal(computeStreak(dates, MON_WED_FRI, FRIDAY), 3);
  });

  it("does not break a Mon/Wed/Fri streak when evaluated on an off day", () => {
    const dates = new Set(["2026-09-25", "2026-09-23", "2026-09-21"]);
    assert.equal(computeStreak(dates, MON_WED_FRI, SATURDAY), 3);
  });

  it("breaks a Mon/Wed/Fri streak on a missed scheduled day", () => {
    const dates = new Set(["2026-09-25", "2026-09-21"]); // Wed 23rd missed
    assert.equal(computeStreak(dates, MON_WED_FRI, FRIDAY), 1);
  });

  it("terminates on a daysOfWeek array that matches nothing real", () => {
    assert.equal(computeStreak(new Set(), [9 as DayOfWeek], FRIDAY), 0);
  });
});

describe("buildDayStatus", () => {
  const noCompletionDates = new Map<number, Set<string>>();

  it("reports spend and remaining from a single calculation", () => {
    const tasks = [
      makeTask({ id: 1, energyCost: 3 }),
      makeTask({ id: 2, energyCost: 4 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: noCompletionDates,
    });
    assert.equal(status.spent, 3);
    assert.equal(status.remaining, 7);
    assert.equal(status.budget, 10);
  });

  it("counts a task completed on an off day toward spend, and shows it as done", () => {
    // Completing a task and then editing it to exclude today used to make the
    // header disagree with the budget-fit calculation. Anything completed today
    // also belongs in the main list showing as done, rather than being filed
    // under "not due today" where the tick would be hidden.
    const tasks = [
      makeTask({ id: 1, energyCost: 5, scheduleType: "weekdays", daysOfWeek: MON_WED_FRI }),
    ];
    const status = buildDayStatus({
      tasks,
      date: SATURDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: noCompletionDates,
    });
    assert.equal(status.spent, 5);
    assert.equal(status.remaining, 5);
    assert.equal(status.tasks[0].completedToday, true);
    assert.equal(status.tasks[0].scheduledToday, true);
  });

  it("fits tasks greedily cheapest-first", () => {
    const tasks = [
      makeTask({ id: 1, energyCost: 2 }),
      makeTask({ id: 2, energyCost: 3 }),
      makeTask({ id: 3, energyCost: 4 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 5,
      completedTaskIds: new Set(),
      completedDatesByTask: noCompletionDates,
    });
    const fits = status.tasks.map((t) => [t.id, t.fitsRemainingBudget]);
    // 2 + 3 exhausts the budget, so the 4-cost task no longer fits.
    assert.deepEqual(fits, [
      [1, true],
      [2, true],
      [3, false],
    ]);
  });

  it("always marks completed tasks as fitting, even past budget", () => {
    const tasks = [makeTask({ id: 1, energyCost: 12 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 5,
      completedTaskIds: new Set([1]),
      completedDatesByTask: noCompletionDates,
    });
    assert.equal(status.tasks[0].fitsRemainingBudget, true);
    assert.equal(status.remaining, -7);
  });

  it("sorts scheduled tasks ahead of unscheduled ones", () => {
    const tasks = [
      makeTask({ id: 1, energyCost: 9, scheduleType: "weekdays", daysOfWeek: MON_WED_FRI }),
      makeTask({ id: 2, energyCost: 1, scheduleType: "weekdays", daysOfWeek: [0] }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: noCompletionDates,
    });
    assert.deepEqual(
      status.tasks.map((t) => t.id),
      [1, 2]
    );
  });

  it("attaches per-task streaks", () => {
    const tasks = [makeTask({ id: 1 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set(["2026-09-25", "2026-09-24"])]]),
    });
    assert.equal(status.tasks[0].streak, 2);
  });
});

describe("plannedReminders", () => {
  // Friday 2026-09-25 at 07:00 local.
  const FRIDAY_MORNING = new Date(2026, 8, 25, 7, 0, 0);
  const reminding = {
    reminderEnabled: true,
    reminderTime: "09:00",
    scheduleType: "daily" as ScheduleType,
    daysOfWeek: EVERY_DAY,
    intervalDays: null,
    createdAt: CREATED,
  };

  it("plans one reminder per day across the horizon", () => {
    const planned = plannedReminders(reminding, new Set(), FRIDAY_MORNING, 3);
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-25", "2026-09-26", "2026-09-27"]
    );
  });

  it("fires at the task's local reminder time", () => {
    const [first] = plannedReminders(reminding, new Set(), FRIDAY_MORNING, 1);
    assert.equal(first.at.getHours(), 9);
    assert.equal(first.at.getMinutes(), 0);
    assert.equal(first.at.getDate(), 25);
  });

  it("skips days already completed", () => {
    const planned = plannedReminders(reminding, new Set(["2026-09-26"]), FRIDAY_MORNING, 3);
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-25", "2026-09-27"]
    );
  });

  it("skips today when its time has already passed", () => {
    const evening = new Date(2026, 8, 25, 21, 0, 0);
    const planned = plannedReminders(reminding, new Set(), evening, 2);
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-26"]
    );
  });

  it("only plans days the task is scheduled for", () => {
    const planned = plannedReminders(
      { ...reminding, scheduleType: "weekdays", daysOfWeek: MON_WED_FRI },
      new Set(),
      FRIDAY_MORNING,
      7
    );
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-25", "2026-09-28", "2026-09-30"]
    );
  });

  it("plans nothing when reminders are off", () => {
    assert.deepEqual(
      plannedReminders({ ...reminding, reminderEnabled: false }, new Set(), FRIDAY_MORNING, 5),
      []
    );
  });

  it("plans nothing without a reminder time", () => {
    assert.deepEqual(
      plannedReminders({ ...reminding, reminderTime: null }, new Set(), FRIDAY_MORNING, 5),
      []
    );
  });

  it("plans nothing for a malformed reminder time", () => {
    for (const bad of ["9am", "25:00", "09:60", "", "0900"]) {
      assert.deepEqual(
        plannedReminders({ ...reminding, reminderTime: bad }, new Set(), FRIDAY_MORNING, 5),
        [],
        `expected "${bad}" to be rejected`
      );
    }
  });

  it("returns nothing for a zero horizon", () => {
    assert.deepEqual(plannedReminders(reminding, new Set(), FRIDAY_MORNING, 0), []);
  });

  it("crosses a month boundary correctly", () => {
    const planned = plannedReminders(reminding, new Set(), new Date(2026, 8, 29, 7, 0, 0), 3);
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-29", "2026-09-30", "2026-10-01"]
    );
  });

  it("reminds every day for an uncompleted one-off", () => {
    const planned = plannedReminders(
      { ...reminding, scheduleType: "once", daysOfWeek: MON_WED_FRI },
      new Set(),
      FRIDAY_MORNING,
      3
    );
    assert.deepEqual(
      planned.map((p) => p.date),
      ["2026-09-25", "2026-09-26", "2026-09-27"]
    );
  });

  it("stops reminding entirely once a one-off is done", () => {
    // The completed date isn't in the window at all, so a naive
    // "skip completed days" rule would keep reminding forever.
    const planned = plannedReminders(
      { ...reminding, scheduleType: "once" },
      new Set(["2026-09-20"]),
      FRIDAY_MORNING,
      5
    );
    assert.deepEqual(planned, []);
  });
});

describe("buildDayStatus priority from waiting time", () => {
  const interval = (id: number, energyCost: number, intervalDays: number) =>
    makeTask({ id, energyCost, scheduleType: "interval", intervalDays });

  it("gives the longest-waiting task the budget ahead of cheaper work", () => {
    // The shower costs 5 and has waited 4 days; two 2-cost dailies would otherwise
    // soak up the 6-point budget first and leave it marked as not fitting.
    const tasks = [
      makeTask({ id: 1, energyCost: 2 }),
      makeTask({ id: 2, energyCost: 2 }),
      interval(3, 5, 2),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 6,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[3, new Set(["2026-09-19"])]]),
    });

    const shower = status.tasks.find((t) => t.id === 3);
    assert.equal(shower?.daysWaiting, 4);
    assert.equal(shower?.fitsRemainingBudget, true, "waiting work should win the slot");
    // 6 - 5 leaves 1, enough for neither 2-cost daily.
    assert.deepEqual(
      status.tasks.filter((t) => t.fitsRemainingBudget).map((t) => t.id),
      [3]
    );
  });

  it("orders by waiting time, then by cost", () => {
    const tasks = [interval(1, 9, 2), interval(2, 1, 2), makeTask({ id: 3, energyCost: 4 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 20,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([
        [1, new Set(["2026-09-22"])], // waiting 1
        [2, new Set(["2026-09-20"])], // waiting 3
      ]),
    });
    // id 2 waited longest, then id 1, then the daily with no waiting time.
    assert.deepEqual(
      status.tasks.map((t) => t.id),
      [2, 1, 3]
    );
  });

  it("falls back to cheapest-first when nothing is waiting", () => {
    const tasks = [
      makeTask({ id: 1, energyCost: 5 }),
      makeTask({ id: 2, energyCost: 1 }),
      makeTask({ id: 3, energyCost: 3 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 20,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map(),
    });
    assert.deepEqual(
      status.tasks.map((t) => t.id),
      [2, 3, 1]
    );
  });

  it("files a not-yet-due interval task under upcoming", () => {
    const tasks = [interval(1, 2, 3)];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set(["2026-09-24"])]]),
    });
    assert.equal(status.tasks[0].scheduledToday, false);
    assert.equal(status.tasks[0].fitsRemainingBudget, false);
  });

  it("reports an on-time streak for an interval task", () => {
    // Previously reported 0 because a calendar-day streak was meaningless here;
    // it now counts completions that each landed within the interval.
    const tasks = [interval(1, 2, 2)];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set([FRIDAY, "2026-09-23"])]]),
    });
    assert.equal(status.tasks[0].streak, 2);
  });
});

describe("buildDayStatus with essentials and restorative tasks", () => {
  it("allocates essentials before anything that has been waiting longer", () => {
    // Meds cost 3 and have waited nothing; laundry costs 4 and has waited 6 days.
    // Budget of 4 can only cover one, and it has to be the meds.
    const tasks = [
      makeTask({ id: 1, name: "meds", energyCost: 3, isEssential: true }),
      makeTask({ id: 2, name: "laundry", energyCost: 4, scheduleType: "interval", intervalDays: 3 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 4,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[2, new Set(["2026-09-16"])]]),
    });
    assert.deepEqual(
      status.tasks.map((t) => t.id),
      [1, 2],
      "the essential should be ordered first"
    );
    assert.equal(status.tasks[0].fitsRemainingBudget, true);
    assert.equal(status.tasks[1].fitsRemainingBudget, false);
  });

  it("gives energy back for a restorative task", () => {
    const tasks = [makeTask({ id: 1, name: "nap", energyCost: -3 })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 5,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
    });
    assert.equal(status.spent, -3);
    assert.equal(status.remaining, 8);
  });

  it("keeps a restorative task available even when already over budget", () => {
    // The naive "cost <= remaining" test gets this backwards: -3 <= -6 is false,
    // so a nap would be marked unavailable exactly when it's most needed.
    const tasks = [
      makeTask({ id: 1, name: "big thing", energyCost: 11 }),
      makeTask({ id: 2, name: "nap", energyCost: -3 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 5,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map(),
    });
    assert.equal(status.remaining, -6);
    const nap = status.tasks.find((t) => t.id === 2);
    assert.equal(nap?.fitsRemainingBudget, true);
  });

  it("lets a restorative task free up room for other work", () => {
    const tasks = [
      makeTask({ id: 1, name: "nap", energyCost: -2 }),
      makeTask({ id: 2, name: "shop", energyCost: 5 }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 4,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map(),
    });
    // Nap sorts first (cheapest), lifting remaining to 6, so the 5-cost task fits.
    assert.deepEqual(
      status.tasks.map((t) => [t.id, t.fitsRemainingBudget]),
      [
        [1, true],
        [2, true],
      ]
    );
  });
});

describe("buildDayStatus with one-off tasks", () => {
  const noDates = new Map<number, Set<string>>();

  it("shows an uncompleted one-off regardless of weekday", () => {
    const tasks = [makeTask({ id: 1, scheduleType: "once", daysOfWeek: MON_WED_FRI })];
    const status = buildDayStatus({
      tasks,
      date: SATURDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: noDates,
    });
    assert.equal(status.tasks.length, 1);
    assert.equal(status.tasks[0].scheduledToday, true);
  });

  it("still shows a one-off on the day it was completed", () => {
    const tasks = [makeTask({ id: 1, energyCost: 4, scheduleType: "once" })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set([FRIDAY])]]),
    });
    assert.equal(status.tasks.length, 1);
    assert.equal(status.tasks[0].completedToday, true);
    assert.equal(status.spent, 4);
  });

  it("removes a one-off completed on an earlier day", () => {
    const tasks = [makeTask({ id: 1, scheduleType: "once" })];
    const status = buildDayStatus({
      tasks,
      date: SATURDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set([FRIDAY])]]),
    });
    assert.deepEqual(status.tasks, []);
  });

  it("reports no streak for a one-off", () => {
    const tasks = [makeTask({ id: 1, scheduleType: "once" })];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set([1]),
      completedDatesByTask: new Map([[1, new Set([FRIDAY, "2026-09-24"])]]),
    });
    assert.equal(status.tasks[0].streak, 0);
  });

  it("leaves repeating tasks untouched by retirement", () => {
    const tasks = [makeTask({ id: 1, scheduleType: "daily" })];
    const status = buildDayStatus({
      tasks,
      date: SATURDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map([[1, new Set([FRIDAY])]]),
    });
    assert.equal(status.tasks.length, 1);
  });
});

describe("groupByTimeOfDay", () => {
  it("orders groups morning, afternoon, evening, then anytime", () => {
    const tasks = [
      { id: 1, timeOfDay: "anytime" as const },
      { id: 2, timeOfDay: "evening" as const },
      { id: 3, timeOfDay: "morning" as const },
      { id: 4, timeOfDay: "afternoon" as const },
    ];
    assert.deepEqual(
      groupByTimeOfDay(tasks).map((g) => g.timeOfDay),
      ["morning", "afternoon", "evening", "anytime"]
    );
  });

  it("omits empty groups", () => {
    const tasks = [{ id: 1, timeOfDay: "evening" as const }];
    assert.deepEqual(
      groupByTimeOfDay(tasks).map((g) => g.timeOfDay),
      ["evening"]
    );
  });

  it("preserves input order within a group so greedy budget order survives", () => {
    const tasks = [
      { id: 1, timeOfDay: "morning" as const },
      { id: 2, timeOfDay: "evening" as const },
      { id: 3, timeOfDay: "morning" as const },
    ];
    const morning = groupByTimeOfDay(tasks).find((g) => g.timeOfDay === "morning");
    assert.deepEqual(morning?.tasks.map((t) => t.id), [1, 3]);
  });

  it("returns nothing for no tasks", () => {
    assert.deepEqual(groupByTimeOfDay([]), []);
  });

  it("keeps every task when grouping a full day", () => {
    const tasks = [
      makeTask({ id: 1, energyCost: 1, timeOfDay: "evening" }),
      makeTask({ id: 2, energyCost: 2, timeOfDay: "morning" }),
      makeTask({ id: 3, energyCost: 3, timeOfDay: "morning" }),
    ];
    const status = buildDayStatus({
      tasks,
      date: FRIDAY,
      budget: 10,
      completedTaskIds: new Set(),
      completedDatesByTask: new Map(),
    });
    const grouped = groupByTimeOfDay(status.tasks);
    assert.equal(grouped.flatMap((g) => g.tasks).length, 3);
    // cheapest-first ordering from buildDayStatus survives inside the group
    assert.deepEqual(
      grouped.find((g) => g.timeOfDay === "morning")?.tasks.map((t) => t.id),
      [2, 3]
    );
  });
});

describe("buildUsageTrend", () => {
  const energy = (spent: number, restored = 0) => ({ spent, restored });

  it("prefers each day's saved budget over the current default", () => {
    const trend = buildUsageTrend(
      ["2026-09-24", "2026-09-25"],
      { "2026-09-24": 6, "2026-09-25": 12 },
      { "2026-09-25": energy(4) },
      99
    );
    assert.deepEqual(
      trend.map((d) => [d.date, d.budget, d.spent]),
      [
        ["2026-09-24", 6, 0],
        ["2026-09-25", 12, 4],
      ]
    );
  });

  it("falls back only for days with no saved budget", () => {
    const trend = buildUsageTrend(["2026-09-24"], { "2026-09-24": null }, {}, 10);
    assert.equal(trend[0].budget, 10);
    assert.equal(trend[0].hasExplicitBudget, false);
  });

  it("treats a saved budget of 0 as explicit", () => {
    const trend = buildUsageTrend(["2026-09-24"], { "2026-09-24": 0 }, {}, 10);
    assert.equal(trend[0].budget, 0);
    assert.equal(trend[0].hasExplicitBudget, true);
  });

  it("raises capacity by what was restored rather than lowering spend", () => {
    // The bug this fixes: netting a restorative against spend produced a negative
    // number, which drew as no bar at all and read as "spent -2".
    const trend = buildUsageTrend(
      ["2026-09-25"],
      { "2026-09-25": 10 },
      { "2026-09-25": energy(3, 2) },
      10
    );
    assert.equal(trend[0].spent, 3, "spent stays what was actually expended");
    assert.equal(trend[0].restored, 2);
    assert.equal(trend[0].capacity, 12, "restoring gives you more to spend");
  });

  it("never reports negative spend on a purely restorative day", () => {
    const trend = buildUsageTrend(
      ["2026-09-25"],
      { "2026-09-25": 7 },
      { "2026-09-25": energy(0, 2) },
      7
    );
    assert.equal(trend[0].spent, 0);
    assert.equal(trend[0].capacity, 9);
  });

  it("defaults a day with no completions to zero of both", () => {
    const trend = buildUsageTrend(["2026-09-25"], { "2026-09-25": 8 }, {}, 8);
    assert.equal(trend[0].spent, 0);
    assert.equal(trend[0].restored, 0);
    assert.equal(trend[0].capacity, 8);
  });
});
