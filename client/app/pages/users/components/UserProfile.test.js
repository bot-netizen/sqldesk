import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import Group from "@/services/group";
import User from "@/services/user";
import { currentUser } from "@/services/auth";

/*
  The profile page's own decisions: the two chips in its header, how it
  says somebody signs in, and that the actions which used to be a scroll
  away -- the API key, the password, disabling, the groups -- are all still
  there and still wired to what they did before.
*/
jest.mock("@/services/recordEvent", () => jest.fn());
jest.mock("@/services/notification", () => ({ success: jest.fn(), error: jest.fn(), warning: jest.fn() }));

const mockGet = jest.fn();
jest.mock("@/services/axios", () => ({ axios: { get: (...args) => mockGet(...args) } }));

/* eslint-disable import/first */
import UserHeader, { isAdministrator } from "./UserHeader";
import EditableUserProfile from "./EditableUserProfile";
import { signsInWith } from "./SignInCard";
/* eslint-enable import/first */

const GROUPS = [
  { id: 1, name: "admin", permissions: ["admin", "super_admin"] },
  { id: 2, name: "default", permissions: ["view_query", "execute_query"] },
  { id: 3, name: "analysts", permissions: ["view_query", "use_notebooks"] },
];

const ACCESS = {
  is_admin: false,
  features: [
    { name: "use_notebooks", label: "Use notebooks", granted: true, granted_by: ["analysts"] },
    { name: "use_mcp", label: "Connect AI clients over MCP", granted: false, granted_by: [] },
  ],
  data_sources: [{ name: "Trino", access: "view only" }],
};

// The tests run on a fixed clock (__tests__/mocks.js); this is five minutes before it.
const FIVE_MINUTES_AGO = new Date(Date.now() - 5 * 60 * 1000).toISOString();

function aUser(overrides = {}) {
  return {
    id: 7,
    name: "Dev",
    email: "dev@localhost",
    profileImageUrl: null,
    apiKey: "the-key",
    groupIds: [2, 3],
    isDisabled: false,
    isInvitationPending: false,
    activeAt: null,
    createdAt: null,
    authType: "password",
    ...overrides,
  };
}

function chips(wrapper) {
  return wrapper
    .find('[data-test="UserChips"]')
    .hostNodes()
    .find(".kit-chip")
    .map((chip) => chip.text());
}

describe("who is an administrator", () => {
  it("is what the access answer says, when it has arrived", () => {
    expect(isAdministrator({ is_admin: true }, [], false)).toBe(true);
    // Even when the groups say otherwise: a non-admin cannot see an admin's admin group.
    expect(isAdministrator({ is_admin: false }, [GROUPS[0]], false)).toBe(false);
  });

  it("is read from the groups until then, and unknown while they load", () => {
    expect(isAdministrator(null, [GROUPS[0]], false)).toBe(true);
    expect(isAdministrator(null, [GROUPS[1]], false)).toBe(false);
    expect(isAdministrator(null, [], true)).toBe(null);
  });
});

describe("the header's chips", () => {
  it("names an admin and when they were last seen", () => {
    const header = mount(<UserHeader user={aUser({ activeAt: FIVE_MINUTES_AGO })} isAdmin />);

    expect(chips(header)).toEqual(["Admin", "Active · seen 5 minutes ago"]);
    expect(header.find(".kit-chip--accent").text()).toBe("Admin");
    expect(header.find(".kit-chip--good").exists()).toBe(true);
  });

  it("says a member has not been seen, rather than inventing a time", () => {
    const header = mount(<UserHeader user={aUser()} isAdmin={false} />);

    expect(chips(header)).toEqual(["Member", "Active · not seen yet"]);
  });

  it("says disabled, or still invited, before anything about activity", () => {
    expect(chips(mount(<UserHeader user={aUser({ isDisabled: true, activeAt: FIVE_MINUTES_AGO })} />))).toEqual([
      "Disabled",
    ]);
    expect(chips(mount(<UserHeader user={aUser({ isInvitationPending: true })} isAdmin={false} />))).toEqual([
      "Member",
      "Invitation pending",
    ]);
  });

  it("shows no role chip while it is not yet known", () => {
    const header = mount(<UserHeader user={aUser()} isAdmin={null} />);

    expect(chips(header)).toEqual(["Active · not seen yet"]);
  });
});

describe("how somebody signs in", () => {
  it("is what auth_type records, and nothing it does not", () => {
    expect(signsInWith(aUser({ authType: "password" }))).toBe("Password");
    expect(signsInWith(aUser({ authType: "external" }))).toBe("Single sign-on, no password");
    expect(signsInWith(aUser({ authType: "external", isInvitationPending: true }))).toBe(
      "Not yet: the invitation is pending"
    );
    expect(signsInWith(aUser({ authType: null }))).toBe(null);
  });
});

