import { language, uiText } from "../core/i18n.js";
import {
  h,
  icon,
  link,
  button,
  submit,
  field,
  form,
  badge,
  empty,
  table,
  copy,
  when,
} from "../core/dom.js";
import {
  MAX_DOMAINS,
  domainDnsRecords,
  domainDnsStatus,
  domainProxyStatus,
  domainReadiness,
  domainDetail,
  domainTls,
  domainError,
  needsCleanup,
} from "../core/domains.js";
const tones = { ready: "success", needs: "danger", muted: "neutral" };
// The domains of one application. Statuses are read when the pane opens and
// again after every change; while one operation runs, every control waits.
export async function domainsPane(ctx, initial, root, { reload, isOpen }) {
  const base = "/api/projects/" + encodeURIComponent(initial.slug);
  const s = {
    project: initial,
    hosts: [...(initial.domains?.hosts || [])],
    checks: { ...initial.domains?.verification },
    edges: {},
    expanded: new Map(),
    busy: false,
    target: "",
    refreshing: false,
    notice: "",
  };
  const alive = () => isOpen();
  const working = () => Boolean(s.busy || s.refreshing);
  const count = h("span", { class: "collection-count" });
  const refreshButton = button(
    [icon("refresh"), uiText("Refresh")],
    () => refreshStatuses(),
    "small",
  );
  const verifyAll = button(
    uiText("Verify all"),
    () => mutate("domains/verify", {}, { action: "verify" }),
    "small",
  );
  const notice = h("p", { class: "notice", hidden: true });
  const retry = button(
    uiText("Try removing the pending domain again"),
    () =>
      mutate("domains", { domains: s.hosts }, { action: "remove", hostname: "" }),
    "small",
  );
  const hostname = field(uiText("Domain"), "hostname", {
    required: true,
    placeholder: "app.example.com",
    autocomplete: "off",
  });
  const addForm = form(
    async (values) => {
      const name = values.hostname.trim().toLowerCase().replace(/\.$/, "");
      if (!name) throw new Error(uiText("Enter a domain"));
      if (s.hosts.includes(name))
        throw new Error(uiText("This domain is already in the project. Select Verify on its row."));
      if (s.hosts.length >= MAX_DOMAINS)
        throw new Error(uiText("You can add up to {0} domains.", MAX_DOMAINS));
      await mutate(
        "domains",
        { domains: [...s.hosts, name], sync: false },
        { action: "add", hostname: name },
      );
      hostname.control.value = "";
    },
    h("div", { class: "inline-form" }, hostname, submit(uiText("Add domain"))),
  );
  const list = h("div", { class: "stack" });
  root.append(
    h(
      "p",
      { class: "muted" },
      uiText("Add a domain, set DNS at your provider, then verify to enable Nginx and TLS. Refresh checks the current status."),
    ),
    h(
      "div",
      { class: "actions spread" },
      count,
      h("div", { class: "actions" }, refreshButton, verifyAll),
    ),
    notice,
    addForm,
    list,
  );
  function paint() {
    const locked = working();
    for (const control of [refreshButton, verifyAll, retry])
      control.disabled = locked;
    verifyAll.disabled ||= !s.hosts.length;
    hostname.control.disabled = locked || s.hosts.length >= MAX_DOMAINS;
    const add = addForm.querySelector("button[type=submit]");
    add.disabled = locked || s.hosts.length >= MAX_DOMAINS;
    addForm.setAttribute("aria-busy", String(locked));
    count.textContent = uiText("{0}/{1} domains", s.hosts.length, MAX_DOMAINS);
    const failed = s.project.domains?.syncError;
    notice.hidden = !(failed || s.notice);
    notice.className = failed ? "notice danger" : "notice";
    notice.setAttribute("role", failed ? "alert" : "status");
    notice.replaceChildren(
      failed || s.notice,
      needsCleanup(s.project.domains) && h("div", { class: "actions" }, retry),
    );
    list.replaceChildren(
      ...(s.hosts.length
        ? s.hosts.map(card)
        : [
            empty(
              uiText("No domains"),
              uiText("Deploy the web app on its port and add a domain later."),
            ),
          ]),
    );
  }
  function card(host) {
    const dns = s.checks[host];
    const edge = s.edges[host];
    const readiness = domainReadiness(dns, edge);
    const syncError = s.project.domains?.errorsByHost ? s.project.domains.errorsByHost[host] : s.project.domains?.syncError;
    if (syncError && !edge?.passed && ["ok", "proxied"].includes(dns?.status)) {
      readiness.label = uiText("Configuration Error");
      readiness.variant = "needs";
    }
    const verifying = s.busy === "verify" && (!s.target || s.target === host);
    const tls = domainTls(edge);
    const records = domainDnsRecords(host, dns);
    const disclosure = h("details", { class: "disclosure" });
    disclosure.open = s.expanded.has(host)
      ? s.expanded.get(host)
      : readiness.variant !== "ready";
    // Remember only what the user opened or closed, not what a repaint set.
    const summary = h("summary", {}, uiText("DNS configuration and details"));
    summary.addEventListener("click", () =>
      s.expanded.set(host, !disclosure.open),
    );
    disclosure.append(
      summary,
      h(
        "div",
        { class: "disclosure-body" },
        h("p", { class: "muted" }, domainDetail(dns)),
        records.length
          ? table(
              [uiText("Type"), uiText("Name"), uiText("Value"), ""],
              records.map((record) => [
                h("code", {}, record.type + (record.optional ? uiText(" (optional)") : "")),
                h("code", {}, record.name),
                h("code", {}, record.value),
                button(
                  uiText("Copy"),
                  () => copy(record.value),
                  "small",
                  { "aria-label": uiText("Copy {0} {1}", record.type, record.value) },
                ),
              ]),
              uiText("DNS records {0}", host),
            )
          : h(
              "p",
              { class: "muted" },
              dns?.status === "checking" || !dns
                ? uiText("Reading host IP…")
                : uiText("Public host IP unavailable. Check the host IP settings and refresh."),
            ),
        records.length > 0 &&
          h(
            "small",
            {},
            uiText("Set the A record to the host IP. Add AAAA if the origin supports IPv6. Enter the full hostname or the short name your DNS provider requires."),
          ),
        dns?.resolved?.length > 0 &&
          h("small", { class: "mono" }, uiText("DNS answers: {0}", dns.resolved.join(", "))),
        h(
          "small",
          {},
          uiText("Cloudflare proxy status comes from public DNS. The TLS check verifies the origin certificate separately from the CDN certificate visitors see."),
        ),
        edge?.checks?.length > 0 &&
          h(
            "ul",
            { class: "edge-checks", "aria-label": `Nginx / TLS ${host}` },
            ...edge.checks.map((item) =>
              h(
                "li",
                { class: item.ok ? "ok" : "fail" },
                h("b", {}, item.ok ? uiText("Passed") : uiText("Failed")),
                h("span", {}, item.detail),
              ),
            ),
          ),
      ),
    );
    return h(
      "article",
      { class: "panel domain-card" },
      h(
        "header",
        { class: "panel-head" },
        h(
          "div",
          {},
          h(
            "h2",
            {},
            link(host, `https://${host}`, "", {
              target: "_blank",
              rel: "noopener noreferrer",
            }),
          ),
          edge?.tls?.expiresAt &&
            h(
              "p",
              {},
              uiText("Origin certificate expires {0}", new Date(edge.tls.expiresAt).toLocaleDateString(language)),
            ),
        ),
        h(
          "div",
          { class: "actions" },
          badge(
            verifying ? uiText("Checking DNS, TLS & Nginx…") : readiness.label,
            verifying ? "pending" : tones[readiness.variant],
          ),
          button(
            uiText("Issue TLS & verify"),
            () => mutate("domains/verify", { hostname: host }, { action: "verify", hostname: host }),
            "small",
            { disabled: working() },
          ),
          button(uiText("Delete"), () => remove(host), "danger small", {
            disabled: working(),
          }),
        ),
      ),
      h(
        "div",
        { class: "panel-body chips" },
        badge(
          domainDnsStatus(dns),
          ["ok", "proxied"].includes(dns?.status) ? "success" : "neutral",
        ),
        badge(domainProxyStatus(dns), "neutral"),
        badge(tls.text, tls.ready ? "success" : "neutral"),
      ),
      disclosure,
    );
  }
  async function refreshStatuses(hosts = s.hosts) {
    if (working() || !hosts.length) return;
    s.refreshing = true;
    for (const name of hosts) {
      s.checks[name] = { status: "checking" };
      s.edges[name] = { status: "checking" };
    }
    paint();
    try {
      await Promise.all(
        hosts.map(async (name) => {
          const [dns, edge] = await Promise.all([
            ctx.api
              .post(`${base}/domains/check`, { hostname: name })
              .catch((error) => ({ status: "error", detail: error.message })),
            ctx.api.post(`${base}/edge/check`, { hostname: name }).catch((error) => ({
              status: "error",
              checks: [{ id: "host", ok: false, detail: error.message }],
            })),
          ]);
          if (!alive()) return;
          s.checks[name] = dns;
          s.edges[name] = edge;
          paint();
        }),
      );
    } finally {
      s.refreshing = false;
      if (alive()) paint();
    }
  }
  async function mutate(operation, body, { action, hostname: target } = {}) {
    if (working()) return;
    s.busy = action;
    s.target = target;
    s.notice = "";
    paint();
    try {
      const result = await ctx.api.post(`${base}/${operation}`, body);
      if (!alive()) return;
      if (result.project) {
        s.project = result.project;
        s.hosts = [...result.project.domains.hosts];
      }
      s.notice = result.domainSync?.detail || "";
      if (action === "add") s.expanded.set(target, true);
      if (result.checks) Object.assign(s.checks, result.checks);
      ctx.toast(
        result.domainSync?.detail || uiText("Domain saved"),
        result.domainSync?.status === "failed",
      );
    } catch (error) {
      throw domainError(error);
    } finally {
      s.busy = false;
      if (alive()) paint();
    }
    if (!alive()) return;
    document.dispatchEvent(new CustomEvent("strckro:projects-changed"));
    await refreshStatuses();
    try {
      s.project = (await reload()) || s.project;
    } catch {
      ctx.toast(uiText("Could not reload projects. Refresh to check the list."), true);
    }
    if (alive()) paint();
  }
  async function remove(name) {
    if (working()) return;
    if (
      !(await ctx.confirm(
        uiText("Remove domain"),
        uiText("Remove {0} from the project and Nginx? The app will keep running on its current port.", name),
        uiText("Delete"),
      ))
    )
      return;
    if (!alive()) return;
    await mutate(
      "domains",
      { domains: s.hosts.filter((host) => host !== name) },
      { action: "remove", hostname: name },
    );
  }
  paint();
  void refreshStatuses();
}
