import React, { useState, useEffect } from "react";
import PropTypes from "prop-types";

import EmailSettingsWarning from "@/components/EmailSettingsWarning";
import DynamicComponent from "@/components/DynamicComponent";
import LoadingState from "@/components/items-list/components/LoadingState";
import wrapSettingsTab from "@/components/SettingsWrapper";

import User from "@/services/user";
import { currentUser } from "@/services/auth";
import useImmutableCallback from "@/lib/hooks/useImmutableCallback";

import EditableUserProfile from "./components/EditableUserProfile";
import ReadOnlyUserProfile from "./components/ReadOnlyUserProfile";
import toProfileUser from "./profileUser";

import "./settings.less";

function UserProfile({ userId, onError }) {
  const [user, setUser] = useState(null);

  const handleError = useImmutableCallback(onError);

  useEffect(() => {
    let isCancelled = false;
    User.get({ id: userId || currentUser.id })
      .then((user) => {
        if (!isCancelled) {
          setUser(toProfileUser(user));
        }
      })
      .catch((error) => {
        if (!isCancelled) {
          handleError(error);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [userId, handleError]);

  const canEdit = user && (currentUser.isAdmin || currentUser.id === user.id);
  return (
    <React.Fragment>
      <EmailSettingsWarning featureName="invite emails" className="m-b-20" adminOnly />
      {!user && <LoadingState />}
      {user && (
        <DynamicComponent name="UserProfile" user={user}>
          {!canEdit && <ReadOnlyUserProfile user={user} />}
          {canEdit && <EditableUserProfile user={user} />}
        </DynamicComponent>
      )}
    </React.Fragment>
  );
}

UserProfile.propTypes = {
  userId: PropTypes.string,
  onError: PropTypes.func,
};

UserProfile.defaultProps = {
  userId: null, // defaults to `currentUser.id`
  onError: () => {},
};

// Cards on the page ground below the tab strip, as the data source page has them.
const UserProfilePage = wrapSettingsTab(UserProfile, { cards: true });

export default UserProfilePage;
