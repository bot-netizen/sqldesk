import React, { useState, useEffect } from "react";
import Button from "antd/lib/button";
import { Card } from "@/components/kit";
import { UserProfile } from "@/components/proptypes";
import { currentUser } from "@/services/auth";
import { useUniqueId } from "@/lib/hooks/useUniqueId";

import UserHeader, { isAdministrator } from "./UserHeader";
import UserInfoForm from "./UserInfoForm";
import UserGroupsCard from "./UserGroupsCard";
import ApiKeyForm from "./ApiKeyForm";
import SignInCard from "./SignInCard";
import ToggleUserForm from "./ToggleUserForm";
import UserAccess from "./UserAccess";
import ConnectedApps from "./ConnectedApps";
import useUserGroups from "../hooks/useUserGroups";
import useUserAccess from "../hooks/useUserAccess";

/*
  Your own profile, or anybody's for an administrator.

  The whole page at once, in three columns that stack on a narrow screen:
  who they are and their groups; how they get in (the API key, sign-in, and
  the apps they have connected); and what their groups let them do. It used
  to be one 440px column, with the API key and the password a scroll below
  the name.

  The groups and the access are each fetched once here and handed down: the
  header reads both for its role chip.
*/
export default function EditableUserProfile(props) {
  const [user, setUser] = useState(props.user);
  const formId = useUniqueId("userProfileForm");

  useEffect(() => {
    setUser(props.user);
  }, [props.user]);

  const { groups, allGroups, isLoading: isLoadingGroups } = useUserGroups(user);
  const { access } = useUserAccess(user);

  // An admin cannot change their own groups here, so they cannot take
  // themselves out of the admin group by accident.
  const canEditGroups = currentUser.isAdmin && currentUser.id !== user.id && !user.isDisabled;

  return (
    <div className="user-profile" data-test="UserProfile">
      <UserHeader
        user={user}
        isAdmin={isAdministrator(access, groups, isLoadingGroups)}
        actions={
          <React.Fragment>
            <ToggleUserForm user={user} onChange={setUser} />
            {!user.isDisabled && (
              <Button type="primary" htmlType="submit" form={formId} data-test="SaveUser">
                Save changes
              </Button>
            )}
          </React.Fragment>
        }
      />

      <div className="user-profile__grid">
        <div className="user-profile__column">
          <Card title="Profile">
            <UserInfoForm user={user} formId={formId} onChange={setUser} />
          </Card>
          <UserGroupsCard
            user={user}
            groups={groups}
            allGroups={allGroups}
            isLoading={isLoadingGroups}
            editable={canEditGroups}
            onChange={setUser}
          />
        </div>

        <div className="user-profile__column">
          {!user.isDisabled && <ApiKeyForm user={user} onChange={setUser} />}
          <SignInCard user={user} />
          {!user.isDisabled && <ConnectedApps user={user} />}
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

EditableUserProfile.propTypes = {
  user: UserProfile.isRequired,
};
