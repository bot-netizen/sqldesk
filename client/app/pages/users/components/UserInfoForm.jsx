import { get, map } from "lodash";
import React, { useMemo, useCallback } from "react";
import PropTypes from "prop-types";
import { UserProfile } from "@/components/proptypes";
import DynamicComponent from "@/components/DynamicComponent";
import DynamicForm from "@/components/dynamic-form/DynamicForm";

import User from "@/services/user";
import useImmutableCallback from "@/lib/hooks/useImmutableCallback";

import toProfileUser from "../profileUser";

/*
  Name and email. The form has no button of its own: the page's "Save
  changes" in the header submits it by `formId`, and Enter in a field still
  does, because a submit button tied to a form by its `form` attribute is that
  form's default button wherever it sits.

  Groups used to be a field here too. They have a card of their own now,
  which saves as it changes, so this form only ever sends the two fields it
  shows -- and the server leaves the groups alone when none are sent.
*/
export default function UserInfoForm(props) {
  const { user, formId, onChange } = props;

  const handleChange = useImmutableCallback(onChange);

  const saveUser = useCallback(
    (values, successCallback, errorCallback) => {
      const data = {
        ...values,
        id: user.id,
      };

      User.save(data)
        .then((user) => {
          successCallback("Saved.");
          handleChange(toProfileUser(user));
        })
        .catch((error) => {
          errorCallback(get(error, "response.data.message", "Failed saving."));
        });
    },
    [user, handleChange]
  );

  const formFields = useMemo(
    () =>
      map(
        [
          {
            name: "name",
            title: "Name",
            type: "text",
            initialValue: user.name,
          },
          {
            name: "email",
            title: "Email",
            type: "email",
            initialValue: user.email,
          },
        ],
        (field) => ({ readOnly: user.isDisabled, required: true, ...field })
      ),
    [user]
  );

  return (
    <DynamicComponent name="UserProfile.UserInfoForm" {...props}>
      <DynamicForm id={formId} fields={formFields} onSubmit={saveUser} hideSubmitButton />
    </DynamicComponent>
  );
}

UserInfoForm.propTypes = {
  user: UserProfile.isRequired,
  formId: PropTypes.string.isRequired,
  onChange: PropTypes.func,
};

UserInfoForm.defaultProps = {
  onChange: () => {},
};
