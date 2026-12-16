import { uiText } from "../../core/i18n.js";
// Mail management views: domains, mailboxes and the server itself.
import {
  h,
  link,
  icon,
  button,
  submit,
  field,
  form,
  panel,
  empty,
  badge,
  copy,
  when,
} from "../../core/dom.js";
import {
  DNS_KINDS,
  dnsCheckDue,
  dnsStatus,
  domainHealth,
  mailHref,
} from "./model.js";
import { dnsRecords, portReadout, deliveryLabel, mailboxPasswordGenerator } from "./parts.js";
import { secretReveal } from "../../core/overlays.js";

const DNS_RECHECK_MS = 90_000;

/**
 * Domains. Adding one is a single step: the Portal stores it, tells a running
 * mail service about it, and then keeps checking its DNS records by itself.
 * Nothing here waits for a manual check or for the service to be activated again.
 */
export function domainsView(ws) {
  const { ctx } = ws;
  const token = ws.token;
  const open = new Set();
  const checking = new Set();
  const list = h("div", { class: "domain-list" });
  const count = h("small", { class: "collection-count" });

  const check = async (domain, background = true) => {
    if (checking.has(domain)) return;
    checking.add(domain);
    paint();
    try {
      const data = await ctx.api.post(
        `/api/mail/domains/${encodeURIComponent(domain)}/dns-check`,
        { record: "all", background },
      );
      if (ws.alive(token)) ws.data = data;
    } finally {
      checking.delete(domain);
      if (ws.alive(token)) {
        ws.sidebar();
        paint();
      }
    }
  };
  // One domain at a time, quietly: a resolver that is slow or down is not the owner's problem to dismiss.
  const checkDue = async (stale) => {
    for (const entry of [...ws.data.mail.domains]) {
      if (!ws.alive(token)) return;
      if (!ws.data.mail.hostname || !dnsCheckDue(entry, Date.now(), stale)) continue;
      await check(entry.domain).catch(() => {});
    }
  };

  const remove = async (entry) => {
    const boxes = entry.mailboxCount || 0;
    const accepted = await ctx.confirm(
      uiText("Remove {0}?", entry.domain),
      boxes
        ? uiText("The {0} mailboxes for this domain will lose access and delivery. Existing message files stay on the host.", boxes)
        : uiText("The host will stop accepting mail for this domain immediately. No service reconfiguration is needed."),
      uiText("Remove domain"),
      boxes ? entry.domain : undefined,
    );
    if (!accepted) return;
    ws.data = await ctx.api.delete(
      `/api/mail/domains/${encodeURIComponent(entry.domain)}${boxes ? "?force=true" : ""}`,
    );
    open.delete(entry.domain);
    ws.sidebar();
    paint();
    ctx.toast(uiText("Removed {0}", entry.domain));
  };

  function item(entry) {
    const health = domainHealth(entry);
    const busy = checking.has(entry.domain);
    const lastChecked = DNS_KINDS.map((kind) => entry.dns?.[kind]?.checkedAt)
      .filter(Boolean)
      .sort()
      .pop();
    const details = h(
      "details",
      {
        class: "domain-item",
        "data-domain": entry.domain,
        open: open.has(entry.domain),
        ontoggle: (event) => {
          if (event.currentTarget.open) open.add(entry.domain);
          else open.delete(entry.domain);
        },
      },
      h(
        "summary",
        {},
        h(
          "span",
          { class: "domain-name" },
          h("strong", {}, entry.domain),
          h(
            "small",
            {},
            uiText("{0} mailboxes · added ", entry.mailboxCount || 0),
            when(entry.createdAt),
          ),
        ),
        h(
          "span",
          { class: "domain-dns" },
          ...DNS_KINDS.map((kind) => {
            const status = dnsStatus(entry.dns?.[kind]);
            return h(
              "span",
              { class: `dns-pill ${status.tone}`, title: `${kind.toUpperCase()}: ${status.label}` },
              kind.toUpperCase(),
            );
          }),
        ),
        busy ? badge(uiText("Checking DNS"), "pending") : badge(health.label, health.tone),
      ),
      h(
        "div",
        { class: "domain-body" },
        h(
          "p",
          { class: health.id === "ready" ? "notice" : "notice warning" },
          health.id === "ready"
            ? uiText("All DNS records verified. This domain is ready for mail delivery.")
            : uiText("This domain is active on the host. Publish the DNS records below for delivery and sender authentication. Checks run automatically."),
        ),
        dnsRecords(entry),
        h(
          "div",
          { class: "actions spread" },
          h(
            "small",
            {},
            lastChecked ? [uiText("Last DNS check "), when(lastChecked)] : uiText("DNS has never been checked"),
          ),
          h(
            "div",
            { class: "actions" },
            button(uiText("Check DNS now"), () => check(entry.domain, false), "small", {
              disabled: busy || !ws.data.mail.hostname,
            }),
            button(uiText("Remove domain"), () => remove(entry), "danger small"),
          ),
        ),
      ),
    );
    return details;
  }

  let painted = "";
  function paint() {
    const domains = ws.data.mail.domains;
    // DNS is re-checked in the background: rebuild the rows only when something changed.
    const signature = JSON.stringify([domains, [...checking], ws.data.mail.hostname]);
    if (signature === painted) return;
    painted = signature;
    count.textContent = `${domains.length} / ${ws.data.maxDomains} domains`;
    list.replaceChildren(
      ...(domains.length
        ? domains.map(item)
        : [
            empty(
              uiText("No domains"),
              uiText("Add your first domain above to create addresses for it."),
            ),
          ]),
    );
  }

  const full = () => ws.data.mail.domains.length >= ws.data.maxDomains;
  const addButton = submit(uiText("Add domain"));
  const addForm = form(
    async (values, el) => {
      const domain = values.domain.trim().toLowerCase();
      ws.data = await ctx.api.post("/api/mail/domains", { domain });
      el.reset();
      open.add(domain);
      addButton.disabled = full();
      ws.sidebar();
      paint();
      ctx.toast(uiText("Added {0}. It is active on the host.", domain));
      void check(domain).catch(() => {});
    },
    h(
      "div",
      { class: "inline-form" },
      field(uiText("Domain"), "domain", {
        required: true,
        placeholder: ws.data.suggestions?.domains?.[0] || "example.com",
        autocomplete: "off",
        spellcheck: false,
        inputMode: "url",
      }),
      addButton,
    ),
    h(
      "small",
      {},
      uiText("Domains are available immediately. DNS verification and reactivation are not required to create addresses."),
    ),
  );
  addButton.disabled = full();

  ws.main.replaceChildren(
    h(
      "section",
      { class: "panel" },
      h(
        "header",
        { class: "panel-head" },
        h(
          "div",
          {},
          h("h2", {}, uiText("Mail domains")),
          h("p", {}, uiText("Domains managed by this mail host. Each has its own DNS records.")),
        ),
        count,
      ),
      addForm,
      list,
    ),
  );
  paint();
  void checkDue(6 * 60 * 60 * 1000);
  let last = Date.now();
  ws.tick = () => {
    // Only records that are not verified yet are worth asking again this often.
    if (Date.now() - last < DNS_RECHECK_MS) return;
    last = Date.now();
    return checkDue(Number.POSITIVE_INFINITY);
  };
}