describe("the editable profile", () => {
  let saved;
  const was = { id: currentUser.id, admin: currentUser._isAdmin };

  beforeEach(() => {
    jest.clearAllMocks();
    Group.query = jest.fn().mockResolvedValue(GROUPS);
    // The access answer, and no connected apps.
    mockGet.mockImplementation((url) => Promise.resolve(url.endsWith("/access") ? ACCESS : { tokens: [] }));
    saved = jest.spyOn(User, "save").mockImplementation((data) =>
      Promise.resolve({
        id: data.id,
        name: "Dev",
        email: "dev@localhost",
        groups: data.group_ids,
        api_key: "the-key",
        is_disabled: false,
        auth_type: "password",
        active_at: FIVE_MINUTES_AGO,
      })
    );
  });

  afterEach(() => {
    saved.mockRestore();
    currentUser.id = was.id;
    currentUser.isAdmin = was.admin;
  });

  async function render(user, { viewerId, admin }) {
    currentUser.id = viewerId;
    currentUser.isAdmin = admin;
    let page;
    await act(async () => {
      page = mount(<EditableUserProfile user={user} />);
    });
    page.update();
    return page;
  }

  it("keeps the API key, its copy box and the regenerate button", async () => {
    const page = await render(aUser(), { viewerId: 7, admin: false });

    expect(page.find('input[data-test="ApiKey"]').prop("value")).toBe("the-key");
    expect(page.find('button[data-test="RegenerateApiKey"]').exists()).toBe(true);
    expect(page.find('button[data-test="ChangePassword"]').exists()).toBe(true);
  });

  it("saves name and email from the header, through the form's own id", async () => {
    const page = await render(aUser(), { viewerId: 7, admin: false });
    const save = page.find('button[data-test="SaveUser"]');
    const form = page.find("form.dynamic-form");

    expect(save.prop("type")).toBe("submit");
    expect(save.prop("form")).toBe(form.prop("id"));
    expect(page.find('input[data-test="Name"]').exists()).toBe(true);
    expect(page.find('input[data-test="Email"]').exists()).toBe(true);
  });

  it("shows your own groups without a way to leave them", async () => {
    const page = await render(aUser(), { viewerId: 7, admin: true });

    expect(page.find('[data-test="Groups"]').hostNodes().text()).toContain("analysts");
    expect(page.find('button[data-test="RemoveFromGroup"]').exists()).toBe(false);
  });

  it("shows an admin the switch on their own page too, but off: nobody locks themselves out", async () => {
    const page = await render(aUser(), { viewerId: 7, admin: true });
    const button = page.find('button[data-test="ToggleUser"]');

    expect(button.text()).toBe("Disable user");
    expect(button.prop("disabled")).toBe(true);
  });

  it("shows no switch to somebody who is not an admin", async () => {
    const page = await render(aUser(), { viewerId: 7, admin: false });

    expect(page.find('button[data-test="ToggleUser"]').exists()).toBe(false);
  });

  it("lets an admin disable someone else and change their groups, a group at a time", async () => {
    const page = await render(aUser(), { viewerId: 1, admin: true });

    expect(page.find('button[data-test="ToggleUser"]').text()).toBe("Disable user");
    expect(chips(page)).toEqual(["Member", "Active · not seen yet"]);

    const remove = page.find('button[data-test="RemoveFromGroup"]');
    expect(remove).toHaveLength(2);
    await act(async () => {
      remove.at(1).simulate("click");
    });
    page.update();

    expect(saved).toHaveBeenCalledWith({ id: 7, group_ids: [2] });
    // What came back replaces the user, "seen" chip and all.
    expect(chips(page)).toEqual(["Member", "Active · seen 5 minutes ago"]);
    // One group left, and nobody can be in none.
    expect(page.find('button[data-test="RemoveFromGroup"]').prop("disabled")).toBe(true);
  });

  it("says what their groups let them do, and which group", async () => {
    const page = await render(aUser(), { viewerId: 1, admin: true });
    const access = page.find('[data-test="UserAccess"]').hostNodes();

    expect(access.find(".kit-card__title").text()).toBe("What Dev can do");
    expect(access.text()).toContain("Use notebooks");
    expect(access.text()).toContain("analysts");
    expect(access.find('[aria-label="Not allowed"]').hostNodes()).toHaveLength(1);
    expect(access.text()).toContain("View only");
    // The access answer is asked for once, for the header and the card together.
    expect(mockGet.mock.calls.filter(([url]) => url.endsWith("/access"))).toHaveLength(1);
  });

  it("hides the key and the password for a disabled account, and offers to enable it", async () => {
    const page = await render(aUser({ isDisabled: true }), { viewerId: 1, admin: true });

    expect(page.find('[data-test="ApiKey"]').exists()).toBe(false);
    expect(page.find('button[data-test="SaveUser"]').exists()).toBe(false);
    expect(page.find('button[data-test="ToggleUser"]').text()).toBe("Enable user");
    expect(chips(page)).toEqual(["Member", "Disabled"]);
  });
});
