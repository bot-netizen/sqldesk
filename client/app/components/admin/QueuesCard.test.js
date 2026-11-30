import React from "react";
import { mount } from "enzyme";

import QueuesCard, { queueState } from "./QueuesCard";

describe("a queue's state", () => {
  test("is said from what waits, what runs and who takes it", () => {
    expect(queueState({ waiting: 0, running: 0, workers: 2 }).label).toBe("Idle");
    expect(queueState({ waiting: 0, running: 1, workers: 2 }).label).toBe("Working");
    expect(queueState({ waiting: 2, running: 2, workers: 2 }).label).toBe("Waiting");
    expect(queueState({ waiting: 3, running: 2, workers: 2 }).label).toBe("Backing up");
    expect(queueState({ waiting: 0, running: 0, workers: 0 })).toEqual({ label: "No worker", tone: "warning" });
    expect(queueState({ waiting: 1, running: 0, workers: 0 })).toEqual({ label: "No worker", tone: "critical" });
  });
});

describe("the queues card", () => {
  test("says who takes each queue, what runs and what waits, with the totals", () => {
    const wrapper = mount(
      <QueuesCard
        queues={[
          { name: "queries", waiting: 5, running: 2, workers: 2 },
          { name: "notebooks", waiting: 0, running: 0, workers: 0 },
        ]}
        workers={{ total: 3, busy: 2 }}
      />
    );
    const row = (name) => wrapper.find(`[data-test="Queue-${name}"]`).hostNodes().text();

    expect(wrapper.find(".kit-card__aside").text()).toBe("3 workers · 2 running · 5 waiting");
    expect(row("queries")).toContain("2 of 2 workers busy");
    expect(row("queries")).toContain("Backing up");
    expect(row("notebooks")).toContain("no worker takes it");
  });
});
