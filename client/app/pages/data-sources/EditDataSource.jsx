import { get, find, fromPairs, toUpper } from "lodash";
import React, { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";

import Button from "antd/lib/button";
import Modal from "antd/lib/modal";
import Input from "antd/lib/input";
import navigateTo from "@/components/ApplicationArea/navigateTo";
import LoadingState from "@/components/items-list/components/LoadingState";
import DynamicForm from "@/components/dynamic-form/DynamicForm";
import helper from "@/components/dynamic-form/dynamicFormHelper";
import HelpTrigger, { TYPES as HELP_TRIGGER_TYPES } from "@/components/HelpTrigger";
import wrapSettingsTab from "@/components/SettingsWrapper";
import { Card, Chip } from "@/components/kit";
import { usePoolOverview } from "@/components/data-sources/PoolUsage";

import DataSource, { IMG_ROOT } from "@/services/data-source";
import { axios } from "@/services/axios";
import Group from "@/services/group";
import TypeLogo from "@/components/TypeLogo";
import notification from "@/services/notification";
import UploadedFilesPanel from "./UploadedFilesPanel";
import { CostCard, GroupsCard, PoolCard, QueuesCard, costSupport, poolIsOn } from "./DataSourceCards";
import { AtAGlance, RightNow } from "./DataSourceRail";
import {
  SPARK_SECTIONS,
  SPARK_TYPE,
  SparkConnectionCard,
  SparkFilesCard,
  SparkGroupsCard,
  SparkTestCard,
  sparkSummary,
} from "./SparkSource";

import "./edit-data-source.less";

/*
  A data source's page: the connection on the left, SQLDesk's own settings
  about the source in cards below it, and on the right what its pool holds
  now. One Save, in the header, saves all of it.

  It used to be one long form in a narrow centred column, with the pool and
  cost settings folded under "Additional Settings" -- somebody had to know
  they were there, and scroll past the connection to reach them.
*/

const FORM_ID = "data-source-form";

const DESCRIPTION_FIELD = (dataSource) => ({
  name: "description",
  title: "Description",
  type: "textarea",
  required: false,
  initialValue: dataSource.description,
  placeholder: "What this source is for: which tables to prefer, what is untrusted, what a row means.",
  props: { rows: 3 },
});

/*
  The pool and cost settings, set apart from the connection's own (`limits`
  on the API): saving the connection form replaces those wholesale, which is
  how a pool's budget set any other way used to vanish on the next save.
  Every figure is kept as entered -- slots, prices and the AI line in money.
*/
const LIMIT_FIELD_NAMES = [
  "pool_enabled",
  "query_slots",
  "query_pool",
  "estimate_cost",
  "show_usage",
  "ask_ai_above",
  "price_per_cpu_hour",
  "price_per_tb_read",
  "price_currency",
];
const NUMBERS = ["query_slots", "price_per_cpu_hour", "price_per_tb_read", "ask_ai_above"];

/**
 * The form's values, parted into the connection's own settings and the
 * pool and cost ones -- which go to the API as `limits`, in stored units.
 */
export function splitLimits(values) {
  const limits = {};
  const connection = { ...values };
  LIMIT_FIELD_NAMES.forEach((name) => {
    if (!(name in connection)) {
      return;
    }
    const value = connection[name];
    delete connection[name];
    if (name === "pool_enabled") {
      // Never switched stays unset: such a source keeps the cap it had
      // before the switch existed.
      limits[name] = typeof value === "boolean" ? value : null;
    } else if (name === "query_pool") {
      limits[name] = (value || "").trim() || null;
    } else if (name === "estimate_cost" || name === "show_usage") {
      limits[name] = !!value;
    } else if (name === "price_currency") {
      limits[name] = (value || "").trim() || null;
    } else if (NUMBERS.includes(name)) {
      limits[name] = value === null || value === undefined || value === "" ? null : Number(value);
    }
  });
  return { connection, limits };
}

/** The cards' values as the page starts with them, in the units they are shown in. */
export function initialSettings(dataSource) {
  const limits = dataSource.limits || {};
  const shown = (value) => (value === null || value === undefined ? undefined : value);
  return {
    queue_name: dataSource.queue_name || "",
    scheduled_queue_name: dataSource.scheduled_queue_name || "",
    pool_enabled: typeof limits.pool_enabled === "boolean" ? limits.pool_enabled : undefined,
    query_slots: shown(limits.query_slots),
    query_pool: limits.query_pool || "",
    estimate_cost: !!limits.estimate_cost,
    ask_ai_above: shown(limits.ask_ai_above),
    show_usage: limits.show_usage !== false,
    price_per_cpu_hour: shown(limits.price_per_cpu_hour),
    price_per_tb_read: shown(limits.price_per_tb_read),
    price_currency: limits.price_currency || "",
  };
}

/** The cards' values to save: only those the page shows for this source, and the switch only once it is set. */
export function settingsToSave(dataSource, settings) {
  const can = costSupport(dataSource);
  const names = ["queue_name", "scheduled_queue_name", "query_slots", "query_pool"];
  if (typeof settings.pool_enabled === "boolean") {
    names.push("pool_enabled");
  }
  // Prices on any source; what this one cannot use is shown switched off
  // and left as it is.
  names.push("price_per_cpu_hour", "price_per_tb_read", "price_currency");
  [
    ["show_usage", can.usage],
    ["estimate_cost", can.estimate],
    ["ask_ai_above", can.askAi],
  ].forEach(([name, unsupported]) => {
    if (!unsupported) {
      names.push(name);
    }
  });
  return fromPairs(names.map((name) => [name, settings[name]]));
}

function useActiveSection(ids) {
  const [active, setActive] = useState(ids[0]);
  const key = ids.join(",");
  useEffect(() => {
    // Checked for here: without it the section list still works, it just
    // stays on the section last clicked.
    if (typeof window.IntersectionObserver !== "function") {
      return undefined;
    }
    // eslint-disable-next-line compat/compat
    const observer = new window.IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting);
        if (visible.length) {
          setActive(visible[0].target.id);
        }
      },
      { rootMargin: "-20% 0px -70% 0px" }
    );
    ids.forEach((id) => {
      const element = document.getElementById(id);
      if (element) {
        observer.observe(element);
      }
    });
    return () => observer.disconnect();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return [active, setActive];
}

