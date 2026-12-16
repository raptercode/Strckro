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
  when,
} from "../core/dom.js";
import { secretReveal } from "../core/overlays.js";
export async function mount(ctx) {
  return ctx.route.id === "members" ? team(ctx) : credentials(ctx);
}
async function credentials(ctx) {
  ctx.root.replaceChildren(
    heading(
      uiText("Git credentials"),
      uiText("HTTPS access tokens are scoped to an organization, encrypted and hidden after saving."),
    ),
  );
  const orgs = ctx.state.access.organizations.filter(
    (o) =>
      ctx.master() || o.permissions?.some((p) => p.startsWith("credentials.")),
  );
  const choices = orgs.map((o) => [o.id, o.name]);
  if (ctx.master()) choices.push(["", uiText("Global (legacy)")]);
  const scope = field(uiText("Organization"), "organizationId", {
    choices,
    value: orgs[0]?.id ?? "",
  });
  const collection = h("div", { class: "panel" });
  const actions = h("div", { class: "actions" });
  ctx.root.querySelector(".page-head>.actions").append(actions);
  let requestId = 0;
  const load = async () => {
    const id = ++requestId;
    const organizationId = scope.control.value || null;
    const url = organizationId
      ? "/api/credentials?organizationId=" + encodeURIComponent(organizationId)
      : "/api/credentials";
    const data = await ctx.api.get(url, { ttl: 0 });
    if (!ctx.active() || id !== requestId) return;
    const p = { organizationId };
    actions.replaceChildren(
      organizationId &&
        ctx.can("credentials.create", p) &&
        data.vaultReady &&
        button(
          [icon("plus"), uiText("Add credential")],
          () => editor(ctx, organizationId, null, load),
          "primary",
        ),
    );
    const items = (data.credentials || []).filter(
      (credential) => credential.organizationId === organizationId,
    );
    if (!items.length) {
      collection.replaceChildren(
        empty(
          organizationId
            ? uiText("No Git credentials yet")
            : uiText("No global Git credentials yet"),
          organizationId && uiText("Public repositories work without an access token."),
        ),
      );
      return;
    }
    const grid = table(
      [uiText("Credential"), uiText("Git host"), uiText("Default"), ""],
      items.map((c) => [
        h(
          "div",
          {},
          h("strong", {}, c.name),
          h("small", {}, uiText("Token stored encrypted")),
        ),
        h("code", {}, c.host),
        data.defaultCredentialId === c.id
          ? badge(uiText("Default"), "success")
          : h("span", {}, "—"),
        h(
          "div",
          { class: "actions" },
          ctx.can("credentials.update", p) &&
            button(uiText("Edit"), () => editor(ctx, organizationId, c, load), "small"),
          organizationId &&
            ctx.can("credentials.update", p) &&
            button(
              uiText("Set default"),
              async () => {
                await ctx.api.post("/api/credentials/default", {
                  organizationId,
                  credentialId: c.id,
                });
                await load();
              },
              "small",
              { disabled: data.defaultCredentialId === c.id },
            ),
          organizationId &&
            ctx.can("credentials.delete", p) &&
            button(
              uiText("Delete"),
              async () => {
                if (
                  !(await ctx.confirm(
                    uiText("Delete credential?"),
                    uiText("Remove this credential from linked apps before deleting {0}.", c.name),
                    uiText("Delete"),
                  ))
                )
                  return;
                await ctx.api.delete("/api/credentials/" + c.id, {
                  organizationId,
                });
                await load();
              },
              "danger small",
            ),
        ),
      ]),
    );
    grid.classList.add("mobile-cards");
    collection.replaceChildren(grid);
  };
  scope.control.onchange = () =>
    load().catch((e) => ctx.toast(e.message, true));
  ctx.root.append(
    h(
      "div",
      { class: "collection-tools" },
      h("div", { class: "filters" }, scope),
    ),
    collection,
  );
  await load();
}
function editor(ctx, organizationId, c, reload) {
  const d = ctx.dialog(c ? uiText("Edit Git credential") : uiText("Add Git credential"));
  const token = field(
    c ? uiText("Replacement token (leave blank to keep the current one)") : uiText("Personal access token"),
    "token",
    {
      type: "password",
      required: !c,
      autocomplete: "new-password",
      maxLength: 4096,
    },
  );
  const f = form(
    async (v) => {
      const payload = { ...v, organizationId };
      if (c) await ctx.api.patch("/api/credentials/" + c.id, payload);
      else await ctx.api.post("/api/credentials", payload);
      token.control.value = "";
      await d.close(true);
      ctx.toast(uiText("Credential saved"));
      await reload();
    },
    field(uiText("Name"), "name", {
      value: c?.name || "",
      required: true,
      pattern: "[a-z][a-z0-9-]{0,79}",
      maxLength: 80,
    }),
    field(uiText("Git host"), "host", {
      value: c?.host || "github.com",
      required: true,
      maxLength: 253,
      hint: uiText("The token can only access repositories on this host."),
    }),
    token,
    !c && check(uiText("Use as the organization default"), "default"),
    h("div", { class: "form-actions" }, submit(uiText("Save credential"))),
  );
  d.body.append(f);
  d.onClosed = () => {
    token.control.value = "";
  };
}
function membershipEditor(ctx, data, selected = []) {
  const root = h("div", { class: "stack" });
  const controls = [];
  const permissions = (ctx.state.access.permissions || []).map((p) =>
    typeof p === "string" ? { id: p, label: p, group: uiText("Permissions") } : p,
  );
  for (const org of data.organizations || []) {
    const selectedOrg = selected.find((m) => m.organizationId === org.id);
    const grant = check(uiText("Access this organization"), "grant", !!selectedOrg);
    const grid = h("div", { class: "check-grid" });
    const entries = permissions.map((p) => {
      const c = check(
        p.label || p.id,
        "permission",
        selectedOrg?.permissions?.includes(p.id) || false,
        "",
        p.id,
      );
      grid.append(c);
      return { id: p.id, input: c.querySelector("input") };
    });
    const update = () => {
      grid.hidden = !grant.querySelector("input").checked;
    };
    grant.querySelector("input").onchange = update;
    update();
    const presets = h("div", { class: "actions" });
    for (const [key, label] of [
      ["viewer", "Viewer"],
      ["operator", "Operator"],
      ["maintainer", "Maintainer"],
    ])
      if (ctx.state.access.presets?.[key])
        presets.append(
          button(
            label,
            () => {
              grant.querySelector("input").checked = true;
              entries.forEach(
                (x) =>
                  (x.input.checked = ctx.state.access.presets[key].includes(
                    x.id,
                  )),
              );
              update();
            },
            "small",
          ),
        );
    root.append(
      h(
        "fieldset",
        {},
        h("legend", {}, org.name),
        h("div", { class: "stack" }, grant, presets, grid),
      ),
    );
    controls.push({ org, grant, entries });
  }
  return {
    root,
    collect: () =>
      controls
        .filter((x) => x.grant.querySelector("input").checked)
        .map((x) => ({
          organizationId: x.org.id,
          permissions: x.entries
            .filter((e) => e.input.checked)
            .map((e) => e.id),
        })),
  };
}
async function team(ctx) {
  let data = null;
  ctx.root.replaceChildren(
    heading(
      uiText("Team & organizations"),
      uiText("Manage team members, organizations and permissions."),
      button(
        [icon("plus"), uiText("Invite member")],
        () => {
          if (data) return invite(ctx, data);
        },
        "primary",
      ),
    ),
  );
  data = await ctx.api.get("/api/members", { ttl: 0 });
  if (!ctx.active()) return;
  const tabs = h("nav", { class: "tabs", "aria-label": uiText("Team sections") });
  const collection = h("div", { class: "panel" });
  const render = (type) => {
    tabs
      .querySelectorAll("button")
      .forEach((b) => b.classList.toggle("active", b.dataset.tab === type));
    if (type === "members") {
      const grid = table(
        [uiText("Member"), uiText("Role"), uiText("Organizations"), uiText("Status"), ""],
        (data.users || []).map((u) => [
          h("strong", {}, u.email),
          badge(u.role),
          h(
            "small",
            {},
            u.role === "master"
              ? uiText("All organizations")
              : (data.memberships || [])
                  .filter((m) => m.userId === u.id)
                  .map(
                    (m) =>
                      data.organizations.find((o) => o.id === m.organizationId)
                        ?.name || "—",
                  )
                  .join(", ") || uiText("No organizations"),
          ),
          badge(u.status, u.status === "active" ? "success" : "pending"),
          button(uiText("Edit access"), () => editMember(ctx, data, u), "small"),
        ]),
      );
      grid.classList.add("mobile-cards");
      collection.replaceChildren(grid);
    }
    if (type === "organizations")
      collection.replaceChildren(
        h(
          "div",
          { class: "panel-body actions" },
          button(
            [icon("plus"), uiText("New organization")],
            () => orgEditor(ctx),
            "primary",
          ),
        ),
        table(
          [uiText("Organization"), uiText("Applications scope"), ""],
          (data.organizations || []).map((o) => [
            h("strong", {}, o.name),
            h("small", {}, uiText("Manage permissions and credentials for each organization.")),
            button(uiText("Rename"), () => orgEditor(ctx, o), "small"),
          ]),
        ),
      );
    if (type === "invitations") {
      const invites = data.invitations || [];
      collection.replaceChildren(
        invites.length
          ? table(
              [uiText("Email"), uiText("Role"), uiText("Expires"), uiText("Status"), ""],
              invites.map((i) => [
                h("strong", {}, i.email),
                badge(i.role),
                h("small", {}, when(i.expiresAt)),
                badge(
                  i.acceptedAt
                    ? uiText("Accepted")
                    : i.revokedAt
                      ? uiText("Revoked")
                      : Date.parse(i.expiresAt) < Date.now()
                        ? uiText("Expired")
                        : uiText("Pending"),
                  i.acceptedAt ? "success" : "neutral",
                ),
                !i.acceptedAt &&
                  !i.revokedAt &&
                  button(
                    uiText("Revoke"),
                    async () => {
                      if (
                        !(await ctx.confirm(uiText("Revoke invitation?"), i.email, uiText("Revoke")))
                      )
                        return;
                      await ctx.api.delete("/api/invitations/" + i.id);
                      data = await ctx.api.get("/api/members", { ttl: 0 });
                      render("invitations");
                    },
                    "danger small",
                  ),
              ]),
            )
          : empty(
              uiText("No invitations yet"),
              uiText("Create an invitation and share the link with your team member."),
            ),
      );
    }
  };
  for (const [id, label] of [
    ["members", uiText("Members")],
    ["organizations", uiText("Organizations")],
    ["invitations", uiText("Invitations")],
  ]) {
    const b = button(label, () => render(id), "ghost");
    b.dataset.tab = id;
    tabs.append(b);
  }
  ctx.root.append(h("div", { class: "stack" }, tabs, collection));
  render("members");
}
function orgEditor(ctx, org) {
  const d = ctx.dialog(org ? uiText("Rename organization") : uiText("New organization"));
  d.body.append(
    form(
      async (v) => {
        if (org) await ctx.api.patch("/api/organizations/" + org.id, v);
        else await ctx.api.post("/api/organizations", v);
        ctx.state.access = await ctx.api.get("/api/access", { force: true });
        await d.close(true);
        ctx.toast(uiText("Organization saved"));
        await ctx.reload();
      },
      field(uiText("Organization name"), "name", {
        value: org?.name || "",
        required: true,
        maxLength: 80,
      }),
      h("div", { class: "form-actions" }, submit(uiText("Save organization"))),
    ),
  );
}
function invite(ctx, data) {
  const d = ctx.dialog(uiText("Invite a teammate"), { wide: true });
  const grants = membershipEditor(ctx, data);
  const role = field(uiText("Role"), "role", {
    choices: [
      ["user", uiText("Member — permissions per organization")],
      ["master", uiText("Master — all organizations")],
    ],
  });
  role.control.onchange = () => {
    grants.root.hidden = role.control.value === "master";
  };
  d.body.append(
    form(
      async (v) => {
        const r = await ctx.api.post("/api/invitations", {
          email: v.email,
          role: v.role,
          memberships: v.role === "master" ? [] : grants.collect(),
        });
        await d.close(true);
        const url = new URL("/invite", location.origin);
        url.searchParams.set("token", r.token);
        secretReveal(uiText("Invitation link — copy it now"), url.href);
        ctx.toast(uiText("Invitation created. The link expires in 48 hours."));
      },
      field(uiText("Email"), "email", {
        type: "email",
        required: true,
        maxLength: 254,
        autocomplete: "off",
      }),
      role,
      grants.root,
      h("div", { class: "form-actions" }, submit(uiText("Create invitation link"))),
    ),
  );
}
function editMember(ctx, data, user) {
  const d = ctx.dialog(uiText("Edit access · ") + user.email, { wide: true });
  const grants = membershipEditor(
    ctx,
    data,
    (data.memberships || []).filter((m) => m.userId === user.id),
  );
  const role = field(uiText("Role"), "role", {
    choices: ["user", "master"],
    value: user.role,
  });
  grants.root.hidden = user.role === "master";
  role.control.onchange = () => {
    grants.root.hidden = role.control.value === "master";
  };
  d.body.append(
    form(
      async (v) => {
        if (
          !(await ctx.confirm(
            uiText("Save member permissions?"),
            uiText("{0} · {1} · {2}. Reduced permissions apply to active sessions and tokens.", user.email, v.role, v.status),
            uiText("Save access"),
          ))
        )
          return;
        await ctx.api.patch("/api/members/" + user.id, {
          role: v.role,
          status: v.status,
          memberships: v.role === "master" ? [] : grants.collect(),
        });
        await d.close(true);
        ctx.toast(uiText("Permissions saved"));
        await ctx.reload();
      },
      h(
        "div",
        { class: "form-columns" },
        role,
        field(uiText("Status"), "status", {
          choices: ["active", "disabled"],
          value: user.status,
        }),
      ),
      grants.root,
      h("div", { class: "form-actions" }, submit(uiText("Save access"))),
    ),
  );
}
