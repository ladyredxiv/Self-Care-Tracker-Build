import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildHouseholdShare,
  describeHouseholdShare,
  describeMerge,
  HOUSEHOLD_FORMAT_VERSION,
  HouseholdShareFile,
  householdShareFileName,
  normaliseSyncConfig,
  parseHouseholdShare,
  planMerge,
  randomId,
  randomSyncKey,
  serializeHouseholdShare,
  SharedCompletion,
  SharedTask,
  SYNC_KEY_LENGTH,
} from "./householdFormat";

const SHARED_AT = "2026-12-07T19:24:22.000Z";

function sharedTask(overrides: Partial<SharedTask> = {}): SharedTask {
  return {
    sharedId: "dishes",
    name: "Washing up",
    energyCost: 2,
    category: "chores",
    timeOfDay: "evening",
    scheduleType: "interval",
    daysOfWeek: [],
    intervalDays: 2,
    isEssential: false,
    icon: "🍽️",
    ...overrides,
  };
}

const SAM_ID = "sam-member-id";
const ALEX_ID = "alex-member-id";

function sharedCompletion(overrides: Partial<SharedCompletion> = {}): SharedCompletion {
  return {
    sharedId: "dishes",
    date: "2026-12-06",
    completedAt: "2026-12-06T18:00:00.000Z",
    spoonsSpent: 2,
    completedById: SAM_ID,
    completedBy: "Sam",
    ...overrides,
  };
}

function shareFile(overrides: Partial<HouseholdShareFile> = {}): HouseholdShareFile {
  return {
    ...buildHouseholdShare({
      household: { id: "house1", name: "Flat 3" },
      sharedBy: "Sam",
      sharedById: SAM_ID,
      tasks: [sharedTask()],
      completions: [sharedCompletion()],
      sharedAt: SHARED_AT,
    }),
    ...overrides,
  };
}

describe("round trip", () => {
  it("parses what it serializes", () => {
    const result = parseHouseholdShare(serializeHouseholdShare(shareFile()));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.formatVersion, HOUSEHOLD_FORMAT_VERSION);
    assert.equal(result.file.household.name, "Flat 3");
    assert.equal(result.file.sharedBy, "Sam");
    assert.deepEqual(result.file.tasks, [sharedTask()]);
    assert.deepEqual(result.file.completions, [sharedCompletion()]);
  });
});

describe("householdShareFileName", () => {
  it("builds a filesystem-safe sortable name", () => {
    const name = householdShareFileName(SHARED_AT);
    assert.equal(name, "spoons-household-2026-12-07-19-24-22.json");
    assert.ok(!/[:]/.test(name), "must not contain colons");
  });
});

describe("randomId", () => {
  it("is the requested length and uses no ambiguous characters", () => {
    assert.equal(randomId(12, () => 0.5).length, 12);
    assert.doesNotMatch(randomId(200, Math.random), /[lio01]/);
  });

  it("is deterministic given a deterministic source", () => {
    const constant = () => 0.5;
    assert.equal(randomId(6, constant), randomId(6, constant));
  });

  it("stays in range at the top of the interval", () => {
    assert.equal(randomId(4, () => 0.9999999).length, 4);
  });
});

describe("parseHouseholdShare rejects bad input", () => {
  it("rejects non-JSON", () => {
    const result = parseHouseholdShare("not json");
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /valid JSON/);
  });

  it("rejects a backup file, which is the easy mistake to make", () => {
    const result = parseHouseholdShare(
      JSON.stringify({ app: "spoons", formatVersion: 7, data: {} })
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /backup file won't work/);
  });

  it("rejects a file from a newer format", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ formatVersion: HOUSEHOLD_FORMAT_VERSION + 1 }))
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /newer version/);
  });

  it("rejects a file with no household identity", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ household: { id: "", name: "" } }))
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /which household/);
  });

  it("rejects a task with no shared id", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ tasks: [sharedTask({ sharedId: "" })] }))
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /no id or name/);
  });

  it("rejects a file missing its lists entirely", () => {
    const result = parseHouseholdShare(
      JSON.stringify({
        app: "spoons-household",
        formatVersion: 1,
        household: { id: "h", name: "n" },
      })
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /task or completion list/);
  });
});

