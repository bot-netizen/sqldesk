import { mount } from "enzyme";
import Modal from "antd/lib/modal";

import User, { stoppedLine } from "@/services/user";

import { confirmDisable, DISABLE_EFFECTS } from "./disableUser";

/*
  Disabling is the kill switch for an account: it asks first, says what it
  ends, and does nothing if the admin keeps them.
*/

describe("disabling someone", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("says what it ends before it does it", async () => {
    let asked;
    jest.spyOn(Modal, "confirm").mockImplementation((config) => {
      asked = config;
    });
    const disable = jest.spyOn(User, "disableUser").mockResolvedValue({ id: 7, is_disabled: true, stopped_jobs: 2 });

    const answer = confirmDisable({ id: 7, name: "Dev" });
    expect(asked.title).toBe("Disable Dev?");
    expect(asked.okText).toBe("Disable");
    const content = mount(asked.content);
    DISABLE_EFFECTS.forEach((line) => expect(content.text()).toContain(line));
    expect(content.text()).toContain("scheduled refreshes go on");
    expect(disable).not.toHaveBeenCalled();

    await asked.onOk();
    expect(disable).toHaveBeenCalledWith({ id: 7, name: "Dev" });
    await expect(answer).resolves.toEqual({ id: 7, is_disabled: true, stopped_jobs: 2 });
  });

  test("does nothing when the admin keeps them", async () => {
    jest.spyOn(Modal, "confirm").mockImplementation((config) => config.onCancel());
    const disable = jest.spyOn(User, "disableUser");

    await expect(confirmDisable({ id: 7, name: "Dev" })).resolves.toBeNull();
    expect(disable).not.toHaveBeenCalled();
  });

  test("then says what was stopped, and only what it knows", () => {
    expect(stoppedLine(2)).toBe("Signed out everywhere, and 2 queries they had running or waiting were stopped.");
    expect(stoppedLine(1)).toBe("Signed out everywhere, and 1 query they had running or waiting was stopped.");
    expect(stoppedLine(0)).toBe("Signed out everywhere. Nothing of theirs was running.");
    // The server could not read their jobs: it does not claim nothing ran.
    expect(stoppedLine(null)).not.toContain("Nothing of theirs");
  });
});