export function mailboxesView(ws) {
  const { ctx } = ws;
  const mail = ws.data.mail;
  const rows = h("div", { class: "mailbox-list" });

  const remove = async (mailbox) => {
    const address = `${mailbox.localPart}@${mailbox.domain}`;
    if (
      !(await ctx.confirm(
        uiText("Delete mailbox?"),
        uiText("{0} will lose sign-in and mail access. Existing message files stay on the host.", address),
        uiText("Delete mailbox"),
        address,
      ))
    )
      return;
    await ctx.api.delete(`/api/mail/mailboxes/${mailbox.id}`);
    await ws.refresh();
    mailboxesView(ws);
    ctx.toast(uiText("Removed {0}", address));
  };

  // Same policy and generator as creating a mailbox. The Portal keeps no password.
  const resetPassword = (mailbox) => {
    const address = `${mailbox.localPart}@${mailbox.domain}`;
    const d = ctx.dialog(uiText("Reset password · {0}", address));
    const next = field(uiText("New password"), "password", {
      type: "password",
      required: true,
      minLength: 12,
      autocomplete: "new-password",
      hint: uiText("Use at least 12 characters including uppercase, lowercase, a number and a symbol. Mail clients using the old password must sign in again."),
    });
    d.body.append(
      form(
        async (values) => {
          await ctx.api.post(`/api/mail/mailboxes/${mailbox.id}/password`, {
            password: values.password,
          });
          next.control.value = "";
          await d.close(true);
          ctx.toast(uiText("Password updated for {0}", address));
        },
        next,
        h(
          "div",
          { class: "actions spread" },
          mailboxPasswordGenerator(next),
          submit(uiText("Reset password")),
        ),
      ),
    );
    d.onClosed = () => {
      next.control.value = "";
    };
  };

  const editPolicy = (mailbox) => {
    const d = ctx.dialog(uiText("Mailbox policy · {0}@{1}", mailbox.localPart, mailbox.domain));
    d.body.append(form(
      async ({ policy }) => {
        await ctx.api.patch(`/api/mail/mailboxes/${mailbox.id}`, { sendEnabled: policy === "send" });
        await d.close(true);
        await ws.refresh();
        mailboxesView(ws);
        ctx.toast(uiText("Mailbox policy saved"));
      },
      field(uiText("Permissions"), "policy", {
        value: mailbox.sendEnabled === false ? "read" : "send",
        choices: [["read", uiText("Read only")], ["send", uiText("Read and send")]],
        hint: uiText("Read-only mode disables sending through Webmail and SMTP for this account."),
      }),
      submit(uiText("Save policy")),
    ));
  };

  rows.append(
    ...(mail.mailboxes.length
      ? mail.mailboxes.map((mailbox) => {
          const address = `${mailbox.localPart}@${mailbox.domain}`;
          return h(
            "div",
            { class: "list-row" },
            h(
              "div",
              {},
              h("strong", {}, address),
              h("small", {}, mailbox.displayName || uiText("No display name"), " · ", mailbox.sendEnabled === false ? uiText("Read only") : uiText("Read and send")),
            ),
            h(
              "div",
              { class: "actions" },
              link(uiText("Open Webmail ↗"), mailHref({ box: mailbox.id }), "btn small", { target: "_blank", rel: "noopener" }),
              button(uiText("Reset password"), () => resetPassword(mailbox), "small"),
              button(uiText("Mailbox policy"), () => editPolicy(mailbox), "small"),
              button(icon("copy"), () => copy(address), "icon", { "aria-label": uiText("Copy {0}", address), title: uiText("Copy address") }),
              button(icon("trash"), () => remove(mailbox), "icon", { "aria-label": uiText("Delete {0}", address), title: uiText("Delete mailbox") }),
            ),
          );
        })
      : [empty(uiText("No mailboxes yet"), uiText("Create your first mailbox using the form."))]),
  );

  const password = field(uiText("Password"), "password", {
    type: "password",
    required: true,
    minLength: 12,
    autocomplete: "new-password",
    hint: uiText("Use at least 12 characters. This password signs in to Webmail and mail clients."),
  });
  const create = mail.domains.length
    ? form(
        async (values, el) => {
          const result = await ctx.api.post("/api/mail/mailboxes", {
            localPart: values.localPart.trim(),
            domain: values.domain,
            displayName: values.displayName.trim(),
            password: values.password,
          });
          el.reset();
          password.control.type = "password";
          await ws.refresh();
          mailboxesView(ws);
          ctx.toast(uiText("Created {0}@{1}", result.mailbox.localPart, result.mailbox.domain));
        },
        h(
          "div",
          { class: "address-field" },
          field(uiText("Address"), "localPart", {
            required: true,
            placeholder: "hello",
            autocomplete: "off",
            spellcheck: false,
          }),
          h("span", { "aria-hidden": "true" }, "@"),
          field(uiText("Domain"), "domain", {
            choices: mail.domains.map((entry) => entry.domain),
            required: true,
          }),
        ),
        field(uiText("Display name"), "displayName", {
          placeholder: uiText("Name shown to recipients, such as Support Team"),
          maxLength: 100,
        }),
        password,
        h(
          "div",
          { class: "actions spread" },
          mailboxPasswordGenerator(password),
          submit(uiText("Create mailbox")),
        ),
      )
    : empty(
        uiText("Add a domain first"),
        uiText("Mailboxes require a domain managed by this host."),
        button(uiText("Go to domains"), () => ws.show({ view: "domains" }), "primary"),
      );

  ws.tick = null;
  ws.main.replaceChildren(
    h(
      "div",
      { class: "split" },
      panel(
        uiText("Mailboxes"),
        uiText("Manage each mailbox’s password and permissions."),
        link(uiText("Mailbox sign-in ↗"), "/webmail?account=1", "btn small", { target: "_blank", rel: "noopener" }),
        rows,
      ),
      panel(uiText("New mailbox"), uiText("New mailboxes can send and receive immediately."), create),
    ),
  );
}

