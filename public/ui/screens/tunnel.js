import { uiText } from "../core/i18n.js";
import { h, link, button, submit, field, form, heading, panel, empty, badge, table } from "../core/dom.js";

const PORTAL = "@portal";

export async function mount(ctx) {
  const body = h("div", { class: "stack" });
  ctx.root.replaceChildren(
    heading(
      uiText("Cloudflare Tunnel"),
      uiText("Publish the Portal and web applications without a public IP or open web ports. Mail cannot use a tunnel."),
    ),
    body,
  );
  const reload = async () => {
    const data = await ctx.api.get("/api/tunnel", { force: true, ttl: 0 });
    if (ctx.active()) body.replaceChildren(...(data.configured ? connected(ctx, data, reload) : [setup(ctx, data, reload)]));
  };
  await reload();
}

function setup(ctx, data, reload) {
  const f = form(
    async (values) => {
      await ctx.api.post("/api/tunnel", { apiToken: values.apiToken, accountId: values.accountId });
      ctx.toast(uiText("Cloudflare Tunnel is connected"));
      await reload();
    },
    field(uiText("Cloudflare API token"), "apiToken", {
      type: "password",
      required: true,
      autocomplete: "off",
      hint: uiText("Create it in Cloudflare under My Profile → API Tokens, with Account › Cloudflare Tunnel › Edit, Zone › DNS › Edit and Zone › Zone › Read. It is stored encrypted."),
    }),
    field(uiText("Account ID (optional)"), "accountId", {
      autocomplete: "off",
      maxLength: 32,
      hint: uiText("Needed only when the token reaches more than one account."),
    }),
    submit(uiText("Connect Cloudflare")),
  );
  if (!data.available)
    for (const control of f.querySelectorAll("input, button")) control.disabled = true;
  return panel(
    uiText("Connect Cloudflare"),
    "",
    h(
      "div",
      { class: "panel-body stack" },
      !data.available &&
        h("p", { class: "notice" }, uiText("A tunnel can only be created on an installed Strckro host with its credential vault configured.")),
      h("p", { class: "muted" }, uiText("Strckro creates the tunnel, installs cloudflared on this host and manages the DNS records of the hostnames you publish.")),
      f,
    ),
  );
}

function connected(ctx, data, reload) {
  const label = (target) =>
    target === PORTAL
      ? uiText("Strckro Portal")
      : data.projects.find((project) => project.slug === target)?.name || target;

  async function publish(payload) {
    const result = await ctx.api.post("/api/tunnel/routes", payload);
    if (result.conflict) {
      const records = result.conflict.map((record) => `${record.type} ${record.content}`).join(", ");
      const accepted = await ctx.confirm(
        uiText("Replace DNS records?"),
        uiText("{0} already has: {1}. Replacing them sends its visitors through the tunnel.", payload.hostname, records),
        uiText("Replace"),
      );
      if (!accepted) return;
      return publish({ ...payload, replace: true });
    }
    ctx.toast(uiText("{0} is published through the tunnel", payload.hostname));
    await reload();
  }

  const add = form(
    async (values) => {
      await publish({ hostname: values.hostname.trim().toLowerCase().replace(/\.$/, ""), target: values.target });
    },
    h(
      "div",
      { class: "form-columns" },
      field(uiText("Public hostname"), "hostname", { required: true, placeholder: "app.example.com", autocomplete: "off" }),
      field(uiText("Destination"), "target", {
        choices: [
          [PORTAL, uiText("Strckro Portal")],
          ...data.projects.map((project) => [project.slug, `${project.name} (:${project.port})`]),
        ],
      }),
    ),
    submit(uiText("Publish hostname")),
  );

  const status = data.connector || {};
  return [
    panel(
      uiText("Connection"),
      "",
      h(
        "div",
        { class: "panel-body stack" },
        h(
          "div",
          { class: "chips" },
          badge(status.active ? uiText("Connector running") : uiText("Connector not running"), status.active ? "success" : "neutral"),
          badge(uiText("Cloudflare status: {0}", status.status || uiText("unknown")), status.status === "healthy" ? "success" : "neutral"),
        ),
        h("p", { class: "muted mono" }, data.name),
        h(
          "div",
          { class: "actions" },
          button(uiText("Refresh"), reload, "small"),
          button(
            uiText("Apply again"),
            async () => {
              await ctx.api.post("/api/tunnel/repair");
              ctx.toast(uiText("Tunnel configuration applied"));
              await reload();
            },
            "small",
          ),
          button(uiText("Disconnect"), () => disconnect(ctx, reload), "danger small"),
        ),
      ),
    ),
    panel(
      uiText("Public hostnames"),
      "",
      h(
        "div",
        { class: "panel-body stack" },
        data.routes.length
          ? table(
              [uiText("Hostname"), uiText("Destination"), ""],
              data.routes.map((route) => [
                link(route.hostname, `https://${route.hostname}`, "", { target: "_blank", rel: "noopener noreferrer" }),
                label(route.target),
                button(
                  uiText("Remove"),
                  async () => {
                    const accepted = await ctx.confirm(
                      uiText("Remove hostname"),
                      uiText("Remove {0} from the tunnel and delete its DNS record? Visitors can no longer reach it this way.", route.hostname),
                      uiText("Remove"),
                    );
                    if (!accepted) return;
                    await ctx.api.delete("/api/tunnel/routes/" + encodeURIComponent(route.hostname));
                    await reload();
                  },
                  "danger small",
                  { "aria-label": uiText("Remove {0}", route.hostname) },
                ),
              ]),
              uiText("Public hostnames"),
            )
          : empty(uiText("No public hostnames"), uiText("Publish a hostname to reach the Portal or an application.")),
        add,
        h("small", {}, uiText("The domain must be a zone in this Cloudflare account. Cloudflare's free certificate covers one subdomain level, such as app.example.com.")),
      ),
    ),
  ];
}

async function disconnect(ctx, reload) {
  const accepted = await ctx.confirm(
    uiText("Disconnect Cloudflare Tunnel?"),
    uiText("Every hostname on the tunnel stops working and its DNS record is deleted. If you opened the Portal through the tunnel, you will lose this page."),
    uiText("Disconnect"),
  );
  if (!accepted) return;
  let result;
  try {
    result = await ctx.api.delete("/api/tunnel");
  } catch (error) {
    const forced = await ctx.confirm(
      uiText("Disconnect anyway?"),
      uiText("Cloudflare could not be updated: {0} Forget the tunnel on this host and clean up Cloudflare yourself?", error.message),
      uiText("Disconnect anyway"),
    );
    if (!forced) return;
    result = await ctx.api.delete("/api/tunnel?force=1");
  }
  ctx.toast(uiText(result.detail));
  await reload();
}
