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
  badge,
  when,
  copy,
} from "../core/dom.js";
import { secretReveal } from "../core/overlays.js";
export async function mount(ctx) {
  if (ctx.route.id === "updates") return updates(ctx);
  if (ctx.route.id === "monitor") return integrations(ctx);
  return account(ctx);
}
function preference(title, description, body) {
  return h(
    "section",
    { class: "panel" },
    h(
      "div",
      { class: "settings-layout" },
      h(
        "div",
        { class: "settings-copy" },
        h("h2", {}, title),
        h("p", {}, description),
      ),
      body,
    ),
  );
}
async function account(ctx) {
  ctx.root.replaceChildren(
    heading(uiText("Account & CLI"), uiText("Your account, CLI permissions and AI access.")),
  );
  const sections = h("div", { class: "stack" });
  ctx.root.append(sections);
  const approval = ctx.route.url.searchParams.get("cli_code");
  if (approval) await deviceApproval(ctx, sections, approval);
  const [tokens, projectData] = await Promise.all([
    ctx.api.get("/api/cli/tokens", { ttl: 0 }),
    ctx.api.get("/api/projects"),
  ]);
  if (!ctx.active()) return;
  const scopeList = h("div", { class: "scope-list" });
  for (const scope of tokens.scopes || [])
    if (ctx.can(scope))
      scopeList.append(check(scope, "scope", scope !== "env.read", "", scope));
  const tokenList = h("div", { class: "compact-list" });
  const render = (items) => {
    tokenList.replaceChildren(
      ...items.map((t) =>
        h(
          "div",
          { class: "list-row" },
          h(
            "div",
            {},
            h("strong", {}, t.name),
            h(
              "small",
              {},
              `${t.projectSlug || uiText("All projects")} · ${t.scopes.join(", ")}`,
            ),
            h("small", {}, uiText("Expires "), when(t.expiresAt)),
          ),
          h(
            "div",
            { class: "actions" },
            badge(
              t.revokedAt ? uiText("Revoked") : uiText("Active"),
              t.revokedAt ? "neutral" : "success",
            ),
            !t.revokedAt &&
              button(
                uiText("Revoke"),
                async () => {
                  if (
                    !(await ctx.confirm(
                      uiText("Revoke token?"),
                      uiText("{0} will stop working immediately.", t.name),
                      uiText("Revoke"),
                    ))
                  )
                    return;
                  await ctx.api.delete(
                    "/api/cli/tokens/" + encodeURIComponent(t.id),
                  );
                  render(
                    (await ctx.api.get("/api/cli/tokens", { ttl: 0 })).tokens ||
                      [],
                  );
                },
                "danger small",
              ),
          ),
        ),
      ),
    );
    if (!items.length)
      tokenList.append(
        empty(
          uiText("No CLI tokens yet"),
          uiText("Use skctl login or create an automation token."),
        ),
      );
  };
  render(tokens.tokens || []);
  const f = form(
    async (v, f) => {
      const scopes = new FormData(f).getAll("scope");
      if (!scopes.length) throw new Error(uiText("Select at least one permission."));
      const result = await ctx.api.post("/api/cli/tokens", {
        name: v.name,
        projectSlug: v.projectSlug || null,
        expiresInDays: Number(v.days),
        scopes,
      });
      secretReveal(uiText("CLI token — shown once"), result.token);
      render((await ctx.api.get("/api/cli/tokens", { ttl: 0 })).tokens || []);
      f.elements.name.value = "";
    },
    field(uiText("Token name"), "name", {
      required: true,
      maxLength: 80,
      placeholder: uiText("Laptop / AI assistant / CI"),
    }),
    h(
      "div",
      { class: "form-columns" },
      field(uiText("Project scope"), "projectSlug", {
        choices: [
          ["", uiText("All accessible projects")],
          ...(projectData.projects || []).map((p) => [p.slug, p.name]),
        ],
      }),
      field(uiText("Lifetime (days)"), "days", {
        type: "number",
        min: 1,
        max: 90,
        value: 30,
        required: true,
      }),
    ),
    h("fieldset", {}, h("legend", {}, uiText("Allowed permissions")), scopeList),
    h("div", { class: "form-actions" }, submit(uiText("Create CLI token"))),
  );
  const connection = h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "notice" },
      uiText("Connect through the browser or copy the link with --no-browser."),
    ),
    h(
      "pre",
      { class: "code" },
      "npm install -g strckro\nskctl login --server " +
        location.origin +
        " --no-browser",
    ),
    button(uiText("Copy command"), () =>
      copy("skctl login --server " + location.origin + " --no-browser"),
    ),
    f,
  );
  const cli = preference(
    uiText("CLI & AI access"),
    uiText("Grant only the required permissions. Use --token or STRCKRO_TOKEN. The token is shown once and is not saved in browser storage."),
    connection,
  );
  cli.id = "cli-access";
  sections.append(
    cli,
    panel(
      uiText("Personal access tokens"),
      uiText("Permissions are checked against your current account and organization on every request."),
      tokenList,
    ),
  );
  const current = field(uiText("Current password"), "currentPassword", {
    type: "password",
    required: true,
    autocomplete: "current-password",
    maxLength: 128,
  });
  const next = field(uiText("New password"), "newPassword", {
    type: "password",
    required: true,
    minLength: 12,
    maxLength: 128,
    autocomplete: "new-password",
    hint: uiText("Use at least 12 characters with uppercase and lowercase letters, a number and a symbol."),
  });
  const confirmation = field(uiText("Confirm new password"), "confirm", {
    type: "password",
    required: true,
    minLength: 12,
    maxLength: 128,
    autocomplete: "new-password",
  });
  sections.append(
    preference(
      uiText("Change password"),
      uiText("Confirm your current password. Other sessions will sign out and tokens issued for the previous account version will be revoked."),
      form(
        async (v) => {
          if (v.newPassword !== v.confirm)
            throw new Error(uiText("The new passwords do not match"));
          await ctx.api.post("/api/settings/password", {
            currentPassword: v.currentPassword,
            newPassword: v.newPassword,
          });
          current.control.value =
            next.control.value =
            confirmation.control.value =
              "";
          ctx.toast(uiText("Password changed"));
          location.assign("/settings/account");
        },
        current,
        next,
        confirmation,
        submit(uiText("Change password")),
      ),
    ),
  );
}
async function deviceApproval(ctx, root, code) {
  const body = h("div", { class: "stack" });
  const box = preference(
    uiText("CLI login request"),
    uiText("Approve only requests you started. Match the code to the one in your terminal."),
    body,
  );
  root.append(box);
  try {
    const d = await ctx.api.get(
      "/api/cli/devices/" + encodeURIComponent(code),
      { ttl: 0 },
    );
    const actions = h("div", { class: "actions" });
    body.append(
      h("code", { class: "code" }, d.userCode),
      h(
        "p",
        {},
        uiText("{0} · {1} · {2} days", d.name, d.projectSlug || uiText("All projects"), d.expiresInDays),
      ),
      h("p", { class: "muted" }, d.scopes.join(", ")),
      actions,
    );
    for (const [approve, label] of [
      [true, uiText("Approve CLI")],
      [false, uiText("Deny")],
    ])
      actions.append(
        button(
          label,
          async () => {
            const buttons = [...actions.querySelectorAll("button")];
            buttons.forEach((b) => (b.disabled = true));
            try {
              await ctx.api.post(
                "/api/cli/devices/" + encodeURIComponent(code),
                { approve },
              );
              body.replaceChildren(
                h(
                  "div",
                  { class: "notice" },
                  approve
                    ? uiText("Approved. Return to your terminal.")
                    : uiText("Sign-in denied"),
                ),
              );
              const url = new URL(location.href);
              url.searchParams.delete("cli_code");
              history.replaceState(history.state, "", url);
            } catch (e) {
              buttons.forEach((b) => (b.disabled = false));
              throw e;
            }
          },
          approve ? "primary" : "secondary",
        ),
      );
  } catch (e) {
    body.replaceChildren(h("p", { class: "error" }, e.message));
  }
}
async function updates(ctx) {
  ctx.root.replaceChildren(
    heading(uiText("System updates"), uiText("Check the release channel and update Strckro on this host.")),
  );
  const status = await ctx.api.get("/api/software-update", { ttl: 0 });
  if (!ctx.active()) return;
  const title =
    status.status === "available"
      ? uiText("A new release is ready.")
      : status.status === "current"
        ? uiText("You’re up to date.")
        : status.configured
          ? uiText("Release channel")
          : uiText("Update channel not configured");
  const command = "sudo dashboard-portal update";
  ctx.root.append(
    h(
      "div",
      { class: "stack" },
      preference(
        title,
        status.issue ||
          status.update?.notes ||
          uiText("Verify the release signature and checksum before installation."),
        h(
          "div",
          { class: "stack" },
          h(
            "dl",
            { class: "key-values" },
            h("dt", {}, "Installed"),
            h("dd", {}, status.currentVersion || "—"),
            h("dt", {}, uiText("Available")),
            h(
              "dd",
              {},
              status.update?.version || status.availableVersion || "—",
            ),
            h("dt", {}, uiText("Channel")),
            h("dd", {}, status.channel || "stable"),
          ),
          h(
            "p",
            { class: "notice" },
            uiText("Connect to the host over SSH and run the command below. The service restarts briefly during the update."),
          ),
          h("pre", { class: "code" }, command),
          button(uiText("Copy update command"), () => copy(command)),
        ),
      ),
      preference(
        uiText("Operation mode"),
        uiText("Backend mode for this workspace."),
        h(
          "div",
          { class: "stack" },
          badge(
            ctx.state.session.mode === "host" ? uiText("Host") : uiText("Local sandbox"),
            ctx.state.session.mode === "host" ? "success" : "pending",
          ),
          h(
            "p",
            { class: "muted" },
            ctx.state.session.mode === "host"
              ? uiText("Deployments and installations run on the host.")
              : uiText("Simulated environment"),
          ),
        ),
      ),
    ),
  );
}
async function integrations(ctx) {
  ctx.root.replaceChildren(
    heading(
      uiText("Integrations"),
      uiText("Connect monitoring and external systems using project-scoped tokens."),
    ),
  );
  const [data, projects] = await Promise.all([
    ctx.api.get("/api/monitor-tokens", { ttl: 0 }),
    ctx.api.get("/api/projects"),
  ]);
  if (!ctx.active()) return;
  const list = h("div", { class: "compact-list" });
  const render = (items) => {
    list.replaceChildren(
      ...items.map((t) =>
        h(
          "div",
          { class: "list-row" },
          h("div", {}, h("strong", {}, t.name), h("small", {}, t.projectSlug)),
          t.revokedAt
            ? badge(uiText("Revoked"))
            : button(
                uiText("Revoke"),
                async () => {
                  if (
                    !(await ctx.confirm(
                      uiText("Revoke monitor token?"),
                      t.name,
                      uiText("Revoke"),
                    ))
                  )
                    return;
                  await ctx.api.delete("/api/monitor-tokens/" + t.id);
                  render(
                    (await ctx.api.get("/api/monitor-tokens", { ttl: 0 }))
                      .tokens || [],
                  );
                },
                "danger small",
              ),
        ),
      ),
    );
    if (!items.length)
      list.append(
        empty(
          uiText("No monitor tokens yet"),
          uiText("Create a token to read deployment status for one application."),
        ),
      );
  };
  render(data.tokens || []);
  const f = form(
    async (v) => {
      const result = await ctx.api.post("/api/monitor-tokens", v);
      secretReveal(uiText("Monitor token"), result.token);
      render(
        (await ctx.api.get("/api/monitor-tokens", { ttl: 0 })).tokens || [],
      );
    },
    field(uiText("Token name"), "name", {
      required: true,
      pattern: "[a-z][a-z0-9-]{0,79}",
      placeholder: "production-monitor",
    }),
    field(uiText("Application"), "projectSlug", {
      choices: (projects.projects || []).map((p) => [p.slug, p.name]),
      required: true,
    }),
    h("div", { class: "form-actions" }, submit(uiText("Create monitor token"))),
  );
  ctx.root.append(
    h(
      "div",
      { class: "stack" },
      preference(
        uiText("Monitor access"),
        uiText("Read deployment status for a single project from a monitoring service."),
        f,
      ),
      panel(uiText("Monitor tokens"), uiText("The token is shown only at creation."), list),
      preference(
        uiText("Deployment notifications"),
        uiText("Configure Discord, Google Chat, Slack or generic HTTPS hooks for each app."),
        link(uiText("Choose an app to configure notifications →"), "/projects", "btn secondary"),
      ),
    ),
  );
}
