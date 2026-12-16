import { language, uiText } from "../../core/i18n.js";
// Mail setup as one live checklist: connectivity → identity → delivery → DNS → activate → mailbox → test.
// Every row can be opened and re-checked at any time; a row is blocked exactly when the old wizard step was.
import {
  h,
  icon,
  link,
  button,
  submit,
  field,
  form,
  heading,
  panel,
  badge,
  when,
  track,
} from "../../core/dom.js";
import { domainHealth, mailHref, mailStepAvailable } from "./model.js";
import { dnsRecords, portReadout, deliveryLabel, mailboxPasswordGenerator } from "./parts.js";
import { SETUP_ROWS, setupChecklist, setupRowFromSearch } from "./checklist.js";

const TEST_TONE = { passed: "success", simulated: "neutral", failed: "danger" };
const STATE_LABEL = {
  ready: uiText("Ready"),
  action: "Needs action",
  blocked: uiText("Blocked"),
  checking: uiText("Checking…"),
};
const ARRIVAL_WAIT_MS = 30_000;
const ARRIVAL_POLL_MS = 3_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function wizard(ctx) {
  let data = await ctx.api.get("/api/mail", { ttl: 0 });
  // The self-test is remembered for the page, not stored: it proves this session's delivery.
  const arrival = { status: "idle", address: "", detail: "", running: false };
  let renderArrival = null;
  const open = new Set();
  const busy = new Set();
  const dirtyForms = new Set();
  const rows = new Map();

  const model = () => setupChecklist(data.mail, { arrived: arrival.status === "arrived" });
  const rowModel = (id) => model().rows.find((row) => row.id === id);
  const stepOf = (id) => SETUP_ROWS.find((row) => row.id === id).step;
  // The same gate the wizard used: an action is refused while its step is unavailable.
  const gate = (id) => {
    if (!mailStepAvailable(stepOf(id), data.mail)) throw new Error(rowModel(id).blocker);
  };

  // ── Changes in the data that rows show ────────────────────────────────
  const syncDirty = () =>
    ctx.dirty([...dirtyForms].some((f) => f.isConnected));
  const watch = (f) => {
    f.addEventListener("input", () => {
      dirtyForms.add(f);
      syncDirty();
    });
    return f;
  };
  const clean = (f) => {
    dirtyForms.delete(f);
    syncDirty();
  };

  const slice = (id) => {
    const mail = data.mail;
    const names = (mail.domains || []).map((d) => [d.domain, d.mailboxCount]);
    return {
      ports: [mail.readiness],
      identity: [mail.hostname, names, mail.ptr, mail.outboundMode],
      delivery: [mail.outboundMode, mail.relay, mail.readiness?.outbound?.recommendation?.mode],
      dns: [mail.hostname, mail.domains],
      activate: [mail.betaEnabled, mail.hostname, names, mail.outboundMode, mail.configure, data.tool?.status],
      mailbox: [mail.mailboxes, names, mail.configure?.status],
      test: [mail.mailboxes, mail.lastTest],
    }[id];
  };
  const signature = (row) => JSON.stringify([row.state, row.summary, row.blocker, slice(row.id)]);

  const refresh = async (options) => {
    data = await ctx.api.get("/api/mail", { force: true, ttl: 0 });
    paint(options);
  };

  // `rebuild` names a row whose controls start again; `keep` names rows whose
  // controls stay as they are even though their summary changed.
  function paint({ rebuild = null, keep = [] } = {}) {
    const state = model();
    paintSummary(state);
    for (const row of state.rows) {
      const entry = rows.get(row.id);
      const shown = busy.has(row.id) ? "checking" : row.state;
      entry.el.dataset.state = shown;
      entry.sum.textContent = row.state === "blocked" ? row.blocker : row.summary;
      entry.label.textContent = STATE_LABEL[shown];
      const check = checks[row.id];
      if (entry.check) entry.check.hidden = !(check.available(data.mail) && row.state !== "blocked");
      const sig = signature(row);
      if (!open.has(row.id)) continue;
      if (keep.includes(row.id)) entry.built = sig;
      else if (rebuild === row.id || entry.built !== sig) build(entry, row, sig);
    }
    syncDirty();
  }

  function build(entry, row, sig) {
    entry.built = sig;
    entry.body.replaceChildren(
      row.state === "blocked"
        ? h("p", { class: "notice" }, row.blocker)
        : bodies[row.id](),
    );
  }

  const setOpen = (id, value) => {
    const entry = rows.get(id);
    if (value) open.add(id);
    else open.delete(id);
    entry.toggle.setAttribute("aria-expanded", String(value));
    entry.body.hidden = !value;
    if (value) {
      const row = rowModel(id);
      const sig = signature(row);
      if (entry.built !== sig) build(entry, row, sig);
    }
  };

  // ── Checks the server can run again ───────────────────────────────────
  const checks = {
    ports: {
      label: "connectivity",
      available: () => true,
      run: async () => {
        await ctx.api.post("/api/mail/readiness-check", {});
      },
    },
    identity: {
      label: "PTR / rDNS",
      available: (mail) => !!mail.hostname,
      run: async () => {
        await ctx.api.post("/api/mail/ptr-check", {});
      },
    },
    dns: {
      label: uiText("DNS records"),
      available: (mail) => mailStepAvailable(3, mail),
      run: async () => {
        for (const entry of data.mail.domains)
          await ctx.api.post(
            "/api/mail/domains/" + encodeURIComponent(entry.domain) + "/dns-check",
            { record: "all" },
          );
      },
    },
  };

  const checking = async (ids, work) => {
    for (const id of ids) busy.add(id);
    paint({ keep: [...ids] });
    try {
      return await work();
    } finally {
      for (const id of ids) busy.delete(id);
    }
  };
  const checkRow = async (id) => {
    if (!checks[id].available(data.mail)) return;
    gate(id);
    await checking([id], () => checks[id].run());
    await refresh();
    if (id === "ports") ctx.toast(uiText("Connectivity checked"));
  };
  const recheckAll = async () => {
    const ids = Object.keys(checks).filter(
      (id) => checks[id].available(data.mail) && mailStepAvailable(stepOf(id), data.mail),
    );
    let failed = 0;
    await checking(ids, async () => {
      for (const id of ids) {
        try {
          await checks[id].run();
        } catch (error) {
          failed += 1;
          ctx.toast(`${SETUP_ROWS.find((row) => row.id === id).title}: ${error.message}`, true);
        }
      }
    });
    await refresh();
    if (!failed) ctx.toast(uiText("Checked ") + ids.length + " items");
  };

  // Saves through an endpoint, then reads the state again. A refused step never reaches the server.
  const act = async (id, path, payload = {}, method = "post") => {
    gate(id);
    const result = await ctx.api[method](path, payload);
    await refresh({ rebuild: id });
    return result;
  };

  // ── Row bodies: the controls of the old wizard steps ──────────────────
  const bodies = {
    ports() {
      const report = data.mail.readiness;
      return h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "muted" },
          uiText("Check outgoing SMTP on 25, 587 and 2525 and inbound port policy before choosing delivery."),
        ),
        portReadout(report),
        report?.outbound?.recommendation &&
          h("p", { class: "notice" }, report.outbound.recommendation.summary),
      );
    },

    identity() {
      const mail = data.mail;
      const configured = mail.configure?.status === "configured";
      const domainSubmit = submit(uiText("Add domain"));
      domainSubmit.disabled = !mail.hostname;
      const hostnameForm = watch(
        form(
          async (v) => {
            await ctx.api.post("/api/mail/hostname", { hostname: v.hostname.trim() });
            clean(hostnameForm);
            // Typing in the domain form below must survive this save.
            await refresh({ keep: ["identity"] });
            domainSubmit.disabled = false;
            ctx.toast(uiText("Hostname saved"));
          },
          field(uiText("Mail hostname"), "hostname", {
            value: mail.hostname || data.suggestions?.hostname || "",
            required: true,
            placeholder: "mail.example.com",
            hint: uiText("Point an A/AAAA record to the host IP. Avoid proxied CNAMEs."),
          }),
          submit(uiText("Save hostname")),
        ),
      );
      const domainForm = watch(
        form(
          async (v) => {
            await act("identity", "/api/mail/domains", { domain: v.domain.trim() });
            ctx.toast(uiText("Mail domain added"));
          },
          field(uiText("Domain"), "domain", {
            required: true,
            placeholder: data.suggestions?.domains?.[0] || "example.com",
          }),
          !mail.hostname && h("small", {}, uiText("Save the mail hostname before adding a domain.")),
          domainSubmit,
        ),
      );
      return h(
        "div",
        { class: "stack" },
        hostnameForm,
        h(
          "div",
          { class: "actions" },
          badge(
            "PTR " + (mail.ptr?.status || "pending"),
            mail.ptr?.status === "verified" ? "success" : "neutral",
          ),
          h(
            "small",
            {},
            uiText("Set PTR with your server provider. Direct MX delivery requires it."),
          ),
        ),
        h("hr", { class: "divider" }),
        h("h3", {}, uiText("Mail domains")),
        h(
          "small",
          {},
          mail.domains.length + " / " + data.maxDomains + " domains",
          configured &&
            uiText(" · After activation, manage domains from Mail → Domains."),
        ),
        ...mail.domains.map((entry) =>
          h(
            "div",
            { class: "list-row" },
            h("strong", {}, entry.domain),
            button(
              uiText("Remove"),
              async () => {
                const boxes = entry.mailboxCount || 0;
                if (
                  await ctx.confirm(
                    uiText("Remove mail domain?"),
                    boxes
                      ? uiText("{0} and its {1} mailboxes will be removed.", entry.domain, boxes)
                      : entry.domain,
                    uiText("Remove"),
                  )
                )
                  await act(
                    "identity",
                    "/api/mail/domains/" +
                      encodeURIComponent(entry.domain) +
                      (boxes ? "?force=true" : ""),
                    {},
                    "delete",
                  );
              },
              "danger small",
            ),
          ),
        ),
        domainForm,
      );
    },

    delivery() {
      const mail = data.mail;
      const report = mail.readiness;
      const mode = field(uiText("Delivery mode"), "mode", {
        choices: [
          ["direct", uiText("Direct MX — outbound port 25")],
          ["relay-587", "SMTP relay — port 587"],
          ["relay-2525", "SMTP relay — port 2525"],
        ],
        value: mail.outboundMode || report?.outbound?.recommendation?.mode || "relay-587",
      });
      const host = field(uiText("Relay host"), "host", {
        value: mail.relay?.host || "",
        placeholder: "smtp.provider.com",
      });
      const port = field(uiText("Port"), "port", {
        type: "number",
        min: 1,
        max: 65535,
        value: mail.relay?.port || 587,
      });
      const username = field(uiText("Relay username"), "username", {
        value: mail.relay?.username || "",
        autocomplete: "off",
      });
      const password = field(uiText("Relay password"), "password", {
        type: "password",
        autocomplete: "new-password",
        hint: mail.relay?.hasPassword
          ? uiText("Leave blank to keep the current password")
          : uiText("Enter the SMTP credentials from your provider."),
      });
      const relay = h(
        "div",
        { class: "stack" },
        host,
        h("div", { class: "form-columns" }, port, username),
        password,
      );
      const visibility = () => {
        relay.hidden = mode.control.value === "direct";
        for (const input of relay.querySelectorAll("input"))
          input.disabled = relay.hidden;
      };
      mode.control.onchange = () => {
        if (!mail.relay?.port)
          port.control.value = mode.control.value === "relay-2525" ? 2525 : 587;
        visibility();
      };
      visibility();
      const f = watch(
        form(
          async (v) => {
            const payload = { mode: v.mode };
            if (v.mode !== "direct")
              payload.relay = {
                host: v.host,
                port: Number(v.port),
                username: v.username,
                password: v.password,
              };
            clean(f);
            await act("delivery", "/api/mail/outbound-mode", payload);
            ctx.toast(uiText("Delivery mode saved"));
          },
          mode,
          relay,
          h(
            "p",
            { class: "notice" },
            uiText("If all SMTP ports are blocked, use an external HTTPS email API."),
          ),
          submit(uiText("Save delivery mode")),
        ),
      );
      return f;
    },

    dns() {
      return h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "notice" },
          uiText("Publish these records with TTL set to Auto. DNS propagation can take time. Continue setup and check results under Mail → Domains."),
        ),
        ...data.mail.domains.map((entry) => {
          const health = domainHealth(entry);
          return h(
            "section",
            { class: "panel" },
            h(
              "header",
              { class: "panel-head" },
              h("div", {}, h("h2", {}, entry.domain)),
              badge(health.label, health.tone),
            ),
            h(
              "div",
              { class: "panel-body stack" },
              dnsRecords(entry),
              button(uiText("Check this domain"), async () => {
                await act(
                  "dns",
                  "/api/mail/domains/" + encodeURIComponent(entry.domain) + "/dns-check",
                  { record: "all" },
                );
              }),
            ),
          );
        }),
      );
    },

    activate() {
      const mail = data.mail;
      const configured = mail.configure?.status === "configured";
      const installed = data.tool?.status === "Installed";
      if (!mail.betaEnabled && !configured) {
        return h("div", { class: "stack" },
          h("p", { class: "notice warning" }, uiText("Mail Beta has no managed inbound spam filter or SPF/DMARC enforcement. A compromised mailbox can affect the reputation of this host’s IP.")),
          button(uiText("Enable Mail Beta"), () => act("activate", "/api/mail/opt-in", { confirm: true }), "primary"),
        );
      }
      return h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "notice warning" },
          uiText("Activation installs packages, writes configuration and opens ports on the host. Subsequent domain and mailbox changes apply automatically."),
        ),
        h(
          "dl",
          { class: "key-values" },
          h("dt", {}, uiText("Hostname")),
          h("dd", {}, mail.hostname),
          h("dt", {}, uiText("Domains")),
          h("dd", {}, mail.domains.map((x) => x.domain).join(", ")),
          h("dt", {}, uiText("Delivery")),
          h("dd", {}, deliveryLabel(mail.outboundMode)),
          mail.configure && h("dt", {}, uiText("Status")),
          mail.configure &&
            h(
              "dd",
              {},
              badge(uiText("Configured"), "success"),
              " ",
              when(mail.configure.at),
              mail.configure.detail && h("small", {}, " · ", mail.configure.detail),
            ),
        ),
        h(
          "div",
          { class: "actions" },
          badge(
            installed ? uiText("Packages ready") : uiText("Packages required"),
            installed ? "success" : "neutral",
          ),
          !installed &&
            button(
              uiText("Install mail packages"),
              async () => {
                if (
                  await ctx.confirm(
                    uiText("Install mail packages?"),
                    uiText("Install Postfix, Dovecot and OpenDKIM on this host."),
                    uiText("Install"),
                  )
                )
                  await act("activate", "/api/tools/mail/install", { confirm: true });
              },
              "primary",
            ),
          button(uiText("Verify installed packages"), async () =>
            act("activate", "/api/tools/mail/manual-verify", { confirm: true }),
          ),
        ),
        button(
          configured ? uiText("Apply configuration again") : uiText("Activate mail service"),
          async () => {
            if (
              await ctx.confirm(
                uiText("Activate mail service?"),
                uiText("Write configuration and start the mail service for {0} with {1} domains?", mail.hostname, mail.domains.length),
                uiText("Activate"),
              )
            ) {
              await act("activate", "/api/mail/configure", { confirm: true });
              ctx.toast(uiText("Mail service configured"));
            }
          },
          "primary",
        ),
      );
    },

    mailbox() {
      const mail = data.mail;
      const pass = field(uiText("Mailbox password"), "password", {
        type: "password",
        required: true,
        minLength: 12,
        autocomplete: "new-password",
      });
      const f = watch(
        form(
          async (v) => {
            clean(f);
            await act("mailbox", "/api/mail/mailboxes", v);
            ctx.toast(uiText("Mailbox created"));
          },
          h(
            "div",
            { class: "form-columns" },
            field(uiText("Local part"), "localPart", { required: true, placeholder: "hello" }),
            field(uiText("Domain"), "domain", {
              choices: mail.domains.map((x) => x.domain),
              required: true,
            }),
          ),
          field(uiText("Display name"), "displayName"),
          pass,
          h("div", { class: "actions spread" }, mailboxPasswordGenerator(pass), submit(uiText("Create mailbox"))),
        ),
      );
      return h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "muted" },
          uiText("Create an IMAP/SMTP mailbox. The password is hidden after saving."),
        ),
        ...mail.mailboxes.map((m) =>
          h(
            "div",
            { class: "list-row" },
            h(
              "div",
              {},
              h("strong", {}, `${m.localPart}@${m.domain}`),
              h("small", {}, m.displayName || ""),
            ),
            button(
              uiText("Delete"),
              async () => {
                if (
                  await ctx.confirm(
                    uiText("Delete mailbox?"),
                    uiText("{0}@{1} will lose access.", m.localPart, m.domain),
                    uiText("Delete"),
                  )
                )
                  await act("mailbox", "/api/mail/mailboxes/" + m.id, {}, "delete");
              },
              "danger small",
            ),
          ),
        ),
        f,
      );
    },

    test() {
      const mail = data.mail;
      const status = h("div", { class: "setup-arrival", role: "status" });
      const lastTest = h("div");
      const showLastTest = (last) => {
        data.mail.lastTest = last;
        lastTest.hidden = !last;
        lastTest.replaceChildren();
        if (!last) return;
        lastTest.append(
          panel(
            uiText("Last test"),
            `${last.from} → ${last.to}`,
            h(
              "div",
              { class: "panel-body actions" },
              badge(last.status, TEST_TONE[last.status] || "neutral"),
              h("small", {}, when(last.at), " · ", last.detail),
            ),
          ),
        );
      };
      showLastTest(mail.lastTest);
      renderArrival = () => {
        status.hidden = arrival.status === "idle";
        const parts = {
          sending: [badge(uiText("Sending…"), "pending")],
          waiting: [
            badge(uiText("Waiting for it to arrive…"), "pending"),
            h("small", {}, uiText("Checking {0} every few seconds, up to 30 seconds.", arrival.address)),
          ],
          arrived: [
            badge(uiText("Arrived in Inbox"), "success"),
            h("small", {}, `${arrival.address} · ${arrival.detail}`),
          ],
          spam: [
            badge(uiText("Arrived in Spam"), "warn"),
            h("small", {}, arrival.detail),
          ],
          failed: [badge(uiText("Did not arrive"), "danger"), h("p", {}, arrival.detail)],
        }[arrival.status];
        status.replaceChildren(...(parts || []));
      };
      renderArrival();

      const mailboxes = mail.mailboxes;
      const pick = field(uiText("Mailbox"), "selfMailbox", {
        choices: mailboxes.map((m) => [m.id, m.localPart + "@" + m.domain]),
      });
      pick.hidden = mailboxes.length < 2;

      const selfTest = async () => {
        if (arrival.running) return;
        gate("test");
        const box = mailboxes.find((m) => m.id === pick.control.value) || mailboxes[0];
        const address = `${box.localPart}@${box.domain}`;
        const token = `Strckro setup test ${Date.now().toString(36)}`;
        Object.assign(arrival, { running: true, status: "sending", address, detail: "" });
        renderArrival();
        const finish = (status, detail) => {
          Object.assign(arrival, { running: false, status, detail });
          renderArrival?.();
          paint({ keep: ["test"] });
        };
        try {
          await ctx.api.post(`/api/mail/mailboxes/${box.id}/send`, {
            to: address,
            subject: token,
            text: uiText("This is a delivery test from Strckro mail setup. No reply is needed."),
          });
        } catch (error) {
          return finish(
            "failed",
            uiText("The mail server did not accept the message: {0} Check the delivery mode and relay credentials, and that the mail service is running.", error.message),
          );
        }
        arrival.status = "waiting";
        renderArrival?.();
        const deadline = Date.now() + ARRIVAL_WAIT_MS;
        let lastError = "";
        while (ctx.active() && Date.now() < deadline) {
          await sleep(ARRIVAL_POLL_MS);
          if (!ctx.active()) return;
          for (const folder of ["INBOX", "Junk"]) {
            try {
              const page = await ctx.api.get(
                `/api/mail/mailboxes/${box.id}/messages?folder=${folder}&offset=0&limit=20`,
                { ttl: 0, force: true },
              );
              if ((page.messages || []).some((m) => m.subject === token)) {
                if (folder === "INBOX")
                  return finish("arrived", new Date().toLocaleTimeString(language));
                return finish(
                  "spam",
                  uiText("Delivered, but filed as spam. Check the SPF, DKIM and DMARC records in DNS records."),
                );
              }
            } catch (error) {
              lastError = error.message;
            }
          }
        }
        if (!ctx.active()) return;
        finish(
          "failed",
          lastError
            ? uiText("Could not read the mailbox: {0}", lastError)
            : uiText("Nothing arrived within 30 seconds. Check that the MX record for {0} points to {1} (DNS records), that the mail service is running (Mail → Server), and look in Spam.", box.domain, mail.hostname),
        );
      };

      return h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "muted" },
          uiText("Sends a short message from the mailbox to itself, then waits up to 30 seconds for it to show up in the Inbox."),
        ),
        pick,
        h(
          "div",
          { class: "actions" },
          button(uiText("Send test to myself"), selfTest, "primary"),
          link(uiText("Open Webmail ↗"), mailHref({ box: (mailboxes[0] || {}).id }), "btn", { target: "_blank", rel: "noopener" }),
        ),
        status,
        h("hr", { class: "divider" }),
        h("h3", {}, uiText("Send to another address")),
        h(
          "p",
          { class: "notice" },
          uiText("This sends a real message. Use an address you control to verify delivery."),
        ),
        form(
          async (v) => {
            if (
              !(await ctx.confirm(
                uiText("Send test message?"),
                uiText("Send from the selected mailbox to {0}", v.to),
                uiText("Send test message"),
              ))
            )
              return;
            gate("test");
            let result;
            try {
              result = await ctx.api.post("/api/mail/test/send", v);
            } catch (error) {
              if (error.status === 422) {
                await ctx.api
                  .get("/api/mail", { force: true, ttl: 0 })
                  .then((latest) => showLastTest(latest.mail.lastTest))
                  .catch(() => {});
              }
              throw error;
            }
            await refresh({ rebuild: "test" });
            ctx.toast(result.test?.detail || uiText("Test request submitted"));
          },
          field(uiText("Send from"), "mailboxId", {
            choices: mailboxes.map((m) => [m.id, m.localPart + "@" + m.domain]),
            required: true,
          }),
          field(uiText("Send to"), "to", {
            type: "email",
            required: true,
            placeholder: "you@example.com",
          }),
          submit(uiText("Send test email")),
        ),
        lastTest,
      );
    },
  };

  // ── Page ──────────────────────────────────────────────────────────────
  const stateText = h("strong", {});
  const note = h(
    "small",
    {},
    uiText("Activation changes the host. Publish DNS records with your provider. Strckro checks those records."),
  );
  const trackSlot = h("span", { class: "setup-track" });
  const summary = h(
    "section",
    { class: "setup-summary", "aria-label": uiText("Mail setup status") },
    trackSlot,
    h("div", { class: "setup-count" }, stateText, note),
    button(uiText("Re-check all"), recheckAll, "secondary", { "data-action": "recheck-all" }),
  );
  function paintSummary(state) {
    stateText.textContent = `${state.ready} of ${state.total} ready`;
    trackSlot.replaceChildren(
      track(
        state.rows.map((row) => ({
          label: row.title,
          detail: busy.has(row.id) ? STATE_LABEL.checking : STATE_LABEL[row.state],
          state: busy.has(row.id) ? "busy" : row.state === "ready" ? "ok" : "idle",
        })),
        { large: true },
      ),
    );
  }

  const list = h("div", { class: "setup-list" });
  for (const def of SETUP_ROWS) {
    const label = h("span", { class: "setup-state" });
    const sum = h("span", { class: "setup-sum" });
    const body = h("div", { class: "setup-body", id: `setup-${def.id}`, hidden: true });
    const toggle = h(
      "button",
      {
        type: "button",
        class: "setup-toggle",
        "aria-expanded": "false",
        "aria-controls": `setup-${def.id}`,
        onclick: () => setOpen(def.id, !open.has(def.id)),
      },
      h("i", { class: "led" }),
      h("span", { class: "setup-text" }, h("strong", {}, def.title), sum),
      label,
      icon("chevron"),
    );
    const check = checks[def.id]
      ? button(uiText("Check again"), () => checkRow(def.id), "secondary small", {
          "aria-label": uiText("Check again: {0}", checks[def.id].label),
        })
      : null;
    const el = h(
      "section",
      { class: "setup-row", "data-row": def.id },
      h("div", { class: "setup-head" }, toggle, check),
      body,
    );
    rows.set(def.id, { el, toggle, body, sum, label, check, built: null });
    list.append(el);
  }

  ctx.root.replaceChildren(
    heading(
      uiText("Configure mail (Beta)"),
      uiText("From port checks to your first mailbox, you can resume any saved step."),
      link(uiText("Mail"), "/mail", "btn secondary"),
    ),
    summary,
    list,
  );
  paint();
  // A deep link (?row=dns, or the old ?step=3) opens that row; otherwise the first one that needs the operator.
  const first = setupRowFromSearch(ctx.route.url.searchParams) || model().firstAction;
  if (first) setOpen(first, true);
}
