import { get, find, toUpper } from "lodash";
import React from "react";
import PropTypes from "prop-types";

import Modal from "antd/lib/modal";
import Input from "antd/lib/input";
import navigateTo from "@/components/ApplicationArea/navigateTo";
import LoadingState from "@/components/items-list/components/LoadingState";
import DynamicForm from "@/components/dynamic-form/DynamicForm";
import helper from "@/components/dynamic-form/dynamicFormHelper";
import HelpTrigger, { TYPES as HELP_TRIGGER_TYPES } from "@/components/HelpTrigger";
import wrapSettingsTab from "@/components/SettingsWrapper";

import DataSource, { IMG_ROOT } from "@/services/data-source";
import TypeLogo from "@/components/TypeLogo";
import notification from "@/services/notification";
import UploadedFilesPanel from "./UploadedFilesPanel";
import { DataSourcePoolUsage } from "@/components/data-sources/PoolUsage";

const DESCRIPTION_FIELD = (dataSource) => ({
  name: "description",
  title: "Description",
  type: "textarea",
  required: false,
  initialValue: dataSource.description,
  contentAfter: React.createElement("hr"),
  placeholder: "What this source is for: which tables to prefer, what is untrusted, what a row means.",
  props: { rows: 3 },
});

/*
  Which queues this source's queries go on.

  Until now the only way to set these was an UPDATE against the `data_sources`
  table -- which the Administration page actually told people to run. Giving a
  slow warehouse a queue of its own is the single most useful thing an
  administrator can do to stop it starving everything else, and it should not
  require psql.

  In the extra fields rather than the main form: most sources never need it,
  and the ones that do are a deliberate decision somebody has gone looking for.
*/
const QUEUE_FIELDS = (dataSource) => [
  {
    name: "queue_name",
    title: "Queue",
    type: "text",
    required: false,
    extra: true,
    initialValue: dataSource.queue_name,
    placeholder: "queries",
    // Said here because the consequence of getting it wrong is silent: a
    // queue nothing serves is a data source whose queries wait forever.
    helpText:
      "A queue of this source's own, for a warehouse slow enough to starve the rest. A worker has to be running with this name in its QUEUES, or nothing here will run.",
  },
  {
    name: "scheduled_queue_name",
    title: "Scheduled queue",
    type: "text",
    required: false,
    extra: true,
    initialValue: dataSource.scheduled_queue_name,
    placeholder: "scheduled_queries",
    contentAfter: React.createElement("hr"),
    helpText:
      "The same, for this source's scheduled refreshes. Keeping them apart is what stops a refresh storm delaying somebody waiting at a dashboard.",
  },
];

/*
  The pool this source draws from, and what an estimate is worth to it.

  Set apart from the connection's own settings (`limits` on the API): saving
  the connection form replaces those wholesale, which is how a pool's budget
  set any other way used to vanish on the next save. A byte estimate is
  entered in GB and kept in bytes.
*/
const GB = 1024 ** 3;
const LIMIT_FIELD_NAMES = [
  "query_slots",
  "query_pool",
  "estimate_cost",
  "show_usage",
  "confirm_cost_above",
  "cost_per_slot",
  "price_per_cpu_hour",
  "price_per_tb_read",
  "price_currency",
];
const PRICE_NUMBERS = ["price_per_cpu_hour", "price_per_tb_read"];

function costUnitLabel(dataSource) {
  return dataSource.cost_unit === "bytes" ? "GB scanned" : "plan cost";
}

function toShown(dataSource, value) {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }
  return dataSource.cost_unit === "bytes" ? value / GB : value;
}

function toStored(dataSource, value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  return dataSource.cost_unit === "bytes" ? Number(value) * GB : Number(value);
}

