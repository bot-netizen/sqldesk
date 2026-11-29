import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

/*
  The system status page refreshes itself every minute, and is read when
  something is already wrong -- so a refresh that fails must leave the figures
  on screen rather than handing the page to the error boundary. That it keeps
  polling afterwards is what lets it recover on its own.

  It is also what gets pasted into a bug report, so the copied text is tested
  as text: every figure, with clock times, and Redis memory once.
*/
jest.mock("@/services/recordEvent", () => jest.fn());

const mockGet = jest.fn();
jest.mock("@/services/axios", () => ({ axios: { get: (...args) => mockGet(...args) } }));

// eslint-disable-next-line import/first
import SystemStatus, { bugReportText, queueRows, queueState, statusFigures } from "./SystemStatus";

// What /status.json returns, with the manager's times as Redis hands them back: strings.
const STATUS = {
  version: "0.8.7",
  redis_used_memory: 2726880,
  redis_used_memory_human: "2.60M",
  queries_count: 24,
  query_results_count: 33,
  unused_query_results_count: 0,
  dashboards_count: 3,
  widgets_count: 31,
  manager: {
    started_at: "1764424800.25",
    last_refresh_at: "1764424801.5",
    outdated_queries_count: "0",
    query_ids: "[]",
    queues: { queries: { size: 4 }, schemas: { size: 0 }, periodic: { size: 0 } },
  },
  database_metrics: {
    metrics: [
      ["Query Results Size", 21810380],
      ["SQLDesk DB Size", 34183577],
    ],
  },
  workers: [],
};

/**
 * Answers `/status.json` with each of `answers` in turn (the last one from
 * then on), and leaves the gauges unanswered: these tests are about the
 * status refresh, which the gauges' own ten-second refresh must not consume.
 */