const CHECK_TONE = { ok: "success", verified: "success", pending: "neutral" };

const REASON_LABEL = {
  delivered: uiText("Delivered"),
  "recipient-unknown": uiText("Recipient not found"),
  "mailbox-full": uiText("Recipient mailbox full"),
  policy: uiText("Rejected by policy"),
  spam: uiText("Classified as spam"),
  greylisted: uiText("Greylisted (retry requested)"),
  "rate-limited": uiText("Destination rate limit"),
  connection: uiText("Could not connect to destination"),
  dns: uiText("Destination MX / DNS not found"),
  tls: uiText("TLS error"),
  "message-too-large": uiText("Message too large"),
  expired: uiText("Queue timeout"),
  other: uiText("Other"),
};

export const reasonLabel = (category) => REASON_LABEL[category] || category;

export function queueAge(seconds) {
  if (seconds == null) return "—";
  if (seconds < 60) return uiText("{0} seconds", seconds);
  if (seconds < 3600) return uiText("{0} minutes", Math.round(seconds / 60));
  if (seconds < 172800) return uiText("{0} hours", Math.round(seconds / 3600));
  return uiText("{0} days", Math.round(seconds / 86400));
}

/** Counts only: no address ever reaches this card. */
function queueCard(ws, token) {
  const { ctx } = ws;
  const body = h("div", { class: "panel-body" }, h("p", { class: "muted" }, uiText("Reading queue…")));
  const load = async () => {
    let queue;
    try {
      queue = await ctx.api.get("/api/mail/queue", { force: true });
    } catch (error) {
      if (ws.alive(token))
        body.replaceChildren(h("p", { class: "muted" }, error.message || uiText("Could not read queue")));
      return;
    }
    if (!ws.alive(token)) return;
    body.replaceChildren(
      h(
        "dl",
        { class: "key-values" },
        h("dt", {}, uiText("Queued messages")),
        h("dd", {}, String(queue.total), queue.simulated && h("small", {}, " · simulated")),
        h("dt", {}, uiText("Deferred")),
        h("dd", {}, String(queue.byQueue?.deferred ?? 0)),
        h("dt", {}, uiText("Oldest message")),
        h("dd", {}, queueAge(queue.oldestAgeSeconds)),
        h("dt", {}, uiText("Reason for delay")),
        h(
          "dd",
          {},
          queue.deferralReasons?.length
            ? queue.deferralReasons.map((item) => badge(`${reasonLabel(item.category)} · ${item.count}`, "neutral"))
            : "—",
        ),
      ),
      queue.truncated && h("small", {}, uiText("Large queue. Counts are partial.")),
      h("div", { class: "actions" }, button(uiText("Refresh"), load, "small")),
    );
  };
  void load();
  return panel(uiText("Mail queue"), uiText("Counts of messages Postfix has yet to deliver."), body);
}

