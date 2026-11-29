import React from "react";
import PropTypes from "prop-types";

import { Card, Chip } from "@/components/kit";
import { currentUser } from "@/services/auth";

/*
  What this person may do, and where it comes from.

  Read-only on purpose. Access is a property of the groups somebody is in, so
  a control here would be a second place to change it and a second place to
  disagree with the Groups page. What this does instead is name the group
  that grants each thing, so whoever is looking knows where to go.

  The answer is fetched once by the page (useUserAccess) and handed in, since
  the header reads it too.
*/

function Allowed({ granted }) {
  return granted ? (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" role="img" aria-label="Allowed">
      <circle cx="8" cy="8" r="7" fill="var(--color-good-wash)" />
      <path
        d="M5 8.2l2 2 4-4.4"
        stroke="var(--color-good)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" role="img" aria-label="Not allowed">
      <circle cx="8" cy="8" r="7" fill="var(--color-surface-sunken)" />
      <path d="M5.5 8h5" stroke="var(--color-text-muted)" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

Allowed.propTypes = { granted: PropTypes.bool.isRequired };

export default function UserAccess({ user, access }) {
  if (!access) {
    return null;
  }

  const self = currentUser.id === user.id;

  return (
    <Card
      title={`What ${self ? "you" : user.name} can do`}
      aside={self ? "From your groups" : "From their groups"}
      data-test="UserAccess"
    >
      <span className="kit-hint">
        {access.is_admin
          ? "Administrators can do everything this install offers."
          : "Set by the groups this person is in. To change it, change their groups."}
      </span>

      <ul className="user-profile__features">
        {access.features.map((feature) => (
          <li key={feature.name} className="user-profile__feature">
            <Allowed granted={!!feature.granted} />
            <span className="user-profile__feature-name">{feature.label}</span>
            {feature.granted && <span className="kit-hint">{feature.granted_by.join(", ")}</span>}
          </li>
        ))}
      </ul>

      <h3 className="user-profile__subhead">Data sources</h3>
      {access.data_sources.length === 0 ? (
        <span className="kit-hint">
          None. Without a data source this person can open dashboards but cannot run anything.
        </span>
      ) : (
        <ul className="user-profile__rows">
          {access.data_sources.map((source) => (
            <li className="user-profile__row" key={source.name}>
              <span className="user-profile__row-main">{source.name}</span>
              <Chip tone={source.access === "view only" ? "neutral" : "good"}>
                {source.access === "view only" ? "View only" : "Full access"}
              </Chip>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

UserAccess.propTypes = {
  user: PropTypes.shape({ id: PropTypes.number, name: PropTypes.string }).isRequired,
  access: PropTypes.shape({
    is_admin: PropTypes.bool,
    features: PropTypes.arrayOf(PropTypes.object),
    data_sources: PropTypes.arrayOf(PropTypes.object),
  }),
};

UserAccess.defaultProps = { access: null };