function SectionNav({ sections }) {
  const [active, setActive] = useActiveSection(sections.map((section) => section.id));
  return (
    <nav className="ds-nav" aria-label="Sections of this page">
      {sections.map((section) => (
        <button
          type="button"
          key={section.id}
          className="ds-nav__item"
          aria-current={active === section.id ? "true" : undefined}
          onClick={() => {
            setActive(section.id);
            const element = document.getElementById(section.id);
            if (element) {
              element.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }}
        >
          <span>{section.label}</span>
          {section.badge ? <span className="ds-nav__badge">{section.badge}</span> : null}
        </button>
      ))}
    </nav>
  );
}

SectionNav.propTypes = {
  sections: PropTypes.arrayOf(
    PropTypes.shape({ id: PropTypes.string, label: PropTypes.string, badge: PropTypes.string })
  ).isRequired,
};

export function DataSourceLayout({
  dataSource,
  type,
  groupNames,
  settings,
  busy,
  savedAt,
  tested,
  onSettingsChange,
  onSubmit,
  onTest,
  onPause,
  onResume,
  onDelete,
  onGroupsChanged,
}) {
  const { pools, reload } = usePoolOverview(dataSource.id);
  // The shared pools a source can join, and the default size: once, on load.
  const [shared, setShared] = useState({ pools: null, default_slots: 8 });
  useEffect(() => {
    axios
      .get("api/admin/query_pools/shared")
      .then((answer) => setShared(answer))
      .catch(() => setShared({ pools: [], default_slots: 8 }));
  }, []);
  const pool = (pools || [])[0] || null;
  useEffect(() => {
    if (savedAt) {
      reload();
    }
  }, [savedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const fields = useMemo(() => helper.getFields(type, dataSource, [DESCRIPTION_FIELD(dataSource)]), [type, dataSource]);
  const helpTriggerType = `DS_${toUpper(type.type)}`;
  // A cluster is notebook compute: never queried, so no queues, pool or cost.
  const spark = type.type === SPARK_TYPE;
  const sections = spark
    ? SPARK_SECTIONS
    : [
        { id: "ds-connection", label: "Connection" },
        type.type === "duckdb" && { id: "ds-files", label: "Files" },
        { id: "ds-access", label: "Who can query" },
        { id: "ds-queues", label: "Queues" },
        { id: "ds-pool", label: "Query pool", badge: poolIsOn(settings, pool) ? "On" : "Off" },
        { id: "ds-cost", label: "Cost and usage" },
        { id: "ds-danger", label: "Delete this source" },
      ].filter(Boolean);

  return (
    <div className="ds-page" data-test="DataSource">
      <header className="ds-head">
        <TypeLogo src={`${IMG_ROOT}/${type.type}.png`} label={type.type} alt={type.name} width={40} />
        <div className="ds-head__title">
          <h1>{dataSource.name}</h1>
          <span className="kit-hint">
            {spark ? sparkSummary(type, dataSource) : type.name}
            {dataSource.paused && (
              <>
                {" "}
                <Chip tone="warning">Paused</Chip>
              </>
            )}
          </span>
        </div>
        <div className="ds-head__actions">
          {HELP_TRIGGER_TYPES[helpTriggerType] && (
            <HelpTrigger className="f-13" type={helpTriggerType}>
              Setup instructions <i className="fa fa-question-circle" aria-hidden="true" />
            </HelpTrigger>
          )}
          <Button onClick={onTest} loading={busy.testing} data-test="TestConnection" title="Tests the saved settings">
            Test connection
          </Button>
          {!spark &&
            (dataSource.paused ? (
              <Button onClick={onResume} loading={busy.pausing} data-test="ResumeDataSource">
                Resume
              </Button>
            ) : (
              <Button onClick={onPause} loading={busy.pausing} data-test="PauseDataSource">
                Pause
              </Button>
            ))}
          <Button type="primary" htmlType="submit" form={FORM_ID} loading={busy.saving} data-test="SaveDataSource">
            Save changes
          </Button>
        </div>
      </header>

      <div className={spark ? "ds-body ds-body--spark" : "ds-body"}>
        <SectionNav sections={sections} />

        <div className="ds-main">
          {spark && (
            <>
              <SparkConnectionCard formId={FORM_ID} dataSource={dataSource} onSubmit={onSubmit} />
              {tested && <SparkTestCard result={tested} />}
              <SparkFilesCard />
              <SparkGroupsCard dataSource={dataSource} groupNames={groupNames} onChanged={onGroupsChanged} />
            </>
          )}
          {!spark && (
            <>
              <Card title="Connection" id="ds-connection" className="ds-connection">
                <DynamicForm
                  id={FORM_ID}
                  fields={fields}
                  type={type}
                  hideSubmitButton
                  onSubmit={onSubmit}
                  feedbackIcons
                  defaultShowExtraFields={helper.hasFilledExtraField(type, dataSource)}
                />
              </Card>
              {type.type === "duckdb" && (
                <Card title="Files" id="ds-files">
                  <UploadedFilesPanel dataSourceId={dataSource.id} />
                </Card>
              )}
              <GroupsCard dataSource={dataSource} groupNames={groupNames} />
              <QueuesCard settings={settings} onChange={onSettingsChange} />
              <PoolCard
                dataSourceId={dataSource.id}
                sharing={{ guarantees: shared.guarantees || [], byPool: shared.by_pool || {} }}
                settings={settings}
                pool={pool}
                shared={shared.pools}
                defaultSlots={shared.default_slots}
                onChange={onSettingsChange}
              />
              <CostCard dataSource={dataSource} settings={settings} onChange={onSettingsChange} />
            </>
          )}
          <Card title="Delete this source" id="ds-danger" className="ds-danger">
            <div className="ds-danger__row">
              <span className="kit-hint">
                Its queries stay but can no longer run. Pausing stops everything without deleting anything.
              </span>
              <Button type="danger" onClick={onDelete} loading={busy.deleting} data-test="DeleteDataSource">
                Delete
              </Button>
            </div>
          </Card>
        </div>

        {!spark && (
          <aside className="ds-rail">
            <RightNow pool={pool} />
            <AtAGlance dataSource={dataSource} groupNames={groupNames} />
          </aside>
        )}
      </div>
    </div>
  );
}

DataSourceLayout.propTypes = {
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  type: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  groupNames: PropTypes.objectOf(PropTypes.string).isRequired,
  settings: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  busy: PropTypes.objectOf(PropTypes.bool).isRequired,
  savedAt: PropTypes.number,
  onSettingsChange: PropTypes.func.isRequired,
  onSubmit: PropTypes.func.isRequired,
  onTest: PropTypes.func.isRequired,
  onPause: PropTypes.func.isRequired,
  onResume: PropTypes.func.isRequired,
  onDelete: PropTypes.func.isRequired,
  tested: PropTypes.object, // eslint-disable-line react/forbid-prop-types
  onGroupsChanged: PropTypes.func,
};

DataSourceLayout.defaultProps = { savedAt: null, tested: null, onGroupsChanged: () => {} };

class EditDataSource extends React.Component {
  static propTypes = {
    dataSourceId: PropTypes.string.isRequired,
    onError: PropTypes.func,
  };

  static defaultProps = {
    onError: () => {},
  };

  state = {
    dataSource: null,
    type: null,
    loading: true,
    settings: null,
    groupNames: {},
    busy: {},
    savedAt: null,
    tested: null,
  };

  componentDidMount() {
    DataSource.get({ id: this.props.dataSourceId })
      .then((dataSource) => {
        const { type } = dataSource;
        this.setState({ dataSource, settings: initialSettings(dataSource) });
        DataSource.types().then((types) => this.setState({ type: find(types, { type }), loading: false }));
      })
      .catch((error) => this.props.onError(error));
    // Names for the group ids the source carries. Once, on load: the page
    // polls only Redis after this.
    Group.query()
      .then((groups) => this.setState({ groupNames: fromPairs((groups || []).map((g) => [String(g.id), g.name])) }))
      .catch(() => {});
  }

  setBusy = (name, value) => this.setState(({ busy }) => ({ busy: { ...busy, [name]: value } }));

  /** Runs one of the actions below, which take a callback for when they are done, with its button busy. */
  run = (name, action) => () => {
    this.setBusy(name, true);
    action(() => this.setBusy(name, false));
  };

  changeSettings = (changes) => this.setState(({ settings }) => ({ settings: { ...settings, ...changes } }));

  saveDataSource = (values, successCallback, errorCallback) => {
    const { dataSource, settings } = this.state;
    const { connection, limits } = splitLimits({ ...values, ...settingsToSave(dataSource, settings) });
    this.setBusy("saving", true);
    helper.updateTargetWithValues(dataSource, connection, [
      "name",
      "description",
      "queue_name",
      "scheduled_queue_name",
    ]);
    dataSource.limits = { ...(dataSource.limits || {}), ...limits };
    DataSource.save(dataSource)
      .then(() => {
        this.setState({ dataSource: { ...dataSource }, savedAt: Date.now() });
        successCallback("Saved.");
      })
      .catch((error) => {
        const message = get(error, "response.data.message", "Failed saving.");
        errorCallback(message);
      })
      .finally(() => this.setBusy("saving", false));
  };

  deleteDataSource = (callback) => {
    const { dataSource } = this.state;

    const doDelete = () => {
      DataSource.delete(dataSource)
        .then(() => {
          notification.success("Data source deleted successfully.");
          navigateTo("data_sources");
        })
        .catch(() => {
          callback();
        });
    };

    Modal.confirm({
      title: "Delete Data Source",
      content: "Are you sure you want to delete this data source?",
      okText: "Delete",
      okType: "danger",
      onOk: doDelete,
      onCancel: callback,
      maskClosable: true,
      autoFocusButton: null,
    });
  };

  /*
    The kill switch.

    The backend has had this since query pools landed -- `paused_at` on the
    row, checked by ad-hoc queries, scheduled refreshes, live dashboards, the
    catalog and MCP -- but there was no way to reach it except the API, which
    is the same as not having it when a warehouse is falling over.

    The reason is asked for and shown to whoever runs into it. "Paused" with
    no explanation makes somebody debug a thing that is not broken.
  */
  pauseDataSource = (callback) => {
    const { dataSource } = this.state;
    let reason = "";

    Modal.confirm({
      title: `Pause ${dataSource.name}?`,
      content: (
        <div>
          <p>
            Nothing will be sent to it until it is resumed — not queries, not scheduled refreshes, not live dashboards,
            not AI clients. Nothing is deleted.
          </p>
          <Input
            placeholder="Why, for whoever runs into it"
            onChange={(event) => {
              reason = event.target.value;
            }}
          />
        </div>
      ),
      okText: "Pause",
      okType: "danger",
      onOk: () =>
        DataSource.pause(dataSource, reason)
          .then((updated) => {
            notification.success(`${dataSource.name} is paused.`);
            this.setState({ dataSource: { ...dataSource, ...updated } });
          })
          .catch(() => notification.error("Could not pause this data source."))
          .finally(callback),
      onCancel: callback,
      maskClosable: true,
      autoFocusButton: null,
    });
  };

  resumeDataSource = (callback) => {
    const { dataSource } = this.state;
    DataSource.resume(dataSource)
      .then((updated) => {
        notification.success(`${dataSource.name} is running again.`);
        this.setState({ dataSource: { ...dataSource, ...updated } });
      })
      .catch(() => notification.error("Could not resume this data source."))
      .finally(callback);
  };

  testConnection = (callback) => {
    const { dataSource } = this.state;
    DataSource.test({ id: dataSource.id })
      .then((httpResponse) => {
        if (dataSource.type === SPARK_TYPE) {
          // Check by check, on the page: what a cluster that half works
          // needs to say does not fit in a toast.
          this.setState({ tested: httpResponse });
        } else if (httpResponse.ok) {
          notification.success("Success");
        } else {
          notification.error("Connection Test Failed:", httpResponse.message, { duration: 10 });
        }
        callback();
      })
      .catch(() => {
        notification.error(
          "Connection Test Failed:",
          "Unknown error occurred while performing connection test. Please try again later.",
          { duration: 10 }
        );
        callback();
      });
  };

  render() {
    const { loading, dataSource, type, settings, groupNames, busy, savedAt, tested } = this.state;
    if (loading) {
      return <LoadingState className="" />;
    }
    return (
      <DataSourceLayout
        dataSource={dataSource}
        type={type}
        groupNames={groupNames}
        settings={settings}
        busy={busy}
        savedAt={savedAt}
        tested={tested}
        onSettingsChange={this.changeSettings}
        onSubmit={this.saveDataSource}
        onTest={this.run("testing", this.testConnection)}
        onPause={this.run("pausing", this.pauseDataSource)}
        onResume={this.run("pausing", this.resumeDataSource)}
        onDelete={this.run("deleting", this.deleteDataSource)}
        onGroupsChanged={(updated) => this.setState({ dataSource: updated })}
      />
    );
  }
}

const EditDataSourcePage = wrapSettingsTab(EditDataSource, { cards: true });

export default EditDataSourcePage;