/**
 * Project SMTP: a login that may send only as one From address, written into the
 * project's environment as SMTP_HOST/PORT/USER/PASS/FROM. The password is shown once.
 */
function smtpCredentialsPanel(ws) {
  const { ctx } = ws;
  const mail = ws.data.mail;
  const credentials = mail.smtpCredentials || [];
  const projects = ws.data.projects || [];
  const projectName = (slug) => projects.find((item) => item.slug === slug)?.name || slug;
  const revoke = async (credential) => {
    if (
      !(await ctx.confirm(
        uiText("Revoke SMTP credential?"),
        uiText("{0} will lose permission to send as {1}. SMTP_* settings will be removed from the project environment on its next deployment.", projectName(credential.projectSlug), credential.from),
        uiText("Revoke credential"),
      ))
    )
      return;
    await ctx.api.delete(`/api/mail/smtp-credentials/${credential.id}`);
    await ws.refresh();
    serverView(ws);
    ctx.toast(uiText("SMTP credential revoked"));
  };
  const rows = credentials.length
    ? credentials.map((credential) =>
        h(
          "div",
          { class: "list-row" },
          h(
            "div",
            {},
            h("strong", {}, projectName(credential.projectSlug)),
            h(
              "small",
              {},
              uiText("Sends as "),
              h("code", {}, credential.from),
              " · login ",
              h("code", {}, credential.login),
              uiText(" · created "),
              when(credential.createdAt),
            ),
          ),
          h("div", { class: "actions" }, button(uiText("Revoke"), () => revoke(credential), "danger small")),
        ),
      )
    : [h("p", { class: "muted" }, uiText("No projects send mail through this host yet."))];
  const available = projects.filter((project) => !credentials.some((item) => item.projectSlug === project.slug));
  let create;
  if (mail.smtpBlocked) create = h("p", { class: "notice warning" }, mail.smtpBlocked);
  else if (!available.length || !mail.domains.length)
    create = h("p", { class: "muted" }, mail.domains.length ? uiText("All projects already have credentials.") : uiText("Add a domain first"));
  else
    create = form(
      async (values) => {
        const result = await ctx.api.post("/api/mail/smtp-credentials", {
          projectSlug: values.projectSlug,
          localPart: values.localPart.trim(),
          domain: values.domain,
        });
        secretReveal(
          uiText("SMTP for {0} — copy now", projectName(result.credential.projectSlug)),
          [
            `SMTP_HOST=${result.settings.host}`,
            `SMTP_PORT=${result.settings.port}`,
            `SMTP_USER=${result.settings.user}`,
            `SMTP_PASS=${result.password}`,
            `SMTP_FROM=${result.settings.from}`,
          ].join("\n"),
        );
        await ws.refresh();
        serverView(ws);
        ctx.toast(uiText("SMTP_* settings saved to the project environment. They take effect on the next deployment."));
      },
      field(uiText("Project"), "projectSlug", {
        choices: available.map((project) => [project.slug, project.name || project.slug]),
        required: true,
      }),
      h(
        "div",
        { class: "address-field" },
        field(uiText("From address"), "localPart", {
          required: true,
          placeholder: "noreply",
          autocomplete: "off",
          spellcheck: false,
        }),
        h("span", { "aria-hidden": "true" }, "@"),
        field(uiText("Domain"), "domain", {
          choices: mail.domains.map((entry) => entry.domain),
          required: true,
        }),
      ),
      h(
        "small",
        {},
        uiText("This credential can only send as this address on port 587. It has no inbox and shares the mailbox rate limits."),
      ),
      h("div", { class: "actions" }, submit(uiText("Create credential"))),
    );
  return panel(
    uiText("Project SMTP"),
    uiText("Allow a project to send mail through this host. Connection settings are encrypted in the project environment."),
    h("div", { class: "panel-body stack" }, h("div", { class: "mailbox-list" }, ...rows), create),
  );
}

