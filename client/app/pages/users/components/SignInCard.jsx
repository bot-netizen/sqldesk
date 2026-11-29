import React from "react";

import { Card, KeyValues } from "@/components/kit";
import { UserProfile } from "@/components/proptypes";
import { formatDateTime } from "@/lib/utils";

import PasswordForm from "./PasswordForm";

/**
 * How this person gets in, as far as SQLDesk knows. It records only whether
 * the account has a password (`auth_type`); one without signs in through
 * whichever single sign-on the install uses, and the account does not say
 * which. Somebody still invited has neither until they accept.
 */
export function signsInWith(user) {
  if (user.isInvitationPending) {
    return "Not yet: the invitation is pending";
  }
  if (user.authType === "password") {
    return "Password";
  }
  if (user.authType === "external") {
    return "Single sign-on, no password";
  }
  return null;
}

/*
  Sign-in: how they get in, when they were last here, and the password
  actions -- change your own, or reset or re-invite someone else's.
*/
export default function SignInCard({ user }) {
  const how = signsInWith(user);
  const items = [];
  if (how) {
    items.push({ k: "Signs in with", v: how });
  }
  items.push({ k: "Last seen", v: user.activeAt ? formatDateTime(user.activeAt) : "Not yet" });

  return (
    <Card title="Sign-in" data-test="UserSignIn">
      <KeyValues items={items} />
      {!user.isDisabled && <PasswordForm user={user} />}
    </Card>
  );
}

SignInCard.propTypes = { user: UserProfile.isRequired };
