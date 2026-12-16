import { uiText } from "../../core/i18n.js";
import { h, icon, button, badge, copy, when } from "../../core/dom.js";
import { DNS_KINDS, dnsStatus, generatePassword } from "./model.js";

export function mailboxPasswordGenerator(field) {
  return button(uiText("Generate & copy"), async () => {
    field.control.type = "text";
    field.control.value = generatePassword();
    field.control.dispatchEvent(new Event("input", { bubbles: true }));
    await copy(field.control.value);
  }, "small");
}

const copyable = (label, value) =>
  h(
    "div",
    { class: "copyable" },
    h("code", {}, value),
    button(icon("copy"), () => copy(value), "icon", {
      "aria-label": uiText("Copy {0}", label),
      title: uiText("Copy"),
    }),
  );

// One domain's records laid out the way a DNS provider's form asks for them:
// type, host and value are separate fields, each with its own copy button.
export function dnsRecords(entry) {
  if (!entry.records)
    return h(
      "p",
      { class: "muted" },
      uiText("Save the mail hostname to generate this domain’s DNS records."),
    );
  return h(
    "div",
    { class: "dns-records", role: "list", "aria-label": uiText("DNS records for {0}", entry.domain) },
    ...DNS_KINDS.map((kind) => {
      const record = entry.records[kind];
      const provider = record.provider || {};
      const result = entry.dns?.[kind];
      const status = dnsStatus(result);
      return h(
        "div",
        { class: "dns-record", role: "listitem", "data-kind": kind },
        h(
          "div",
          { class: "dns-kind" },
          h("strong", {}, kind.toUpperCase()),
          h(
            "small",
            {},
            provider.type +
              (provider.priority != null ? ` · priority ${provider.priority}` : ""),
          ),
        ),
        h(
          "div",
          { class: "dns-field" },
          h("small", {}, uiText("Host / Name")),
          copyable(`${kind.toUpperCase()} host`, provider.host),
        ),
        h(
          "div",
          { class: "dns-field" },
          h("small", {}, uiText("Value")),
          copyable(`${kind.toUpperCase()} value`, provider.value ?? record.value),
        ),
        h(
          "div",
          { class: "dns-state" },
          badge(status.label, status.tone),
          result?.detail && h("small", {}, result.detail),
        ),
      );
    }),
  );
}

const OUTBOUND = {
  open: [uiText("Open"), "success"],
  filtered: [uiText("Filtered"), "warn"],
  blocked: [uiText("Blocked"), "danger"],
};
const INBOUND = {
  allowed: [uiText("Allowed"), "success"],
  blocked: [uiText("Blocked"), "danger"],
  unknown: [uiText("Unknown"), "neutral"],
};
const SERVICES = { 25: uiText("SMTP incoming mail"), 587: uiText("Submission from mail clients"), 993: uiText("IMAPS mail access") };

function portList(title, hint, ports, tones, describe) {
  return h(
    "div",
    { class: "port-group" },
    h("h3", {}, title),
    h("small", {}, hint),
    h(
      "ul",
      { class: "port-list" },
      ...(ports || []).map((item) => {
        const [label, tone] = tones[item.status] || [uiText("Unknown"), "neutral"];
        return h(
          "li",
          {},
          h("b", { class: "mono" }, item.port),
          h("span", {}, describe(item)),
          badge(label, tone),
        );
      }),
    ),
  );
}

// The result of the connectivity check as two short lists instead of raw JSON.
export function portReadout(readiness) {
  if (!readiness?.outbound && !readiness?.inbound)
    return h("p", { class: "muted" }, uiText("Connectivity not checked yet"));
  return h(
    "div",
    { class: "port-readout" },
    readiness.outbound &&
      portList(
        uiText("Outbound (sending)"),
        uiText("Connectivity to external SMTP servers"),
        readiness.outbound.ports,
        OUTBOUND,
        (item) => item.detail || item.target || "",
      ),
    readiness.inbound &&
      portList(
        uiText("Inbound (host firewall)"),
        uiText("Reports local UFW policy. Your provider may have separate firewall rules."),
        readiness.inbound.ports,
        INBOUND,
        (item) => SERVICES[item.port] || item.detail || "",
      ),
    readiness.checkedAt && h("small", {}, uiText("Last checked "), when(readiness.checkedAt)),
  );
}

const MODES = {
  direct: uiText("Direct MX — port 25"),
  "relay-587": uiText("SMTP relay — port 587"),
  "relay-2525": uiText("SMTP relay — port 2525"),
};
export const deliveryLabel = (mode) => MODES[mode] || uiText("Not selected");
