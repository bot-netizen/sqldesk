import React from "react";
import renderer from "react-test-renderer";
import Group from "@/services/group";
import ReadOnlyUserProfile from "./ReadOnlyUserProfile";

// The access answer never arrives here, so the snapshot is the page as it
// first draws: no request leaves the test, and nothing in it depends on time.
jest.mock("@/services/axios", () => ({ axios: { get: () => new Promise(() => {}) } }));

beforeEach(() => {
  Group.query = jest.fn().mockResolvedValue([]);
});

test("renders correctly", () => {
  const user = {
    id: 2,
    name: "John Doe",
    email: "john@doe.com",
    groupIds: [],
    profileImageUrl: "http://www.images.com/llama.jpg",
  };

  const component = renderer.create(<ReadOnlyUserProfile user={user} />);
  const tree = component.toJSON();
  expect(tree).toMatchSnapshot();
});