describe("parseHouseholdShare tolerates survivable gaps", () => {
  it("drops completions for tasks the file doesn't list, rather than failing", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(
        shareFile({
          completions: [sharedCompletion(), sharedCompletion({ sharedId: "deleted-task" })],
        })
      )
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.completions.length, 1);
  });

  it("drops a completion with no usable date", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ completions: [sharedCompletion({ date: "friday" })] }))
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.completions.length, 0);
  });

  it("falls back on unrecognised schedule and time-of-day values", () => {
    const raw = JSON.stringify({
      app: "spoons-household",
      formatVersion: 1,
      sharedAt: SHARED_AT,
      household: { id: "house1", name: "Flat 3" },
      sharedBy: "Sam",
      tasks: [{ sharedId: "x", name: "Bins", scheduleType: "fortnightly", timeOfDay: "dusk" }],
      completions: [],
    });
    const result = parseHouseholdShare(raw);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.tasks[0].scheduleType, "daily");
    assert.equal(result.file.tasks[0].timeOfDay, "anytime");
    assert.equal(result.file.tasks[0].energyCost, 0);
  });

  it("keeps only the first task claiming a sharedId", () => {
    // A sharedId is the task's identity, so a duplicate is meaningless — and left
    // in, both would reach a plain INSERT against the unique index and roll the
    // whole merge back.
    const result = parseHouseholdShare(
      serializeHouseholdShare(
        shareFile({
          tasks: [
            sharedTask({ sharedId: "dup", name: "First" }),
            sharedTask({ sharedId: "dup", name: "Second" }),
          ],
          completions: [],
        })
      )
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.file.tasks.map((t) => t.name), ["First"]);
  });

  it("keeps completions belonging to a deduplicated task", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(
        shareFile({
          tasks: [sharedTask({ sharedId: "dup" }), sharedTask({ sharedId: "dup" })],
          completions: [sharedCompletion({ sharedId: "dup" })],
        })
      )
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.completions.length, 1);
  });

  it("derives a member id for a file written without one", () => {
    const raw = JSON.stringify({
      app: "spoons-household",
      formatVersion: 1,
      sharedAt: SHARED_AT,
      household: { id: "house1", name: "Flat 3" },
      sharedBy: "Sam",
      tasks: [sharedTask()],
      completions: [{ sharedId: "dishes", date: "2026-12-06", completedBy: "Sam" }],
    });
    const result = parseHouseholdShare(raw);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    // Prefixed so it can never collide with a generated id and be mistaken for a
    // real member: the fallback degrades to name matching, nothing worse.
    assert.equal(result.file.sharedById, "name:Sam");
    assert.equal(result.file.completions[0].completedById, "name:Sam");
  });

  it("drops out-of-range weekdays", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(
        shareFile({
          tasks: [sharedTask({ scheduleType: "weekdays", daysOfWeek: [1, 9, 3] as any })],
        })
      )
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.file.tasks[0].daysOfWeek, [1, 3]);
  });
});

describe("planMerge", () => {
  const context = (known: string[], memberId = ALEX_ID) => ({
    knownTaskIds: new Set(known),
    memberId,
  });

  it("creates shared tasks this device hasn't seen", () => {
    const plan = planMerge(shareFile(), context([]));
    assert.deepEqual(plan.create.map((t) => t.sharedId), ["dishes"]);
    assert.equal(plan.update.length, 0);
  });

  it("updates shared tasks it already has, keyed on sharedId not name", () => {
    const plan = planMerge(
      shareFile({ tasks: [sharedTask({ name: "Dishes (renamed)" })] }),
      context(["dishes"])
    );
    assert.equal(plan.create.length, 0);
    assert.deepEqual(plan.update.map((t) => t.name), ["Dishes (renamed)"]);
  });

  it("leaves local shared tasks the file omits alone, so a stale file can't wipe a list", () => {
    const plan = planMerge(shareFile({ tasks: [] }), context(["dishes", "bins"]));
    assert.equal(plan.create.length, 0);
    assert.equal(plan.update.length, 0);
  });

  it("keeps a housemate's completion attributed to them", () => {
    const plan = planMerge(shareFile(), context(["dishes"]));
    assert.deepEqual(plan.completions.map((c) => c.completedBy), ["Sam"]);
    assert.deepEqual(plan.completions.map((c) => c.completedById), [SAM_ID]);
  });

  it("claims back our own completions coming home from a round trip", () => {
    const plan = planMerge(
      shareFile({ completions: [sharedCompletion({ completedById: ALEX_ID })] }),
      context(["dishes"], ALEX_ID)
    );
    // Null on both is what marks a completion as this device's own, and so as
    // something that counts towards its spend.
    assert.deepEqual(plan.completions.map((c) => c.completedBy), [null]);
    assert.deepEqual(plan.completions.map((c) => c.completedById), [null]);
  });

  it("does not claim a same-named housemate's completion as our own", () => {
    // Two people called Sam. Matching on the name would turn the other Sam's
    // chore into this one's own work and quietly charge them for it.
    const plan = planMerge(
      shareFile({
        sharedBy: "Sam",
        sharedById: SAM_ID,
        completions: [sharedCompletion({ completedById: SAM_ID, completedBy: "Sam" })],
      }),
      context(["dishes"], "the-other-sam")
    );
    assert.deepEqual(plan.completions.map((c) => c.completedBy), ["Sam"]);
    assert.deepEqual(plan.completions.map((c) => c.completedById), [SAM_ID]);
  });

  it("still claims our own work back after we have renamed ourselves", () => {
    // The file holds the name we had when they synced; the id is what persists.
    const plan = planMerge(
      shareFile({ completions: [sharedCompletion({ completedById: ALEX_ID, completedBy: "Al" })] }),
      context(["dishes"], ALEX_ID)
    );
    assert.deepEqual(plan.completions.map((c) => c.completedBy), [null]);
  });

  it("carries the recorded cost and moment through unchanged", () => {
    const plan = planMerge(shareFile(), context(["dishes"]));
    assert.equal(plan.completions[0].spoonsSpent, 2);
    assert.equal(plan.completions[0].completedAt, "2026-12-06T18:00:00.000Z");
    assert.equal(plan.completions[0].date, "2026-12-06");
  });
});

