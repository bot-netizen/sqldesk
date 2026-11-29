import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import Modal from "antd/lib/modal";

import QueryPoolSettings from "./QueryPoolSettings";
import { axios } from "@/services/axios";

/*
  One default size, here: what every pool that is on with no size of its own
  uses. "Turn on for all" only switches pools on; their size is the default.
*/
describe("query pools on Settings > General", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function render(values = { query_pool_default_slots: 6 }) {
    return mount(<QueryPoolSettings values={values} onChange={jest.fn()} loading={false} />);
  }

  test("calls the size the default, and says so", () => {
    const wrapper = render();

    expect(wrapper.find('label[htmlFor="query_pool_default_slots"]').text()).toBe("Default pool size");
    expect(wrapper.find("button.kit-info")).toHaveLength(1);
  });

  test("turning them all on switches pools on and sends no size", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({ turned_on: [3] });
    jest.spyOn(Modal, "confirm").mockImplementation(({ content, onOk }) => {
      expect(content).toContain("the default, 6 slots");
      return onOk();
    });
    const wrapper = render();

    await act(async () => {
      wrapper.find('button[data-test="TurnOnAllPools"]').simulate("click");
    });

    expect(post).toHaveBeenCalledWith("api/admin/query_pools/turn_on");
  });
});
