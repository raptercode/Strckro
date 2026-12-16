import { uiText } from "../core/i18n.js";
import {
  h,
  link,
  icon,
  button,
  submit,
  field,
  form,
  check,
  heading,
  panel,
  empty,
  table,
  badge,
  bytes,
  copy,
} from "../core/dom.js";
const toolPurpose = {
  "nginx": "Reverse proxy for traffic to your domains",
  "certbot": "Issue and renew Let’s Encrypt certificates",
  "git": "Clone and pull source code",
  "pnpm": "Optional Node.js package manager. Install before deploying projects that use pnpm.",
  "docker": "Run Docker workloads",
  "go": "Install the Go toolchain to create Go projects",
  "python": "Install Python and venv to create Python projects",
  "php": "Install PHP and Composer to create PHP projects",
  "mail": "Send and receive mail for your domains. Enable Mail Beta in setup."
};

export async function mount(ctx) {
  if (ctx.route.id === "setup") return setup(ctx);
  if (ctx.route.id === "console") return consolePage(ctx);
  return databases(ctx);
}
async function setup(ctx) {
  ctx.root.replaceChildren(
    heading(
      uiText("Host & runtimes"),
      uiText("Host tools, Git identity and infrastructure readiness."),
    ),
  );
  const [doctor, git] = await Promise.all([
    ctx.api.get("/api/doctor"),
    ctx.api.get("/api/git-config"),
  ]);
  if (!ctx.active()) return;
  const tools = panel(
    uiText("Runtime inventory"),
    uiText("Installs run through the restricted helper and are recorded in Activity."),
  );
  tools.append(
    table(
      [uiText("Tool"), uiText("Purpose"), uiText("Version"), uiText("Status"), ""],
      (doctor.tools || []).map((t) => [
        h("strong", {}, t.label),
        h("small", {}, uiText(toolPurpose[t.id] || t.purpose)),
        h("code", {}, t.version || "—"),
        badge(
          t.status === "Installed" ? uiText("Ready") : uiText("Not installed"),
          t.status === "Installed" ? "success" : "neutral",
        ),
        t.status !== "Installed" && t.installable !== false
          ? t.id === "mail"
            ? link(uiText("Mail setup (Beta)"), "/mail/setup", "btn small")
            : button(
                uiText("Install"),
                async () => {
                  if (
                    !(await ctx.confirm(
                      uiText("Install ") + t.label + "?",
                      uiText(toolPurpose[t.id] || t.purpose) + uiText(" The packages on this host will change."),
                      uiText("Install"),
                    ))
                  )
                    return;
                  const result = await ctx.api.post(
                    "/api/tools/" + encodeURIComponent(t.id) + "/install",
                    { confirm: true },
                  );
                  ctx.toast(result.detail || uiText("Installed successfully"));
                  await ctx.reload();
                },
                "primary small",
              )
          : h("span"),
      ]),
      uiText("Host runtimes"),
    ),
  );
  const identity = panel(
    uiText("Git identity"),
    uiText("Author name and email for commits made on your behalf."),
  );
  identity.append(
    form(
      async (v) => {
        await ctx.api.post("/api/git-config", v);
        ctx.toast(uiText("Git identity saved"));
      },
      field(uiText("Name"), "name", {
        value: git.identity?.name || "",
        required: true,
        maxLength: 100,
      }),
      field(uiText("Email"), "email", {
        type: "email",
        value: git.identity?.email || "",
        required: true,
        maxLength: 254,
      }),
      submit(uiText("Save Git identity")),
    ),
  );
  const ready = panel(
    uiText("Mail connectivity"),
    uiText("Check outbound SMTP and inbound port policy before setting up mail."),
  );
  const report = h("div");
  ready.append(
    h(
      "div",
      { class: "panel-body stack" },
      button(uiText("Check mail readiness"), async () => {
        const result = await ctx.api.post("/api/mail/readiness-check");
        report.replaceChildren(
          h("pre", { class: "code" }, JSON.stringify(result, null, 2)),
        );
      }),
      report,
      link(uiText("Open mail setup →"), "/mail/setup", "btn ghost"),
    ),
  );
  ctx.root.append(
    h(
      "div",
      { class: "stack" },
      tools,
      h("div", { class: "split equal" }, identity, ready),
    ),
  );
}
// Starting points per provider. `browse` turns a row of the result into the
// next statement, so a table list becomes a way into the data.
const sqlName = (quote, ...parts) =>
  parts.map((part) => quote + String(part).replaceAll(quote, quote + quote) + quote).join(".");