const LIMIT_FIELDS = (dataSource) => {
  const limits = dataSource.limits || {};
  const fields = [
    {
      name: "query_slots",
      title: "Query slots",
      type: "number",
      required: false,
      extra: true,
      initialValue: limits.query_slots === null ? undefined : limits.query_slots,
      placeholder: "the install's default",
      helpText:
        "How many of this source's queries run at once, across every worker. 0 stops new work, like Pause. Empty is the install's default.",
    },
    {
      name: "query_pool",
      title: "Shared pool",
      type: "text",
      required: false,
      extra: true,
      initialValue: limits.query_pool || undefined,
      placeholder: "this source's own",
      helpText:
        "Give two sources on the same warehouse the same name and they share one budget, set in SQLDESK_QUERY_POOLS.",
    },
  ];
  if (dataSource.cost_unit) {
    fields.push(
      {
        name: "estimate_cost",
        title: 'Offer "Estimate cost" in the query editor',
        type: "checkbox",
        required: false,
        extra: true,
        initialValue: !!limits.estimate_cost,
        helpText:
          "Off: nobody is offered it, and nothing is estimated before a run. On: the editor shows the box, and a person who ticks it sees the engine's estimate before their query runs.",
      },
      {
        name: "confirm_cost_above",
        title: `Ask AI clients first above (${costUnitLabel(dataSource)})`,
        type: "number",
        required: false,
        extra: true,
        initialValue: toShown(dataSource, limits.confirm_cost_above),
        placeholder: "never ask",
        helpText:
          "An agent's query the engine estimates past this is put to its person before it runs. Empty: agents are not asked, and nothing is estimated for them.",
      },
      {
        name: "cost_per_slot",
        title: `One pool slot per (${costUnitLabel(dataSource)})`,
        type: "number",
        required: false,
        extra: true,
        initialValue: toShown(dataSource, limits.cost_per_slot),
        placeholder: "every query is one slot",
        helpText:
          "A query somebody estimated takes a slot for each of these, so a big one counts for more. A query nobody estimated is one slot; nothing is estimated just to weigh it.",
      }
    );
  }
  fields.push(...priceFields(dataSource, limits));
  if (fields.length) {
    fields[fields.length - 1] = { ...fields[fields.length - 1], contentAfter: React.createElement("hr") };
  }
  return fields;
};

/*
  What a run cost, at this source's own prices -- offered only for what the
  engine reports a run used (Trino: CPU and data read; BigQuery, Athena and
  others: data scanned). Nothing is shown in money until one is set.
*/
function priceFields(dataSource, limits) {
  const reported = dataSource.usage_reported || [];
  const fields = [];
  if (reported.length) {
    fields.push({
      name: "show_usage",
      title: "Show what each run used",
      type: "checkbox",
      required: false,
      extra: true,
      initialValue: limits.show_usage !== false,
      helpText:
        "Under each result, and to AI clients: the engine's own figures, like CPU time and data read, and the price below where one is set. On by default, because the engine sends them with the result at no cost.",
    });
  }
  if (reported.includes("cpu")) {
    fields.push({
      name: "price_per_cpu_hour",
      title: "Price per CPU hour",
      type: "number",
      required: false,
      extra: true,
      initialValue: limits.price_per_cpu_hour === null ? undefined : limits.price_per_cpu_hour,
      placeholder: "no price",
      helpText:
        "CPU hours are the engine's own count across every worker. With a price, each result shows roughly what it cost.",
    });
  }
  if (reported.includes("bytes")) {
    fields.push({
      name: "price_per_tb_read",
      title: "Price per TB read",
      type: "number",
      required: false,
      extra: true,
      initialValue: limits.price_per_tb_read === null ? undefined : limits.price_per_tb_read,
      placeholder: "no price",
      helpText: "A TB here is 1024⁴ bytes, as BigQuery and Athena bill. Both prices add up where both are set.",
    });
  }
  if (fields.length) {
    fields.push({
      name: "price_currency",
      title: "Currency",
      type: "text",
      required: false,
      extra: true,
      initialValue: limits.price_currency || undefined,
      placeholder: "$",
      helpText: "Shown before the amount, like $ or CAD.",
    });
  }
  return fields;
}

/**
 * The form's values, parted into the connection's own settings and the
 * pool and cost ones -- which go to the API as `limits`, in stored units.
 */
export function splitLimits(dataSource, values) {
  const limits = {};
  const connection = { ...values };
  LIMIT_FIELD_NAMES.forEach((name) => {
    if (!(name in connection)) {
      return;
    }
    const value = connection[name];
    delete connection[name];
    if (name === "query_pool") {
      limits[name] = value || null;
    } else if (name === "estimate_cost" || name === "show_usage") {
      limits[name] = !!value;
    } else if (name === "price_currency") {
      limits[name] = (value || "").trim() || null;
    } else if (PRICE_NUMBERS.includes(name)) {
      limits[name] = value === null || value === undefined || value === "" ? null : Number(value);
    } else if (name === "query_slots") {
      limits[name] = value === null || value === undefined || value === "" ? null : Number(value);
    } else {
      limits[name] = toStored(dataSource, value);
    }
  });
  return { connection, limits };
}

