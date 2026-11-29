import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import { usePoolOverview } from "./PoolUsage";
import { axios } from "@/services/axios";

function Probe({ dataSourceId }) {
  const { pools } = usePoolOverview(dataSourceId);
  return <span>{pools ? pools.map((pool) => pool.name).join(",") : "loading"}</span>;
}

describe("reading the query pools", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("asks for one source's pool when given a source, and every pool when not", async () => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ pools: [{ name: "ds:7" }] });
    let wrapper;
    await act(async () => {
      wrapper = mount(<Probe dataSourceId={7} />);
    });
    wrapper.update();

    expect(get).toHaveBeenCalledWith("api/admin/query_pools", { params: { data_source_id: 7 } });
    expect(wrapper.text()).toBe("ds:7");
    wrapper.unmount();

    await act(async () => {
      mount(<Probe />).unmount();
    });
    expect(get).toHaveBeenLastCalledWith("api/admin/query_pools", { params: {} });
  });
});
