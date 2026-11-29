import React from "react";
import DynamicComponent from "@/components/DynamicComponent";

import FormatSettings from "./FormatSettings";
import FeatureFlagsSettings from "./FeatureFlagsSettings";
import BeaconConsentSettings from "./BeaconConsentSettings";
import QueryPoolSettings from "./QueryPoolSettings";

export default function GeneralSettings(props) {
  return (
    <DynamicComponent name="OrganizationSettings.GeneralSettings" {...props}>
      <h3 className="m-t-0">General</h3>
      <hr />
      <FormatSettings {...props} />
      <FeatureFlagsSettings {...props} />
      <QueryPoolSettings {...props} />
      <BeaconConsentSettings {...props} />
    </DynamicComponent>
  );
}
