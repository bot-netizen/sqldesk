import { filter, get, includes, map, without } from "lodash";
import React, { useCallback, useState } from "react";
import PropTypes from "prop-types";
import Button from "antd/lib/button";
import Select from "antd/lib/select";

import Link from "@/components/Link";
import { Card } from "@/components/kit";
import { UserProfile } from "@/components/proptypes";
import { clientConfig } from "@/services/auth";
import notification from "@/services/notification";
import User from "@/services/user";
import { useUniqueId } from "@/lib/hooks/useUniqueId";

import toProfileUser from "../profileUser";

/**
 * What a group gives the people in it, beyond the everyday permissions
 * every group has: everything, for an admin group, or the features an
 * administrator has granted it. Empty when it is only the everyday ones.
 */
export function groupGrants(group, features = clientConfig.grantableFeatures || []) {
  if (includes(group.permissions, "admin")) {
    return "Everything, including settings and other users";
  }
  return map(
    filter(features, (feature) => includes(group.permissions, feature.name)),
    "label"
  ).join(", ");
}

/*
  The groups somebody is in, and -- for an administrator looking at someone
  else -- the way to change them.

  Each change saves at once, through the same request the profile form used
  to send its group list in, so there is no second Save to forget. Nobody can
  be left in no group: the form refused that before, and the server ignores
  an empty list, so the last group cannot be removed here either.
*/
export default function UserGroupsCard({ user, groups, allGroups, isLoading, editable, onChange }) {
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(undefined);
  const addId = useUniqueId("addGroup");

  const save = useCallback(
    (groupIds, done) => {
      setSaving(true);
      User.save({ id: user.id, group_ids: groupIds })
        .then((data) => {
          notification.success(done);
          setAdding(undefined);
          onChange(toProfileUser(data));
        })
        .catch((error) => notification.error(get(error, "response.data.message", "Failed saving.")))
        .finally(() => setSaving(false));
    },
    [user.id, onChange]
  );

  const others = filter(allGroups, (group) => !includes(user.groupIds, group.id));
  const lastOne = (user.groupIds || []).length < 2;

  return (
    <Card title="Groups" data-test="UserGroups">
      {isLoading && <span className="kit-hint">Loading…</span>}
      {!isLoading && groups.length === 0 && <span className="kit-hint">Not in any group you can see.</span>}
      {!isLoading && groups.length > 0 && (
        <ul className="user-profile__rows" data-test="Groups">
          {map(groups, (group) => {
            const grants = groupGrants(group);
            return (
              <li className="user-profile__row" key={group.id}>
                <span className="user-profile__row-main">
                  <Link href={`groups/${group.id}`}>{group.name}</Link>
                  {grants && <span className="kit-hint">{grants}</span>}
                </span>
                {editable && (
                  <Button
                    size="small"
                    onClick={() => save(without(user.groupIds, group.id), `Removed from ${group.name}.`)}
                    disabled={saving || lastOne}
                    title={lastOne ? "Everyone is in at least one group." : null}
                    aria-label={`Remove from ${group.name}`}
                    data-test="RemoveFromGroup"
                  >
                    Remove
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {editable && !isLoading && others.length > 0 && (
        <div className="user-profile__add">
          <label htmlFor={addId} className="sr-only">
            Group to add {user.name} to
          </label>
          <Select
            id={addId}
            value={adding}
            onChange={setAdding}
            placeholder="Add to a group"
            disabled={saving}
            className="user-profile__add-select"
            data-test="AddToGroupSelect"
          >
            {map(others, (group) => (
              <Select.Option key={group.id} value={group.id}>
                {group.name}
              </Select.Option>
            ))}
          </Select>
          <Button
            onClick={() => {
              const group = others.find((one) => one.id === adding);
              save([...user.groupIds, adding], `Added to ${group ? group.name : "the group"}.`);
            }}
            disabled={adding === undefined || saving}
            loading={saving}
            data-test="AddToGroup"
          >
            Add
          </Button>
        </div>
      )}
    </Card>
  );
}

UserGroupsCard.propTypes = {
  user: UserProfile.isRequired,
  groups: PropTypes.arrayOf(PropTypes.object).isRequired,
  allGroups: PropTypes.arrayOf(PropTypes.object),
  isLoading: PropTypes.bool,
  editable: PropTypes.bool,
  onChange: PropTypes.func,
};

UserGroupsCard.defaultProps = { allGroups: [], isLoading: false, editable: false, onChange: () => {} };