export function serverView(ws) {
  const { ctx } = ws;
  const token = ws.token;
  const mail = ws.data.mail;
  const limits = ws.data.submissionLimits;
  const allowed = (port) =>
    mail.readiness?.inbound?.ports?.some(
      (item) => Number(item.port) === port && item.status === "allowed",
    );
  const clientSettings = [
    allowed(993) && [uiText("IMAP (receive)"), uiText("{0} · port 993 · SSL/TLS", mail.hostname)],
    allowed(587) && [uiText("SMTP (send)"), uiText("{0} · port 587 · STARTTLS", mail.hostname)],
  ].filter(Boolean);
  const apply = async () => {
    if (
      !(await ctx.confirm(
        uiText("Reapply mail configuration?"),
        uiText("Use this after changing the hostname, delivery method or port policy. This rewrites configuration and restarts Postfix, Dovecot and OpenDKIM. Domain changes apply automatically."),
        uiText("Apply"),
      ))
    )
      return;
    ws.data = await ctx.api.post("/api/mail/configure", { confirm: true });
    serverView(ws);
    ctx.toast(uiText("Mail service configured"));
  };
  const recheck = async () => {
    await ctx.api.post("/api/mail/readiness-check");
    await ws.refresh();
    serverView(ws);
    ctx.toast(uiText("Connectivity checked"));
  };
  const state = (record) =>
    badge(record?.status || "pending", CHECK_TONE[record?.status] || "warn");

  ws.tick = null;
  ws.main.replaceChildren(
    h(
      "div",
      { class: "stack" },
      panel(
        uiText("Mail server"),
        uiText("SMTP server identity and outgoing delivery method"),
        h(
          "dl",
          { class: "panel-body key-values" },
          h("dt", {}, uiText("Mail hostname")),
          h("dd", {}, h("code", {}, mail.hostname), " ", state(mail.hostnameCheck)),
          h("dt", {}, uiText("Delivery")),
          h("dd", {}, deliveryLabel(mail.outboundMode)),
          mail.outboundMode === "direct" && h("dt", {}, "PTR / rDNS"),
          mail.outboundMode === "direct" &&
            h("dd", {}, state(mail.ptr), mail.ptr?.detail && h("small", {}, " ", mail.ptr.detail)),
          mail.relay && h("dt", {}, "Relay"),
          mail.relay && h("dd", {}, h("code", {}, `${mail.relay.host}:${mail.relay.port}`)),
          h("dt", {}, uiText("Configured")),
          h(
            "dd",
            {},
            when(mail.configure?.at),
            mail.configure?.detail && h("small", {}, " · ", mail.configure.detail),
          ),
        ),
        mail.configure &&
          !mail.configCurrent &&
          h(
            "p",
            { class: "panel-body notice warning" },
            uiText("This host uses an older configuration. Apply it again to enable submission limits, sender checks and Project SMTP."),
          ),
        h(
          "div",
          { class: "panel-body actions" },
          link(uiText("Open setup steps"), "/mail/setup", "btn"),
          button(uiText("Apply configuration again"), apply),
        ),
      ),
      panel(
        uiText("Mail client settings"),
        uiText("Sign in with the full email address and mailbox password."),
        clientSettings.length
          ? h(
              "dl",
              { class: "panel-body key-values" },
              ...clientSettings.flatMap(([name, value]) => [
                h("dt", {}, name),
                h("dd", {}, h("code", {}, value)),
              ]),
              allowed(587) && limits && h("dt", {}, uiText("Submission limits")),
              allowed(587) &&
                limits &&
                h(
                  "dd",
                  {},
                  uiText("Per IP per minute: {0} messages, {1} recipients and {2} connections. Up to {3} recipients per message.", limits.messageRate, limits.recipientRate, limits.connectionRate, limits.recipientsPerMessage),
                ),
            )
          : h(
              "p",
              { class: "panel-body muted" },
              uiText("The host firewall allows no inbound mail ports. Use this interface, or allow ports 993 and 587 in UFW and reapply configuration for mail clients."),
            ),
      ),
      panel(
        uiText("Connectivity"),
        uiText("Latest port checks used to select active services"),
        h("div", { class: "panel-body stack" }, portReadout(mail.readiness), button(uiText("Check again"), recheck)),
      ),
      mail.configure && queueCard(ws, token),
      mail.configure && smtpCredentialsPanel(ws),
    ),
  );
}
