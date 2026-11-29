import React, { useState } from "react";
import Button from "antd/lib/button";
import Checkbox from "antd/lib/checkbox";
import Form from "antd/lib/form";
import InputNumber from "antd/lib/input-number";
import Modal from "antd/lib/modal";
import Row from "antd/lib/row";
import Skeleton from "antd/lib/skeleton";
import DynamicComponent from "@/components/DynamicComponent";
import { Info } from "@/components/kit";
import { axios } from "@/services/axios";
import notification from "@/services/notification";
import { SettingsEditorPropTypes, SettingsEditorDefaultProps } from "../prop-types";

/*
  Query pools for the install: whether a new data source starts with its pool
  switched on, and the one default size -- what every pool that is on with no
  size of its own uses, so changing it here changes all of them. Each source
  keeps its own switch (its page, "Query pool"), plus a one-off to switch
  every source on at once.
*/
export default function QueryPoolSettings(props) {
  const { values, onChange, loading } = props;
  const [turning, setTurning] = useState(false);
  const slots = values.query_pool_default_slots || 8;

  const turnOnForAll = () =>
    Modal.confirm({
      title: "Turn query pools on for every data source?",
      content: `Every data source without a pool gets one. Those with no size of their own use the default, ${slots} slots. Sources that already have a pool keep it.`,
      okText: "Turn them on",
      cancelText: "Cancel",
      onOk: () => {
        setTurning(true);
        return axios
          .post("api/admin/query_pools/turn_on")
          .then((answer) => {
            const count = (answer.turned_on || []).length;
            notification.success(
              count
                ? `Turned on for ${count} data source${count === 1 ? "" : "s"}.`
                : "Every data source already has a pool."
            );
          })
          .catch(() => notification.error("Could not turn the pools on."))
          .finally(() => setTurning(false));
      },
    });

  return (
    <DynamicComponent name="OrganizationSettings.QueryPoolSettings" {...props}>
      <Form.Item label="Query pools">
        {loading ? (
          <Skeleton title={false} paragraph={{ width: [300, 200], rows: 2 }} active />
        ) : (
          <>
            <Row>
              <Checkbox
                name="query_pools_for_new_sources"
                checked={!!values.query_pools_for_new_sources}
                onChange={(e) => onChange({ query_pools_for_new_sources: e.target.checked })}
              >
                Turn the query pool on for new data sources
              </Checkbox>
            </Row>
            <Row className="m-t-10" style={{ alignItems: "center", gap: 10 }}>
              <label htmlFor="query_pool_default_slots" className="m-b-0">
                Default pool size
              </label>
              <Info title="Default pool size">
                <p>
                  The size of every pool that is on and has no size of its own. Change it, and they all change, without
                  a redeploy.
                </p>
                <p>A data source with its own slots, or in a shared pool, keeps its own size.</p>
              </Info>
              <InputNumber
                id="query_pool_default_slots"
                min={1}
                max={1000}
                value={slots}
                onChange={(value) => onChange({ query_pool_default_slots: value })}
              />
              <span className="text-muted">slots</span>
            </Row>
            <Row className="m-t-10">
              <Button onClick={turnOnForAll} loading={turning} data-test="TurnOnAllPools">
                Turn on for all data sources…
              </Button>
            </Row>
          </>
        )}
      </Form.Item>
    </DynamicComponent>
  );
}

QueryPoolSettings.propTypes = SettingsEditorPropTypes;
QueryPoolSettings.defaultProps = SettingsEditorDefaultProps;