const consoleTemplates = {
  postgresql: [
    {
      label: "List tables",
      statement:
        "SELECT table_schema, table_name\nFROM information_schema.tables\nWHERE table_schema NOT IN ('pg_catalog', 'information_schema')\nORDER BY 1, 2",
      browse: (row) => `SELECT * FROM ${sqlName('"', row[0], row[1])} LIMIT 50`,
    },
    {
      label: "Table sizes",
      statement:
        "SELECT relname AS table_name, n_live_tup AS estimated_rows\nFROM pg_stat_user_tables\nORDER BY n_live_tup DESC",
    },
    {
      label: "Running queries",
      statement:
        "SELECT pid, state, now() - query_start AS running_for, left(query, 80) AS query\nFROM pg_stat_activity\nWHERE state <> 'idle'",
    },
  ],
  mysql: [
    {
      label: "List tables",
      statement: "SHOW TABLES",
      browse: (row) => `SELECT * FROM ${sqlName("`", row[0])} LIMIT 50`,
    },
    {
      label: "Table sizes",
      statement:
        "SELECT table_name, table_rows AS estimated_rows\nFROM information_schema.tables\nWHERE table_schema = DATABASE()\nORDER BY table_rows DESC",
    },
    { label: "Running queries", statement: "SHOW PROCESSLIST" },
  ],
  mongodb: [
    {
      label: "List collections",
      statement: '{"listCollections":1,"nameOnly":true}',
      browse: (row) => {
        try {
          const name = JSON.parse(row[0]).name;
          return name ? JSON.stringify({ find: name, limit: 50 }) : null;
        } catch {
          return null;
        }
      },
    },
    { label: "Database stats", statement: '{"dbStats":1}' },
  ],
  redis: [
    { label: "Scan keys", statement: "SCAN 0 COUNT 50" },
    { label: "Key count", statement: "DBSIZE" },
    { label: "Server info", statement: "INFO server" },
  ],
};
// Statements can hold secrets, so recent ones live only in this tab's memory.
const recentStatements = new Map();
const csvCell = (cell) => {
  const text = cell == null ? "" : String(cell);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const accessBadge = (access) =>
  access?.write
    ? badge(uiText("Read and write"), "pending")
    : badge(uiText("Read only"), "success");
const sharedWith = (c) =>
  c.organizationName
    ? uiText("Organization: {0}", c.organizationName)
    : uiText("Masters only");

async function databases(ctx) {
  const master = ctx.master();
  ctx.root.replaceChildren(
    heading(
      uiText("Databases"),
      master
        ? uiText("Manage connections and open the console to read or edit data.")
        : uiText("Open the console of a database your organization shares with you."),
      master && button([icon("plus"), uiText("Add connection")], () => editor(ctx), "primary"),
    ),
  );
  const data = await ctx.api.get("/api/databases");
  if (!ctx.active()) return;
  const connections = data.connections || [];
  if (!connections.length) {
    ctx.root.append(
      panel(
        uiText("Connections"),
        uiText("PostgreSQL, MySQL, MongoDB and Redis"),
        master
          ? empty(
              uiText("No database connections yet"),
              uiText("Add a connection. Its password is encrypted before saving."),
              button(uiText("Add connection"), () => editor(ctx), "primary"),
            )
          : empty(
              uiText("No databases shared with you"),
              uiText("A Master shares a connection with an organization and grants you database read or write there."),
            ),
      ),
    );
    return;
  }
  const grid = table(
    [uiText("Connection"), uiText("Provider"), uiText("Endpoint"), uiText("Access"), uiText("Last check"), ""],
    connections.map((c) => [
      h(
        "div",
        {},
        link(c.name, `/databases/${c.id}/console`, "app-name"),
        h("small", {}, c.database || uiText("Default database")),
      ),
      h("code", {}, c.provider),
      h(
        "div",
        {},
        h("code", {}, c.host + ":" + c.port),
        h("small", {}, c.tls ? uiText("TLS enabled") : uiText("TLS disabled")),
      ),
      h("div", {}, accessBadge(c.access), h("small", {}, sharedWith(c))),
      badge(
        c.lastStatus === "reachable"
          ? uiText("Reachable")
          : c.lastStatus === "unreachable"
            ? uiText("Unreachable")
            : uiText("Not checked"),
        c.lastStatus === "reachable" ? "success" : c.lastStatus === "unreachable" ? "danger" : "neutral",
      ),
      h(
        "div",
        { class: "actions" },
        link(uiText("Console"), `/databases/${c.id}/console`, "btn primary small"),
        master && button(uiText("Edit"), () => editor(ctx, c), "small"),
        master &&
          button(
            uiText("Test"),
            async () => {
              const r = await ctx.api.post("/api/databases/" + c.id + "/check");
              ctx.toast(r.result?.detail || r.detail || uiText("Connection checked"));
              await ctx.reload();
            },
            "small",
          ),
        master && button(uiText("Share"), () => shareDialog(ctx, c), "small"),
        master &&
          button(
            uiText("Delete"),
            async () => {
              if (
                await ctx.confirm(
                  uiText("Delete connection?"),
                  uiText("Remove the connection settings for {0}? The database will be preserved.", c.name),
                  uiText("Delete"),
                )
              ) {
                await ctx.api.delete("/api/databases/" + c.id);
                await ctx.reload();
              }
            },
            "danger small",
          ),
      ),
    ]),
  );
  grid.classList.add("mobile-cards");
  ctx.root.append(h("div", { class: "panel" }, grid));
  if (master)
    ctx.root.append(
      h(
        "p",
        { class: "db-access-note" },
        uiText("Share a connection with an organization, then grant its members “database read” or “database write” under Team & organizations. Read access cannot change data."),
        " ",
        link(uiText("Team & organizations"), "/members"),
      ),
    );
}
const organizationChoices = (ctx) => [
  ["", uiText("Masters only")],
  ...(ctx.state.access?.organizations || []).map((o) => [o.id, o.name]),
];
function shareDialog(ctx, c) {
  const d = ctx.dialog(uiText("Share {0}", c.name));
  d.body.append(
    form(
      async (v) => {
        await ctx.api.patch("/api/databases/" + c.id, { organizationId: v.organizationId || null });
        await d.close(true);
        ctx.toast(uiText("Access updated"));
        await ctx.reload();
      },
      field(uiText("Organization"), "organizationId", {
        choices: organizationChoices(ctx),
        value: c.organizationId || "",
        hint: uiText("Members of this organization with database read or write can open the console. Masters always can."),
      }),
      h("div", { class: "form-actions" }, submit(uiText("Save access"))),
    ),
  );
}
function editor(ctx, connection) {
  const d = ctx.dialog(connection ? uiText("Edit database connection") : uiText("Add database connection"));
  const provider = field(uiText("Provider"), "provider", {
    choices: ["postgresql", "mysql", "mongodb", "redis"],
    value: connection?.provider ?? "postgresql",
  });
  const port = field(uiText("Port"), "port", {
    type: "number",
    min: 1,
    max: 65535,
    value: connection?.port ?? 5432,
    required: true,
  });
  provider.control.onchange = () => {
    port.control.value = {
      postgresql: 5432,
      mysql: 3306,
      mongodb: 27017,
      redis: 6379,
    }[provider.control.value];
  };
  const password = field(uiText("Password"), "password", {
    type: "password",
    autocomplete: "new-password",
    hint: connection?.hasPassword ? uiText("Leave blank to keep the saved password.") : "",
  });
  const f = form(
    async (v, f) => {
      const { password: newPassword, removePassword, organizationId, ...fields } = v;
      const settings = { ...fields, port: Number(v.port), tls: f.elements.tls.checked };
      if (connection) {
        if (removePassword || newPassword) settings.password = removePassword ? "" : newPassword;
        await ctx.api.patch("/api/databases/" + connection.id, settings);
      } else {
        await ctx.api.post("/api/databases", { ...settings, password: newPassword, organizationId: organizationId || null });
      }
      password.control.value = "";
      await d.close(true);
      ctx.toast(uiText("Connection saved"));
      await ctx.reload();
    },
    field(uiText("Connection name"), "name", {
      required: true,
      pattern: "[a-z][a-z0-9-]{0,79}",
      placeholder: "app-postgres",
      value: connection?.name ?? "",
    }),
    h("div", { class: "form-columns" }, provider, port),
    field(uiText("Host"), "host", { value: connection?.host ?? "127.0.0.1", required: true }),
    h(
      "div",
      { class: "form-columns" },
      field(uiText("Database"), "database", { value: connection?.database ?? "" }),
      field(uiText("Username"), "username", { value: connection?.username ?? "", autocomplete: "off" }),
    ),
    password,
    connection?.hasPassword && check(uiText("Remove saved password"), "removePassword"),
    check(uiText("Connect with TLS"), "tls", connection?.tls ?? false, uiText("With TLS off, the connection is unencrypted.")),
    !connection && field(uiText("Organization"), "organizationId", {
      choices: organizationChoices(ctx),
      hint: uiText("Members of this organization with database read or write can open the console. Masters always can."),
    }),
    h("div", { class: "form-actions" }, submit(uiText("Save connection"))),
  );
  d.body.append(f);
  d.onClosed = () => {
    password.control.value = "";
  };
}
async function consolePage(ctx) {
  const data = await ctx.api.get("/api/databases");
  if (!ctx.active()) return;
  const c = (data.connections || []).find((c) => c.id === ctx.route.slug);
  if (!c) {
    ctx.root.replaceChildren(
      empty(
        uiText("Connection not found"),
        uiText("It may have been deleted or you may lack access."),
        link(uiText("Databases"), "/databases", "btn primary"),
      ),
    );
    return;
  }
  const canWrite = !!c.access?.write;
  const sql = c.provider === "postgresql" || c.provider === "mysql";
  const driver = data.drivers?.[c.provider];
  const driverMissing = !!driver && !driver.installed;

  // ── Result ──
  const resultRoot = panel(uiText("Query result"), uiText("No queries run yet"));
  const resultCopy = resultRoot.querySelector("header p");
  const resultActions = h("div", { class: "actions" });
  resultRoot.querySelector("header").append(resultActions);
  const results = h(
    "div",
    { class: "panel-body" },
    empty(uiText("Ready when you are."), uiText("Results are limited to 200 rows.")),
  );
  resultRoot.append(results);

  // ── Editor ──
  const query = field(uiText("Statement"), "statement", {
    type: "textarea",
    rows: 9,
    required: true,
    spellcheck: false,
    placeholder:
      c.provider === "redis"
        ? uiText("GET example")
        : c.provider === "mongodb"
          ? '{"find":"collection","limit":20}'
          : "SELECT * FROM table_name LIMIT 20",
  });
  query.control.classList.add("code");
  const verdictBadge = h("span", {});
  const verdictText = h("span", {});
  const verdictLine = h(
    "p",
    { class: "db-verdict", role: "status", "aria-live": "polite" },
    verdictBadge,
    verdictText,
  );
  const run = submit(uiText("Run query"));
  let verdict = null;
  let checkSequence = 0;
  let checkTimer = null;

  const showVerdict = (v) => {
    verdict = v;
    const kind = v?.kind || "empty";
    verdictLine.dataset.kind = kind === "write" && !v.allowed ? "blocked" : kind;
    const label = (text) => (v.keyword && v.keyword !== ";" ? `${text} · ${v.keyword}` : text);
    run.classList.toggle("danger", kind === "write");
    run.classList.toggle("primary", kind !== "write");
    run.textContent = kind === "write" ? uiText("Run write command") : uiText("Run query");
    run.disabled = driverMissing || (kind === "write" && !v.allowed);
    if (kind === "read") {
      verdictBadge.replaceChildren(badge(label(uiText("Read only")), "success"));
      verdictText.textContent = sql
        ? uiText("Cannot change data: it runs in a read-only transaction.")
        : uiText("Cannot change data.");
    } else if (kind === "write") {
      verdictBadge.replaceChildren(badge(label(uiText("Write")), v.allowed ? "pending" : "danger"));
      verdictText.textContent = !v.allowed
        ? uiText("Your access to this database is read-only, so this cannot run. Ask a Master for database write.")
        : v.keyword === ";"
          ? uiText("More than one statement, or a “;” inside the text, always counts as a write. You will confirm before it runs.")
          : uiText("Changes data. You will confirm before it runs.");
    } else if (kind === "invalid") {
      verdictBadge.replaceChildren(badge(uiText("Not valid"), "danger"));
      verdictText.textContent = uiText('MongoDB expects a JSON command, e.g. {"find":"users","limit":10}.');
    } else {
      verdictBadge.replaceChildren(badge(uiText("Not checked"), "neutral"));
      verdictText.textContent = canWrite
        ? uiText("Each statement is checked as you type: read or write.")
        : uiText("Each statement is checked as you type. You can run reads only.");
    }
  };
  // The server decides; the console only shows its answer.
  const checkNow = async () => {
    clearTimeout(checkTimer);
    const statement = query.control.value.trim();
    const sequence = ++checkSequence;
    if (!statement) {
      showVerdict(null);
      return null;
    }
    const v = await ctx.api.post("/api/databases/" + c.id + "/classify", { statement });
    if (sequence === checkSequence && ctx.active()) showVerdict(v);
    return v;
  };
  const checkSoon = () => {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => checkNow().catch(() => {}), 250);
  };
  query.control.oninput = checkSoon;

  // ── Recent ──
  const recent = recentStatements.get(c.id) || [];
  recentStatements.set(c.id, recent);
  const recentRow = h("div", { class: "db-quick", hidden: true });
  const useStatement = (statement) => {
    query.control.value = statement;
    query.control.focus();
    return checkNow();
  };
  const renderRecent = () => {
    recentRow.hidden = !recent.length;
    recentRow.replaceChildren(
      h("span", { class: "db-quick-label" }, uiText("Recent")),
      ...recent.map((item) =>
        button(
          [badge(item.mode === "write" ? uiText("Write") : uiText("Read"), item.mode === "write" ? "pending" : "success"), h("code", {}, item.statement.replace(/\s+/g, " ").slice(0, 60))],
          () => useStatement(item.statement),
          "small db-recent",
          { title: item.statement },
        ),
      ),
    );
  };

  const renderResult = (result, mode, browse) => {
    const columns = result.columns || [];
    const rows = result.rows || [];
    resultCopy.textContent = [
      mode === "write" ? uiText("Write") : uiText("Read"),
      uiText("{0} rows", result.rowCount || 0),
      `${result.durationMs || 0} ms`,
      result.truncated && uiText("first 200 rows"),
    ]
      .filter(Boolean)
      .join(" · ");
    resultActions.replaceChildren(
      rows.length
        ? button(
            uiText("Copy as CSV"),
            () => copy([columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\n")),
            "small",
          )
        : "",
    );
    results.replaceChildren(
      rows.length
        ? table(
            browse ? [...columns, ""] : columns,
            rows.map((row) => {
              const cells = row.map((cell) => h("code", {}, cell == null ? "NULL" : String(cell)));
              const next = browse && browse(row);
              return browse ? [...cells, next ? button(uiText("Browse"), () => runStatement(next), "small") : ""] : cells;
            }),
            uiText("Query result"),
          )
        : empty(uiText("Statement completed"), result.notice || uiText("No rows returned")),
    );
  };

  const runStatement = async (statement, browse) => {
    query.control.value = statement;
    const v = await checkNow();
    if (!v || v.kind === "empty") return;
    if (v.kind === "invalid") throw new Error(uiText('MongoDB expects a JSON command, e.g. {"find":"users","limit":10}.'));
    if (v.kind === "write") {
      if (!v.allowed) throw new Error(uiText("Your access to this database is read-only, so this cannot run. Ask a Master for database write."));
      if (
        !(await ctx.confirm(
          uiText("Run a statement that changes data?"),
          h(
            "span",
            {},
            uiText("Connection: {0}. This cannot be undone from here.", c.name),
            h("code", { class: "db-confirm-statement" }, statement.slice(0, 600)),
          ),
          uiText("Run write command"),
        ))
      )
        return;
    }
    const r = await ctx.api.post("/api/databases/" + c.id + "/query", {
      statement,
      allowWrite: v.kind === "write",
    });
    if (!ctx.active()) return;
    const mode = r.mode || v.kind;
    recent.splice(0, recent.length, { statement, mode }, ...recent.filter((item) => item.statement !== statement).slice(0, 5));
    renderRecent();
    renderResult(r.result, mode, browse);
  };

  const f = form(
    async (v) => runStatement(v.statement.trim()),
    query,
    verdictLine,
    h(
      "div",
      { class: "form-actions" },
      h("small", {}, uiText("Press Ctrl / Cmd + Enter to run")),
      run,
    ),
  );
  query.control.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (!run.disabled) f.requestSubmit(run);
    }
  };

  const quick = h(
    "div",
    { class: "db-quick" },
    h("span", { class: "db-quick-label" }, uiText("Start with")),
    ...(consoleTemplates[c.provider] || []).map((item) =>
      button(
        uiText(item.label),
        () => runStatement(item.statement, item.browse),
        "small",
        { disabled: driverMissing },
      ),
    ),
  );

  const queryPanel = panel(
    uiText("Query workspace"),
    `${c.provider} · ${c.host}:${c.port}${c.database ? " · " + c.database : ""}`,
  );
  queryPanel.querySelector("header").append(
    h("div", { class: "db-access" }, accessBadge(c.access), h("small", {}, sharedWith(c))),
  );
  if (driverMissing)
    queryPanel.append(
      h(
        "div",
        { class: "notice warning" },
        uiText("Install the {0} driver on the host and restart Strckro to enable the console.", driver.package),
        h("code", {}, "npm install " + driver.package),
      ),
    );
  queryPanel.append(h("div", { class: "panel-body db-console" }, quick, recentRow, f));
  showVerdict(null);
  renderRecent();
  ctx.root.replaceChildren(
    heading(
      c.name + " / Console",
      canWrite
        ? uiText("Reads run as they are. Anything that changes data asks you first.")
        : uiText("You have read-only access: statements that change data are refused."),
      link("← " + uiText("Databases"), "/databases", "btn secondary"),
    ),
    h("div", { class: "stack" }, queryPanel, resultRoot),
  );
}
