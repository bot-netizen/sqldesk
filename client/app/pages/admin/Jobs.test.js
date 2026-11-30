import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

/*
  RQ Status: the workers one by one, the queues they take, and every job in
  hand -- all from RQ's own read, with ids linked rather than looked up.
*/
jest.mock("@/services/recordEvent", () => jest.fn());

const mockGet = jest.fn();
jest.mock("@/services/axios", () => ({ axios: { get: (...args) => mockGet(...args) } }));

// eslint-disable-next-line import/first
import Jobs, { currentJob, queuesFrom, runningJobs } from "./Jobs";

const QUERY_JOB = {
  id: "job-q",
  name: "sqldesk.tasks.queries.execution.execute_query",
  origin: "queries",
  enqueued_at: "2026-11-30T10:00:00",
  started_at: "2026-11-30T10:00:12",
  meta: { query_id: 44, data_source_id: 4, user_id: 1, scheduled: true },
};

const OTHER_JOB = {
  id: "job-e",
  name: "sqldesk.tasks.general.send_mail",
  origin: "emails",
  enqueued_at: "2026-11-30T10:00:00",
  started_at: "2026-11-30T10:00:01",
  meta: {},
};

const STATUS = {
  queues: {
    queries: { name: "queries", queued: 3, started: [QUERY_JOB] },
    emails: { name: "emails", queued: 0, started: [OTHER_JOB] },
  },
  workers: [
    {
      name: "w1",
      hostname: "worker-a",
      pid: 7,
      queues: "queries, schemas",
      state: "busy",
      current_job: "job-q (execute_query)",
      successful_jobs: 120,
      failed_jobs: 2,
      total_working_time: 3700,
      birth_date: "2026-11-28T10:00:00",
    },
    {
      name: "w2",
      hostname: "worker-b",
      pid: 8,
      queues: "emails, periodic",
      state: "idle",
      current_job: null,
      successful_jobs: 5,
      failed_jobs: 0,
      total_working_time: 10,
      birth_date: "2026-11-30T09:00:00",
    },
  ],
};

async function render() {
  mockGet.mockResolvedValue(STATUS);
  let wrapper;
  await act(async () => {
    wrapper = mount(<Jobs />);
  });
  wrapper.update();
  return wrapper;
}

describe("RQ Status", () => {
  test("counts what is busy, running, waiting and failed", async () => {
    const wrapper = await render();
    const tiles = wrapper
      .find('[data-test="StatTile"]')
      .hostNodes()
      .map((tile) => tile.text());

    expect(tiles[0]).toContain("1of 2");
    expect(tiles[1]).toContain("2jobs");
    expect(tiles[2]).toContain("3jobs");
    expect(tiles[3]).toContain("2jobs");
  });

  test("a worker row says what it is working on and what it has done", async () => {
    const wrapper = await render();
    const row = wrapper.find('[data-test="Worker-w1"]').hostNodes().text();

    expect(row).toContain("worker-a");
    expect(row).toContain("Busy");
    expect(row).toContain("execute_query job-q");
    expect(row).toContain("120");
    expect(row).toContain("worked 1h 1m");
  });

  test("a running query links to its query, source and person, and says how long it waited", async () => {
    const wrapper = await render();
    const row = wrapper.find('[data-test="Job-job-q"]').hostNodes();

    expect(row.find('a[href="queries/44"]').text()).toBe("Query 44");
    expect(row.find('a[href="data_sources/4"]')).toHaveLength(1);
    expect(row.text()).toContain("Scheduled");
    expect(row.text()).toContain("12s");
    expect(wrapper.find('[data-test="Job-job-e"]').hostNodes().text()).toContain("send_mail");
  });
});

describe("the queues, from RQ's own read", () => {
  test("count the workers on each, and list a queue only a worker names", () => {
    const rows = queuesFrom(STATUS.queues, STATUS.workers);

    expect(rows.map((row) => row.name)).toEqual(["emails", "periodic", "queries", "schemas"]);
    expect(rows.find((row) => row.name === "queries")).toEqual({ name: "queries", waiting: 3, running: 1, workers: 1 });
    expect(rows.find((row) => row.name === "periodic")).toEqual({
      name: "periodic",
      waiting: 0,
      running: 0,
      workers: 1,
    });
  });

  test("the running jobs, oldest start first, a query told from the rest", () => {
    const jobs = runningJobs(STATUS.queues);

    expect(jobs.map((job) => job.id)).toEqual(["job-e", "job-q"]);
    expect(jobs[1].query).toBe(true);
    expect(jobs[1].waited).toBe(12);
  });
});

describe("a worker's job in hand", () => {
  test("is named by its function first, then its id", () => {
    expect(currentJob("22029d9e-260f (record_event)")).toEqual({ id: "22029d9e-260f", name: "record_event" });
    expect(currentJob("something else")).toEqual({ id: "", name: "something else" });
  });
});
