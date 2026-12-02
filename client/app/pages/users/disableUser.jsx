import React from "react";
import Modal from "antd/lib/modal";

import User from "@/services/user";

/*
  Disabling someone is the kill switch for an account, so it says what it
  does before it does it -- from the profile page and from the users list
  alike. Every line is what the server does, not a hope: sessions, the API
  key and single sign-on are refused at once, connected AI apps are
  revoked, and what they have running or waiting is stopped.
*/

export const DISABLE_EFFECTS = [
  "Signed out everywhere at once, and cannot sign in again, by password or single sign-on.",
  "Their API key stops working, and the AI apps they connected are disconnected.",
  "Queries and notebook cells they have running or waiting are stopped.",
  "Dashboard emails they set up stop being sent.",
];

export const DISABLE_KEEPS =
  "Their queries, dashboards and alerts stay for everyone else, and scheduled refreshes go on. " +
  "You can enable them again; they reconnect their AI apps themselves.";

/** Ask, then disable. Resolves with what the server answered, or null if the admin kept them. */
export function confirmDisable(user) {
  return new Promise((resolve) => {
    Modal.confirm({
      title: `Disable ${user.name}?`,
      content: (
        <div className="disable-user" data-test="DisableUserEffects">
          <ul>
            {DISABLE_EFFECTS.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="kit-hint">{DISABLE_KEEPS}</p>
        </div>
      ),
      okText: "Disable",
      okType: "danger",
      cancelText: "Keep them",
      width: 520,
      onOk: () => User.disableUser(user).then((data) => resolve(data || null)),
      onCancel: () => resolve(null),
    });
  });
}