const DEFAULT_QUEUES = { queue_name: "queries", scheduled_queue_name: "scheduled_queries" };

function hasOwnQueue(dataSource) {
  return Object.entries(DEFAULT_QUEUES).some(
    ([field, fallback]) => dataSource[field] && dataSource[field] !== fallback
  );
}

function hasLimits(dataSource) {
  return LIMIT_FIELD_NAMES.some(
    (name) => get(dataSource, ["limits", name]) !== null && get(dataSource, ["limits", name]) !== undefined
  );
}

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
  };

  componentDidMount() {
    DataSource.get({ id: this.props.dataSourceId })
      .then((dataSource) => {
        const { type } = dataSource;
        this.setState({ dataSource });
        DataSource.types().then((types) => this.setState({ type: find(types, { type }), loading: false }));
      })
      .catch((error) => this.props.onError(error));
  }

  saveDataSource = (values, successCallback, errorCallback) => {
    const { dataSource } = this.state;
    const { connection, limits } = splitLimits(dataSource, values);
    helper.updateTargetWithValues(dataSource, connection, [
      "name",
      "description",
      "queue_name",
      "scheduled_queue_name",
    ]);
    dataSource.limits = { ...(dataSource.limits || {}), ...limits };
    DataSource.save(dataSource)
      .then(() => successCallback("Saved."))
      .catch((error) => {
        const message = get(error, "response.data.message", "Failed saving.");
        errorCallback(message);
      });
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
        if (httpResponse.ok) {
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

  renderForm() {
    const { dataSource, type } = this.state;
    // Shown on the data source form and nowhere else: it is a column on this
    // row, while a destination of the same shape has no such thing.
    const fields = helper.getFields(type, dataSource, [
      DESCRIPTION_FIELD(dataSource),
      ...QUEUE_FIELDS(dataSource),
      ...LIMIT_FIELDS(dataSource),
    ]);
    const helpTriggerType = `DS_${toUpper(type.type)}`;
    const formProps = {
      fields,
      type,
      actions: [
        { name: "Delete", type: "danger", callback: this.deleteDataSource },
        dataSource.paused
          ? { name: "Resume", type: "primary", callback: this.resumeDataSource }
          : { name: "Pause", callback: this.pauseDataSource },
        { name: "Test Connection", pullRight: true, callback: this.testConnection, disableWhenDirty: true },
      ],
      onSubmit: this.saveDataSource,
      feedbackIcons: true,
      // A queue somebody has *changed* counts as a filled extra field, so the
      // section is already open when they come back to it. Compared against
      // the defaults rather than merely being set: every data source carries
      // "queries", so truthiness would open the section for all of them.
      defaultShowExtraFields:
        helper.hasFilledExtraField(type, dataSource) || hasOwnQueue(dataSource) || hasLimits(dataSource),
    };

    return (
      <div className="row" data-test="DataSource">
        <div className="text-right m-r-10">
          {HELP_TRIGGER_TYPES[helpTriggerType] && (
            <HelpTrigger className="f-13" type={helpTriggerType}>
              Setup Instructions <i className="fa fa-question-circle" aria-hidden="true" />
              <span className="sr-only">(help)</span>
            </HelpTrigger>
          )}
        </div>
        <div className="text-center m-b-10">
          <TypeLogo className="p-5" src={`${IMG_ROOT}/${type.type}.png`} label={type.type} alt={type.name} width={64} />
          <h3 className="m-0">{type.name}</h3>
        </div>
        <div className="col-md-4 col-md-offset-4 m-b-10">
          <DynamicForm {...formProps} />
          {type.type === "duckdb" && <UploadedFilesPanel dataSourceId={dataSource.id} />}
          <DataSourcePoolUsage dataSourceId={dataSource.id} />
        </div>
      </div>
    );
  }

  render() {
    return this.state.loading ? <LoadingState className="" /> : this.renderForm();
  }
}

const EditDataSourcePage = wrapSettingsTab(EditDataSource);

export default EditDataSourcePage;