function statusAnswers(...answers) {
  const queue = [...answers];
  return (url) => {
    if (url !== "/status.json") {
      return new Promise(() => {});
    }
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
}

describe("admin System Status", () => {
  let logged;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    logged = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    logged.mockRestore();
  });

  async function render(onError = jest.fn()) {
    let wrapper;
    await act(async () => {
      wrapper = mount(<SystemStatus onError={onError} />);
    });
    wrapper.update();
    return wrapper;
  }

  test("a failed refresh keeps the page, and says the figures are old", async () => {
    mockGet.mockImplementation(statusAnswers(STATUS, new Error("Bad gateway")));
    const onError = jest.fn();
    const shown = await render(onError);
    expect(shown.find('[data-test="StaleNotice"]').exists()).toBe(false);

    await act(async () => {
      jest.advanceTimersByTime(60 * 1000);
      await Promise.resolve();
      await Promise.resolve();
    });
    shown.update();

    expect(shown.find('[data-test="StaleNotice"]').exists()).toBe(true);
    expect(shown.text()).toContain("SQLDesk database");
    expect(onError).not.toHaveBeenCalled();
  });

  test("and the next refresh that works takes the notice away", async () => {
    mockGet.mockImplementation(statusAnswers(STATUS, new Error("Bad gateway"), STATUS));
    const shown = await render();

    for (let tick = 0; tick < 2; tick += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        jest.advanceTimersByTime(60 * 1000);
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    shown.update();

    expect(shown.find('[data-test="StaleNotice"]').exists()).toBe(false);
  });

  test("the first load failing is still the error boundary's business", async () => {
    const error = new Error("Internal server error");
    mockGet.mockRejectedValue(error);
    const onError = jest.fn();

    await render(onError);

    expect(onError).toHaveBeenCalledWith(error);
  });

  test("says Redis memory once, in words, and never the byte count", async () => {
    mockGet.mockResolvedValue(STATUS);
    const shown = await render();
    const text = shown.text();

    expect(text.split("Redis memory")).toHaveLength(2);
    expect(text).toContain("2.6 MB");
    expect(text).not.toContain("2726880");
    expect(text).not.toContain("2,726,880");
    expect(text).not.toContain("2.60M");
  });

  test("uses plain labels, not the endpoint's field names", async () => {
    mockGet.mockResolvedValue(STATUS);
    const shown = await render();
    const text = shown.text();

    expect(text).toContain("Query results");
    expect(text).toContain("Results nothing points at");
    expect(text).not.toContain("Query Results Count");
    expect(text).not.toContain("SQLDesk DB Size");
    expect(shown.find(".badge").exists()).toBe(false);
  });

  test("before the gauges are read, shows each queue's waiting count from the status", async () => {
    mockGet.mockImplementation((url) => (url === "/status.json" ? Promise.resolve(STATUS) : new Promise(() => {})));
    const shown = await render();
    const queues = shown.find('[data-test="SystemStatusQueues"]').hostNodes();

    expect(queues.find(".system-status__queue-name").map((name) => name.text())).toEqual([
      "queries",
      "schemas",
      "periodic",
    ]);
    expect(queues.find('[data-test="Queue-queries"]').hostNodes().text()).toContain("4 waiting");
  });

  test("with the gauges, each queue says who takes it, what runs and what waits", async () => {
    const gauges = {
      queues: {
        notebooks: { queued: 0, started: 0, workers: 0 },
        queries: { queued: 5, started: 2, workers: 2 },
        schemas: { queued: 0, started: 0, workers: 1 },
      },
      workers: { total: 3, busy: 2 },
      redis: {},
    };
    mockGet.mockImplementation((url) => Promise.resolve(url === "/status.json" ? STATUS : gauges));
    const shown = await render();
    await act(async () => {});
    shown.update();
    const queues = shown.find('[data-test="SystemStatusQueues"]').hostNodes();
    const row = (name) => queues.find(`[data-test="Queue-${name}"]`).hostNodes().text();

    expect(mockGet).toHaveBeenCalledWith("/api/admin/overview/gauges");
    expect(queues.find(".kit-card__aside").text()).toBe("3 workers · 2 running · 5 waiting");
    expect(row("queries")).toContain("2 workers take it");
    expect(row("queries")).toContain("2 of 2 workers busy");
    expect(row("queries")).toContain("5 waiting");
    expect(row("queries")).toContain("Backing up");
    expect(row("notebooks")).toContain("no worker takes it");
    expect(row("notebooks")).toContain("No worker");
    expect(row("schemas")).toContain("Idle");
  });

  test("copies every figure for a bug report, and says it did", async () => {
    const writeText = jest.fn().mockResolvedValue();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mockGet.mockResolvedValue(STATUS);
    const shown = await render();

    await act(async () => {
      shown.find('button[data-test="CopyForBugReport"]').simulate("click");
      await Promise.resolve();
      await Promise.resolve();
    });
    shown.update();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain("SQLDesk 0.8.7");
    expect(shown.find('button[data-test="CopyForBugReport"]').text()).toContain("Copied");

    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    shown.update();
    expect(shown.find('button[data-test="CopyForBugReport"]').text()).toContain("Copy for a bug report");

    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
});

describe("the bug report text", () => {
  const readAt = Date.UTC(2026, 10, 29, 14, 3, 5);

  it("carries every figure, with clock times rather than ages", () => {
    expect(bugReportText(STATUS, readAt)).toBe(
      [
        "SQLDesk 0.8.7 — system status, read 2026-11-29 14:03:05 UTC",
        "",
        "Instance",
        "Version: 0.8.7",
        "Query manager’s last pass: 2025-11-29 14:00:01 UTC",
        "Last pass started: 2025-11-29 14:00:00 UTC",
        "Outdated queries: 0",
        "",
        "Content",
        "Dashboards: 3",
        "Widgets: 31",
        "Queries: 24",
        "Query results: 33",
        "Results nothing points at: 0",
        "",
        "Storage",
        "SQLDesk database: 32.6 MB",
        "Query results in it: 20.8 MB",
        "Redis memory: 2.6 MB",
        "",
        "Queues (jobs waiting for a worker)",
        "queries: 4",
        "schemas: 0",
        "periodic: 0",
      ].join("\n")
    );
  });

  it("says when the query manager has not run, rather than a date in 1970", () => {
    const text = bugReportText({ ...STATUS, manager: { queues: {} } }, readAt);

    expect(text).toContain("Query manager’s last pass: not yet");
    expect(text).toContain("Outdated queries: —");
    expect(text).not.toContain("1970");
  });

  it("leaves out the result counts on an install that does not count them", () => {
    const { query_results_count: a, unused_query_results_count: b, ...uncounted } = STATUS;
    const labels = statusFigures(uncounted).content.map(({ k }) => k);

    expect(labels).toEqual(["Dashboards", "Widgets", "Queries"]);
  });

  it("falls back to Redis's own figure when the byte count is missing", () => {
    const { redis_used_memory: bytes, ...noBytes } = STATUS;
    const storage = statusFigures(noBytes).storage.filter(({ k }) => k === "Redis memory");

    expect(storage).toEqual([{ k: "Redis memory", v: "2.60M" }]);
  });
});

describe("a queue's state", () => {
  test("is said from what waits, what runs and who takes it", () => {
    expect(queueState({ waiting: 0, running: 0, workers: 2 }).label).toBe("Idle");
    expect(queueState({ waiting: 0, running: 1, workers: 2 }).label).toBe("Working");
    expect(queueState({ waiting: 2, running: 2, workers: 2 }).label).toBe("Waiting");
    expect(queueState({ waiting: 3, running: 2, workers: 2 }).label).toBe("Backing up");
    expect(queueState({ waiting: 0, running: 0, workers: 0 })).toEqual({ label: "No worker", tone: "warning" });
    expect(queueState({ waiting: 1, running: 0, workers: 0 })).toEqual({ label: "No worker", tone: "critical" });
    // From /status.json alone the workers are unknown: waiting is all it can say.
    expect(queueState({ waiting: 4, running: null, workers: null }).label).toBe("Waiting");
  });

  test("falls back to the status's waiting counts until the gauges are read", () => {
    expect(queueRows(null, [{ name: "queries", size: 4 }])).toEqual([
      { name: "queries", waiting: 4, running: null, workers: null },
    ]);
  });
});
