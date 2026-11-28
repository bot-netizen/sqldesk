import React from "react";
import { mount } from "enzyme";
import EstimateCostCheckbox from "./EstimateCostCheckbox";

describe("EstimateCostCheckbox", () => {
  it("turns on when clicked", () => {
    const onChange = jest.fn();
    const box = mount(<EstimateCostCheckbox checked={false} onChange={onChange} />);
    box.find("input").simulate("click");
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("turns off when clicked again", () => {
    const onChange = jest.fn();
    const box = mount(<EstimateCostCheckbox checked onChange={onChange} />);
    box.find("input").simulate("click");
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