describe("describeHouseholdShare", () => {
  it("names the household, the sharer and the date", () => {
    assert.equal(
      describeHouseholdShare(shareFile()),
      '"Flat 3" — 1 shared task, shared by Sam on 2026-12-07'
    );
  });

  it("pluralises and copes with a missing date", () => {
    assert.match(
      describeHouseholdShare(
        shareFile({ tasks: [sharedTask(), sharedTask({ sharedId: "bins" })], sharedAt: "" })
      ),
      /2 shared tasks, shared by Sam on an unknown date/
    );
  });
});

describe("describeMerge", () => {
  it("reports a join differently from a routine sync", () => {
    const outcome = { created: 2, updated: 0, completionsAdded: 5 };
    assert.equal(describeMerge(outcome, true), "You're in. Brought over 2 new shared tasks, 5 completions.");
    assert.equal(describeMerge(outcome, false), "Synced: 2 new shared tasks, 5 completions.");
  });

  it("says plainly when a sync changed nothing", () => {
    assert.equal(
      describeMerge({ created: 0, updated: 0, completionsAdded: 0 }, false),
      "Synced: nothing new."
    );
  });
});

describe("sync config in a share file", () => {
  const SYNC = { endpoint: "https://spoons-sync.example.workers.dev", key: "a".repeat(SYNC_KEY_LENGTH) };

  it("omits the sync block entirely for a file-only household", () => {
    const file = buildHouseholdShare({
      household: { id: "house1", name: "Flat 3" },
      sharedBy: "Sam",
      sharedById: SAM_ID,
      tasks: [],
      completions: [],
      sharedAt: SHARED_AT,
      sync: null,
    });
    // Absent rather than null, so a file-only household's file carries no empty
    // block to puzzle over.
    assert.equal("sync" in file, false);
  });

  it("carries sync details through a round trip, so joining by file sets sync up", () => {
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ sync: SYNC }))
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.file.sync, SYNC);
  });

  it("says out loud that a household syncs over the internet", () => {
    assert.match(describeHouseholdShare(shareFile({ sync: SYNC })), /syncs over the internet/);
    assert.doesNotMatch(describeHouseholdShare(shareFile()), /syncs over the internet/);
  });

  it("still merges a file whose sync block is unusable", () => {
    // Dropped, not rejected: a bad sync block is still a perfectly good task list.
    const result = parseHouseholdShare(
      serializeHouseholdShare(shareFile({ sync: { endpoint: "nonsense", key: SYNC.key } }))
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.sync, undefined);
    assert.equal(result.file.tasks.length, 1);
  });
});

describe("normaliseSyncConfig", () => {
  const KEY = "b".repeat(SYNC_KEY_LENGTH);

  it("accepts an https endpoint and strips trailing slashes", () => {
    assert.deepEqual(normaliseSyncConfig({ endpoint: "https://host.dev//", key: KEY }), {
      endpoint: "https://host.dev",
      key: KEY,
    });
  });

  it("refuses plain http, which would leak the key to the network", () => {
    assert.equal(normaliseSyncConfig({ endpoint: "http://host.dev", key: KEY }), null);
  });

  it("refuses a short key, since the key is the household's only credential", () => {
    assert.equal(normaliseSyncConfig({ endpoint: "https://host.dev", key: "tooshort" }), null);
  });

  it("refuses junk rather than throwing on it", () => {
    for (const raw of [null, undefined, "https://host.dev", 42, {}, { endpoint: "https://host.dev" }]) {
      assert.equal(normaliseSyncConfig(raw), null);
    }
  });
});

describe("randomSyncKey", () => {
  /**
   * MIN_KEY_LENGTH in server/worker.js. Duplicated here because the worker is a
   * separate deploy unit that this project can't import from.
   *
   * This pairing has already failed once in the direction that matters: the
   * worker floor was 24 while the app generated 20, so the worker rejected every
   * key the app could produce and sync was impossible. The assertion below is
   * the one that would have caught it — the original asserted `>= 20`, which is
   * just SYNC_KEY_LENGTH restated and can never fail.
   */
  const WORKER_MIN_KEY_LENGTH = 20;

  it("generates a key the worker will actually accept", () => {
    assert.equal(randomSyncKey(() => 0).length, SYNC_KEY_LENGTH);
    assert.ok(
      SYNC_KEY_LENGTH >= WORKER_MIN_KEY_LENGTH,
      `app generates ${SYNC_KEY_LENGTH}-character keys but the worker refuses anything under ${WORKER_MIN_KEY_LENGTH}`
    );
  });

  it("draws from the same misreading-proof alphabet as every other id", () => {
    assert.match(randomSyncKey(), /^[abcdefghjkmnpqrstuvwxyz23456789]+$/);
  });
});
