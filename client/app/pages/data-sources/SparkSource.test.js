import React from "react";
import { mount } from "enzyme";

import { minutesOf, sparkSummary, SparkTestCard } from "./SparkSource";

describe("minutesOf", () => {
  test("reads the idle time as it is shown, or as a bare number", () => {
    expect(minutesOf("30 minutes")).toBe(30);
    expect(minutesOf("45")).toBe(45);
    expect(minutesOf(" 5 min ")).toBe(5);
    expect(minutesOf("1 minute")).toBe(1);
  });

  test("refuses what is not a whole number of minutes", () => {
    expect(minutesOf("")).toBeNull();
    expect(minutesOf("0")).toBeNull();
    expect(minutesOf("half an hour")).toBeNull();
    expect(minutesOf("1.5 minutes")).toBeNull();
    expect(minutesOf("2 hours")).toBeNull();
    expect(minutesOf(undefined)).toBeNull();
  });
});

describe("sparkSummary", () => {
  const type = { name: "Spark Connect" };

  test("says what the source is for and how many notebooks use it", () => {
    expect(sparkSummary(type, { used_by_notebooks: 7 })).toBe("Spark Connect · notebook compute · used by 7 notebooks");
    expect(sparkSummary(type, { used_by_notebooks: 1 })).toBe("Spark Connect · notebook compute · used by 1 notebook");
    expect(sparkSummary(type, {})).toBe("Spark Connect · notebook compute · used by 0 notebooks");
  });
});

describe("SparkTestCard", () => {
  test("lists each check, a cross on the one that failed", () => {
    const card = mount(
      <SparkTestCard
        result={{
          ok: false,
          checks: [
            { ok: true, text: "The server answered in 0.3 s" },
            { ok: false, text: "Spark 3.5 on the cluster, 4.0.1 in SQLDesk's interpreter" },
          ],
        }}
      />
    );
    expect(card.text()).toContain("Not connected");
    const checks = card.find("[data-test='SparkCheck']").hostNodes();
    expect(checks).toHaveLength(2);
    expect(checks.at(0).hasClass("is-failed")).toBe(false);
    expect(checks.at(1).hasClass("is-failed")).toBe(true);
  });

  test("says why when the test did not get as far as any check", () => {
    const card = mount(<SparkTestCard result={{ ok: false, message: "Connection refused" }} />);
    expect(card.find("[data-test='SparkCheck']").hostNodes().text()).toBe("Connection refused");
  });
});
