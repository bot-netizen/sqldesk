import { includes, some } from "lodash";
import React from "react";
import PropTypes from "prop-types";

import UserAvatar from "@/components/UserAvatar";
import TimeAgo from "@/components/TimeAgo";
import { Chip } from "@/components/kit";
import { UserProfile } from "@/components/proptypes";
import { formatDate } from "@/lib/utils";

/**
 * Whether this person is an administrator.
 *
 * The access answer says so outright and is the one to trust: somebody who
 * is not an admin sees only their own groups, so from where they stand an
 * admin's admin group is not there to read. The groups are the answer only
 * while that request is still out. `null` while neither has arrived.
 */
export function isAdministrator(access, groups, isLoadingGroups) {
  if (access) {
    return !!access.is_admin;
  }
  if (isLoadingGroups) {
    return null;
  }
  return some(groups, (group) => includes(group.permissions, "admin"));
}

/** The account's state: disabled, still invited, or active and when last seen. */
export function StatusChip({ user }) {
  if (user.isDisabled) {
    return <Chip tone="critical">Disabled</Chip>;
  }
  if (user.isInvitationPending) {
    return <Chip tone="warning">Invitation pending</Chip>;
  }
  // `active_at` is the one thing SQLDesk records about when somebody was
  // here: their latest request, copied from Redis to the database each minute.
  return (
    <Chip tone="good">
      {user.activeAt ? (
        <span>
          Active · seen <TimeAgo date={user.activeAt} />
        </span>
      ) : (
        "Active · not seen yet"
      )}
    </Chip>
  );
}

StatusChip.propTypes = { user: UserProfile.isRequired };

/*
  Who this is, before anything about them: picture, name, the two facts a
  person scanning a profile looks for first (are they an admin, are they
  still around), and the page's actions at the far end of the same line.
*/
export default function UserHeader({ user, isAdmin, actions }) {
  return (
    <header className="user-profile__head" data-test="UserHeader">
      {/*
        `UserAvatar`, not a bare <img>: almost nobody has a picture --
        gravatar was taken out, so `profile_image_url` is normally null --
        and an <img> with no src draws the browser's broken-image glyph
        and its alt text. Which is what this page showed everybody.
      */}
      <UserAvatar
        user={{ name: user.name, email: user.email, profile_image_url: user.profileImageUrl }}
        size={60}
        className="user-profile__avatar"
      />
      <div className="user-profile__who">
        <div className="user-profile__name-line">
          <h1 className="user-profile__name">{user.name}</h1>
          <span className="user-profile__chips" data-test="UserChips">
            {isAdmin !== null && <Chip tone={isAdmin ? "accent" : "neutral"}>{isAdmin ? "Admin" : "Member"}</Chip>}
            <StatusChip user={user} />
          </span>
        </div>
        <div className="user-profile__sub">
          {user.email}
          {user.createdAt && (
            <span>
              {user.email ? " · " : ""}joined {formatDate(user.createdAt)}
            </span>
          )}
        </div>
      </div>
      {actions && <div className="user-profile__actions">{actions}</div>}
    </header>
  );
}

UserHeader.propTypes = {
  user: UserProfile.isRequired,
  isAdmin: PropTypes.bool,
  actions: PropTypes.node,
};

UserHeader.defaultProps = { isAdmin: null, actions: null };
