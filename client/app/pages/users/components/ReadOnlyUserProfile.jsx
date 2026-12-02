import React from "react";
import { Card, KeyValues } from "@/components/kit";
import { UserProfile } from "@/components/proptypes";

import UserHeader, { isAdministrator } from "./UserHeader";
import UserGroupsCard from "./UserGroupsCard";
import UserAccess from "./UserAccess";
import useUserGroups from "../hooks/useUserGroups";
import useUserAccess from "../hooks/useUserAccess";

/*
  Somebody else's profile, for a person who is not an administrator: who
  they are, their groups, and what those let them do. Nothing to change and
  nothing about how they sign in.
*/
export default function ReadOnlyUserProfile({ user }) {
  const { groups, isLoading: isLoadingGroups } = useUserGroups(user);
  const { access } = useUserAccess(user);

  return (
    <div className="user-profile" data-test="UserProfile">
      <UserHeader user={user} isAdmin={isAdministrator(access, groups, isLoadingGroups)} />

      <div className="user-profile__grid">
        <div className="user-profile__column">
          <Card title="Profile">
            <KeyValues
              // The email only when the server sent it: to an admin, or to the person themselves.
              items={[{ k: "Name", v: user.name }].concat(user.email ? [{ k: "Email", v: user.email }] : [])}
            />
          </Card>
          <UserGroupsCard user={user} groups={groups} isLoading={isLoadingGroups} />
        </div>

        {/* A column only once there is something in it: none while loading, none if it failed. */}
        {access && (
          <div className="user-profile__column">
            <UserAccess user={user} access={access} />
          </div>
        )}
      </div>
    </div>
  );
}

ReadOnlyUserProfile.propTypes = {
  user: UserProfile.isRequired,
};
