import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import { clientConfig, currentUser } from "@/services/auth";
import AlertSubscription from "@/services/alert-subscription";
import DestinationService from "@/services/destination";

import AlertDestinations from "./AlertDestinations";

/*
  An alert tells nobody until somebody says so. Nobody's address is filled in
  or shown for them: their own email is one choice, made with "Email me".
*/

async function render(subs) {
  jest.spyOn(DestinationService, "query").mockResolvedValue([]);
  jest.spyOn(AlertSubscription, "query").mockResolvedValue(subs);
  let wrapper;
  await act(async () => {
    wrapper = mount(<AlertDestinations alertId={5} />);
  });
  wrapper.update();
  return wrapper;
}

describe("an alert's destinations", () => {
  beforeEach(() => {
    currentUser.id = 1;
    currentUser.email = "dev@localhost";
    clientConfig.mailSettingsMissing = false;
    clientConfig.slackConfigured = false;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("start empty: no address is shown or filled in for anyone", async () => {
    const wrapper = await render([]);
    const card = wrapper.find('[data-test="AlertDestinations"]').hostNodes();

    expect(card.text()).not.toContain("dev@localhost");
    expect(card.find('[data-test="NoDestinations"]').text()).toBe(
      "Nobody is told when this alert changes state. Add a destination."
    );
    // No switch that would subscribe somebody to a subscription that sends nothing.
    expect(card.find('[data-test="UserEmailToggle"]')).toHaveLength(0);
  });

  test("offer Slack too where it is connected", async () => {
    clientConfig.slackConfigured = true;
    const wrapper = await render([]);

    expect(wrapper.find('[data-test="NoDestinations"]').text()).toBe(
      "Nobody is told when this alert changes state. Add a destination or pick a Slack channel."
    );
  });

  test("list what was added, and nothing else", async () => {
    const wrapper = await render([
      { id: 3, alert_id: 5, user: { id: 1, name: "Dev" }, destination: { id: 8, name: "Ops mail", type: "email" } },
    ]);

    expect(wrapper.find(".destination-wrapper")).toHaveLength(1);
    expect(wrapper.find(".destination-wrapper").text()).toContain("Ops mail");
    expect(wrapper.find('[data-test="NoDestinations"]')).toHaveLength(0);
  });

  test("name somebody else's old email subscription by their name when their address is not sent", async () => {
    const wrapper = await render([{ id: 3, alert_id: 5, user: { id: 2, name: "Ana", email: null } }]);

    expect(wrapper.find(".destination-wrapper").text()).toContain("Ana’s email");
  });
});
