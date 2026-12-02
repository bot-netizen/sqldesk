import React, { useState, useCallback } from "react";
import PropTypes from "prop-types";
import Button from "antd/lib/button";
import Tooltip from "antd/lib/tooltip";
import StopOutlinedIcon from "@ant-design/icons/StopOutlined";
import DynamicComponent from "@/components/DynamicComponent";
import { UserProfile } from "@/components/proptypes";
import { currentUser } from "@/services/auth";
import User from "@/services/user";
import useImmutableCallback from "@/lib/hooks/useImmutableCallback";

import toProfileUser from "../profileUser";
import { confirmDisable } from "../disableUser";

export default function ToggleUserForm(props) {
  const { user, onChange } = props;

  const [loading, setLoading] = useState(false);
  const handleChange = useImmutableCallback(onChange);

  const toggleUser = useCallback(() => {
    // Disabling asks first and says what it ends; enabling gives nothing away.
    const action = user.isDisabled ? User.enableUser(user) : confirmDisable(user);
    setLoading(true);
    action
      .then((data) => {
        if (data) {
          handleChange(toProfileUser(data));
        }
      })
      .finally(() => {
        setLoading(false);
      });
  }, [user, handleChange]);

  if (!currentUser.isAdmin) {
    return null;
  }

  // Shown on your own page too, so the switch is found where it is looked
  // for, but off: the server refuses it, and nobody should lock themselves out.
  if (user.id === currentUser.id) {
    return (
      <DynamicComponent name="UserProfile.ToggleUserForm">
        <Tooltip title="You cannot disable your own account. Another admin can.">
          <span data-test="ToggleUserSelf">
            <Button danger disabled icon={<StopOutlinedIcon />} data-test="ToggleUser">
              Disable user
            </Button>
          </span>
        </Tooltip>
      </DynamicComponent>
    );
  }

  return (
    <DynamicComponent name="UserProfile.ToggleUserForm">
      <Button
        type={user.isDisabled ? "primary" : "default"}
        danger={!user.isDisabled}
        icon={user.isDisabled ? null : <StopOutlinedIcon />}
        onClick={toggleUser}
        loading={loading}
        data-test="ToggleUser"
      >
        {user.isDisabled ? "Enable user" : "Disable user"}
      </Button>
    </DynamicComponent>
  );
}

ToggleUserForm.propTypes = {
  user: UserProfile.isRequired,
  onChange: PropTypes.func,
};

ToggleUserForm.defaultProps = {
  onChange: () => {},
};
