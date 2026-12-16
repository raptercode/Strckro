import { language, uiText } from "../core/i18n.js";
import {
  h,
  svg,
  icon,
  link,
  button,
  badge,
  heading,
  panel,
  empty,
  table,
  track,
  gauge,
  short,
  when,
  bytes,
  runtimeMark as logoTile,
} from "../core/dom.js";
import { logoName } from "../core/runtimes.js";
import {
  projectStatus,
  pipelineStages,
  runtimeName,
  hasNewerSyncedRevision,
} from "../core/model.js";
const runtimeMark = (project) => logoTile(logoName(project));
const statusBadge = (p) => {
  const s = projectStatus(p);
  return badge(s.phase || s.label, s.tone);
};
// A table repainted by a poll must not drop the keyboard focus on its row.
const keepFocus = (root, rowSelector, dataKey, repaint) => {
  const row = document.activeElement?.closest?.(rowSelector);
  const id = row && root.contains(row) ? row.dataset[dataKey] : null;
  repaint();
  if (!id) return;
  [...root.querySelectorAll(rowSelector)]
    .find((candidate) => candidate.dataset[dataKey] === id)
    ?.querySelector(".app-name")
    ?.focus();
};
// A release row: tone drives the node on the timeline.
const releaseTone = (r) =>
  r.status === "failed"
    ? "bad"
    : r.status === "succeeded" || r.status === "active"
      ? "ok"
      : "busy";
const releaseBadge = (r) =>
  badge(
    r.current ? uiText("Live") : r.status,
    r.status === "failed"
      ? "danger"
      : r.status === "succeeded" || r.current
        ? "success"
        : "pending",
  );
// The whole row is the target. The name stays the one real control, so the
// keyboard and screen readers still have a single stop per row, while a click
// anywhere else on the row does the same thing. Text selection is left alone.
function rowOpens(row, open) {
  row.classList.add("row-link");
  row.addEventListener("click", (event) => {
    if (event.target.closest("a, button, input, select, textarea, label")) return;
    if (window.getSelection()?.toString()) return;
    void open();
  });
}
const chevron = () =>
  h("span", { class: "row-chevron", "aria-hidden": "true" }, icon("chevron"));
const projectUrl = slug => "/projects/" + encodeURIComponent(slug) + "/manage";
const newTab = { target: "_blank", rel: "noopener" };
function projectWorkspace(ctx, p) {
  window.open(projectUrl(p.slug), "_blank", "noopener");
}
export async function mount(ctx) {
  if (ctx.route.id === "projects") return applications(ctx);
  if (ctx.route.id === "deployments") return deployments(ctx);
  if (ctx.route.id === "activity") return activity(ctx);
  return overview(ctx);
}
const statusOptions = [
  ["", uiText("All")],
  ["ready", uiText("Live")],
  ["building", uiText("In progress")],
  ["down", uiText("Needs attention")],
  ["off", uiText("Off")],
  ["pause", uiText("Ready to release")],
];
async function applications(ctx) {
  const root = ctx.root;
  root.replaceChildren(
    heading(
      uiText("Applications"),
      uiText("Your applications, source repositories, status and actions."),
    ),
  );
  const data = await ctx.api.get("/api/projects");
  if (!ctx.active()) return;
  let projects = data.projects || [];
  let statusFilter = ctx.route.url.searchParams.get("status") || "";
  const search = h("input", {
    type: "search",
    placeholder: uiText("Search apps, repositories or organizations…"),
    "aria-label": uiText("Search apps"),
    value: ctx.route.url.searchParams.get("search") || "",
  });
  const segmented = h("div", {
    class: "segmented",
    role: "group",
    "aria-label": uiText("Application status"),
  });
  const orgs = [
    ...new Map(
      projects.map((p) => [
        p.organizationId || p.organization,
        {
          id: p.organizationId || p.organization,
          name: p.organization || uiText("Default"),
        },
      ]),
    ).values(),
  ];
  const org = h(
    "select",
    { "aria-label": uiText("Organization"), hidden: orgs.length < 2 },
    h("option", { value: "" }, uiText("All organizations")),
    ...orgs.map((o) => h("option", { value: o.id }, o.name)),
  );
  const count = h("span", { class: "collection-count" });
  const collection = h("div", { class: "panel" });
  let signature = JSON.stringify(projects);
  const update = (next) => {
    const now = JSON.stringify(next);
    if (now === signature) return;
    signature = now;
    projects = next;
    if (ctx.active())
      keepFocus(collection, "tr[data-project]", "project", render);
  };
  const drawSegments = () =>
    segmented.replaceChildren(
      ...statusOptions.map(([value, label]) =>
        h(
          "button",
          {
            type: "button",
            "aria-pressed": String(statusFilter === value),
            onclick: () => {
              statusFilter = value;
              render();
            },
          },
          label,
          h(
            "span",
            { class: "count" },
            value
              ? projects.filter((p) => projectStatus(p).id === value).length
              : projects.length,
          ),
        ),
      ),
    );
  const render = () => {
    drawSegments();
    const query = search.value.trim().toLocaleLowerCase(language);
    const items = projects.filter(
      (p) =>
        (!org.value || (p.organizationId || p.organization) === org.value) &&
        (!statusFilter || projectStatus(p).id === statusFilter) &&
        [p.name, p.slug, p.organization, p.repository]
          .join(" ")
          .toLocaleLowerCase(language)
          .includes(query),
    );
    count.textContent = `${items.length} / ${projects.length} applications`;
    if (!items.length) {
      collection.replaceChildren(
        empty(
          uiText("No matching applications"),
          uiText("Change the filters or connect a repository to get started."),
          ctx.can("project.create") &&
            link(uiText("New application"), "/projects/new", "btn primary"),
        ),
      );
      return;
    }
    const grid = table(
      [uiText("Application"), uiText("Pipeline"), uiText("Status"), uiText("Active release"), ""],
      items.map((p) => {
        const active = p.deployment?.releases?.find(
          (r) => r.id === p.deployment.activeReleaseId,
        );
        return [
          h(
            "div",
            { class: "app-identity" },
            runtimeMark(p),
            h(
              "div",
              {},
              link(p.name, projectUrl(p.slug), "text-button app-name", newTab),
              h("small", {}, p.organization || uiText("Default"), " · ", runtimeName(p)),
            ),
          ),
          h(
            "div",
            { class: "pipeline-cell" },
            track(pipelineStages(p)),
            h(
              "small",
              { class: "mono" },
              p.branch || "main",
              p.serviceType === "worker"
                ? " · worker"
                : ` · :${p.port || "auto"}`,
            ),
          ),
          h(
            "div",
            {},
            statusBadge(p),
            h("small", {}, p.domains?.hosts?.[0] || uiText("No domain")),
          ),
          h(
            "div",
            {},
            h("code", { class: "sha" }, short(active?.revision || p.sync?.revision)),
            hasNewerSyncedRevision({
              syncStatus: p.sync?.status,
              syncRevision: p.sync?.revision,
              deployedRevision: active?.revision,
            }) && h("small", {}, badge(uiText("New commit"), "pending")),
          ),
          chevron(),
        ];
      }),
      uiText("Applications"),
    );
    grid.classList.add("mobile-cards");
    grid.querySelectorAll("tbody tr").forEach((row, i) => {
      row.dataset.project = items[i].slug;
      row.id = items[i].slug;
      row.children[3].dataset.hideMobile = "true";
      row.children[4].dataset.hideMobile = "true";
      rowOpens(row, () => projectWorkspace(ctx, items[i]));
    });
    collection.replaceChildren(grid);
  };
  search.addEventListener("input", render);
  org.addEventListener("change", render);
  root.append(
    h(
      "div",
      { class: "collection-tools" },
      h("div", { class: "filters" }, search, segmented, org),
      count,
    ),
    collection,
  );
  render();
  const changed = async () => {
    try {
      update(
        (await ctx.api.get("/api/projects", { force: true })).projects || [],
      );
    } catch (e) {
      if (ctx.active()) ctx.toast(e.message, true);
    }
  };
  document.addEventListener("strckro:projects-changed", changed);
  ctx.onDispose(() =>
    document.removeEventListener("strckro:projects-changed", changed),
  );
  const slug = decodeURIComponent(ctx.route.url.hash.slice(1));
  if (slug) {
    const p = projects.find((p) => p.slug === slug);
    if (p) return ctx.go(projectUrl(p.slug), { replace: true });
  }
  ctx.poll(
    async () => {
      update((await ctx.api.get("/api/projects", { force: true })).projects);
    },
    () =>
      projects.some((p) => projectStatus(p).id === "building") ? 4000 : 20000,
  );
}
async function deployments(ctx) {
  const root = ctx.root;
  root.replaceChildren(
    heading(
      uiText("Deployments"),
      uiText("Track releases from source to serving."),
      link(uiText("Choose an application to deploy"), "/projects", "btn"),
    ),
  );
  let data = await ctx.api.get("/api/deployments");
  if (!ctx.active()) return;
  const stats = h("div", { class: "stat-strip" });
  const status = h(
    "select",
    { "aria-label": uiText("Deployment status") },
    ...["", "running", "succeeded", "failed"].map((v, i) =>
      h(
        "option",
        { value: v },
        [uiText("All statuses"), uiText("In progress"), uiText("Succeeded"), uiText("Failed")][i],
      ),
    ),
  );
  const project = h(
    "select",
    { "aria-label": uiText("Project") },
    h("option", { value: "" }, uiText("All projects")),
    ...(data.projects || []).map((p) =>
      h("option", { value: p.slug }, p.name || p.slug),
    ),
  );
  const count = h("span", { class: "collection-count" });
  const list = h("div", { class: "panel" });
  let signature = JSON.stringify(data);
  const render = () => {
    stats.replaceChildren(
      ...[
        ["total", uiText("All releases"), "ink"],
        ["active", uiText("In progress"), "busy"],
        ["succeeded", uiText("Succeeded"), "ok"],
        ["failed", uiText("Failed"), "bad"],
      ].map(([key, title, tone]) =>
        h(
          "div",
          { class: "stat", "data-tone": tone },
          h("span", {}, title),
          h("strong", {}, data.summary[key] || 0),
          h(
            "small",
            {},
            key === "active" ? uiText("Active queue") : uiText("Items you can access"),
          ),
        ),
      ),
    );
    const rows = (data.deployments || []).filter(
      (r) =>
        (!project.value || r.projectSlug === project.value) &&
        (!status.value ||
          (status.value === "running"
            ? ["queued", "running", "building", "deploying"].includes(r.status)
            : r.status === status.value)),
    );
    count.textContent = uiText("{0} releases · updated {1}", rows.length, when(data.updatedAt));
    if (!rows.length) {
      list.replaceChildren(
        empty(
          uiText("No releases match this view"),
          uiText("Connect a repository and deploy, or change the filters."),
          link(uiText("Applications"), "/projects", "btn primary"),
        ),
      );
      return;
    }
    const grid = table(
      [uiText("Application"), uiText("Commit / branch"), uiText("Status"), uiText("Created"), ""],
      rows.map((r) => [
        h(
          "div",
          {},
          link(
            r.projectName || r.projectSlug,
            projectUrl(r.projectSlug),
            "app-name", newTab,
          ),
          h("small", {}, r.runtime || "application"),
        ),
        h(
          "div",
          {},
          h("code", { class: "sha" }, short(r.revision || r.releaseId || r.id)),
          h("small", { class: "mono" }, r.branch || "—"),
        ),
        releaseBadge(r),
        h("small", {}, when(r.createdAt)),
        chevron(),
      ]),
      uiText("Deployment activity"),
    );
    grid.classList.add("mobile-cards");
    grid.querySelectorAll("tbody tr").forEach((r, i) => {
      r.dataset.deployment = rows[i].id;
      r.children[3].dataset.hideMobile = "true";
      r.children[4].dataset.hideMobile = "true";
      rowOpens(r, () =>
        window.open(projectUrl(rows[i].projectSlug), "_blank", "noopener"),
      );
    });
    list.replaceChildren(grid);
  };
  project.onchange = status.onchange = render;
  root.append(
    stats,
    h(
      "div",
      { class: "collection-tools" },
      h("div", { class: "filters" }, project, status),
      count,
    ),
    list,
  );
  render();
  ctx.poll(
    async () => {
      const next = await ctx.api.get("/api/deployments", { force: true });
      const now = JSON.stringify(next);
      if (now === signature) return;
      signature = now;
      data = next;
      if (ctx.active()) keepFocus(list, "tr[data-deployment]", "deployment", render);
    },
    () => (data.summary.active ? 4000 : 20000),
  );
}
async function activity(ctx) {
  const root = ctx.root;
  root.replaceChildren(
    heading(uiText("Activity"), uiText("Actions, users, projects and outcomes.")),
  );
  const data = await ctx.api.get("/api/audit");
  if (!ctx.active()) return;
  const search = h("input", {
    type: "search",
    placeholder: uiText("Search events, users or projects…"),
    "aria-label": uiText("Search activity"),
  });
  const count = h("span", { class: "collection-count" });
  const list = h("div", { class: "panel" });
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const rows = (data.events || []).filter((e) =>
      [e.action, e.actor, e.target, e.detail]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
    count.textContent = `${rows.length} events`;
    list.replaceChildren(
      rows.length
        ? table(
            [uiText("Event"), uiText("Details"), uiText("Actor"), uiText("Time")],
            rows.map((e) => [
              h(
                "div",
                {},
                h("strong", {}, e.action),
                h("small", {}, e.target || uiText("System")),
              ),
              h(
                "div",
                {},
                badge(
                  e.outcome || "recorded",
                  e.outcome === "success"
                    ? "success"
                    : ["failed", "error"].includes(e.outcome)
                      ? "danger"
                      : "neutral",
                ),
                h("small", {}, e.detail),
              ),
              h("code", {}, e.actor || "system"),
              h("small", {}, when(e.at)),
            ]),
            uiText("Audit activity"),
          )
        : empty(uiText("No events found"), uiText("Try a different search")),
    );
  };
  search.oninput = render;
  root.append(
    h(
      "div",
      { class: "collection-tools" },
      h("div", { class: "filters" }, search),
      count,
    ),
    list,
  );
  render();
}
async function overview(ctx) {
  const root = ctx.root;
  root.replaceChildren(
    heading(
      uiText("System at a glance"),
      uiText("Your self-hosted applications and infrastructure."),
    ),
  );
  const [projectData, doctor, feed] = await Promise.all([
    ctx.api.get("/api/projects"),
    ctx.api.get("/api/doctor"),
    ctx.api.get("/api/deployments"),
  ]);
  if (!ctx.active()) return;
  const projects = projectData.projects || [];
  const counts = { ready: 0, down: 0, pause: 0, building: 0, off: 0 };
  projects.forEach((p) => counts[projectStatus(p).id]++);
  root.append(
    h(
      "div",
      { class: "stat-strip" },
      ...[
        [uiText("Applications"), projects.length, "/projects", "ink"],
        [uiText("Live"), counts.ready, "/projects?status=ready", "ok"],
        [uiText("Needs attention"), counts.down, "/projects?status=down", "bad"],
        [uiText("In progress"), counts.building, "/projects?status=building", "busy"],
      ].map(([title, n, url, tone]) =>
        link(
          [
            h("span", {}, title),
            h("strong", {}, n),
            h("small", {}, uiText("View list "), icon("arrow")),
          ],
          url,
          "stat",
          { "data-tone": tone },
        ),
      ),
    ),
  );
  const appPanel = panel(
    uiText("Applications"),
    uiText("Check application status and open an app workspace to take action."),
  );
  if (projects.length) {
    const grid = table(
      [uiText("Application"), uiText("Pipeline"), uiText("Status"), ""],
      projects.slice(0, 7).map((p) => [
        h(
          "div",
          { class: "app-identity" },
          runtimeMark(p),
          h(
            "div",
            {},
            link(p.name, projectUrl(p.slug), "text-button app-name", newTab),
            h("small", {}, runtimeName(p)),
          ),
        ),
        track(pipelineStages(p)),
        statusBadge(p),
        chevron(),
      ]),
    );
    grid.classList.add("mobile-cards");
    grid.querySelectorAll("tbody tr").forEach((row, i) => {
      row.children[3].dataset.hideMobile = "true";
      rowOpens(row, () => projectWorkspace(ctx, projects[i]));
    });
    appPanel.append(grid);
  } else
    appPanel.append(
      empty(
        uiText("Start with your first application"),
        uiText("Connect a repository and create a release."),
        link(uiText("New application"), "/projects/new", "btn primary"),
      ),
    );
  const host = doctor.host || {};
  const cpu = Number(host.cpuPercent) || 0;
  const meters = [
    ["CPU", `${cpu.toFixed(1)}%`, "", cpu],
    [
      uiText("Memory"),
      bytes(host.memoryUsedBytes),
      host.memoryBytes ? `/ ${bytes(host.memoryBytes)}` : "",
      host.memoryBytes ? (100 * host.memoryUsedBytes) / host.memoryBytes : 0,
    ],
    [
      uiText("Disk"),
      bytes(host.diskUsedBytes),
      host.diskTotalBytes ? `/ ${bytes(host.diskTotalBytes)}` : "",
      host.diskTotalBytes ? (100 * host.diskUsedBytes) / host.diskTotalBytes : 0,
    ],
  ];
  const hosted = ctx.state.session.mode === "host";
  const resources = h(
    "section",
    { class: "panel" },
    h(
      "header",
      { class: "panel-head" },
      h("div", {}, h("h2", {}, uiText("Host health")), h("p", {}, uiText("The machine running your workspace."))),
      badge(hosted ? uiText("Host") : uiText("Sandbox"), hosted ? "success" : "neutral"),
    ),
    h(
      "div",
      { class: "host-title" },
      h("strong", {}, host.hostname || uiText("Host")),
      h(
        "small",
        {},
        `${host.platform || "—"} · Node ${doctor.portalNodeVersion || "—"}`,
      ),
    ),
    h(
      "div",
      { class: "metric-list" },
      ...meters.map(([name, value, total, percent]) =>
        h(
          "div",
          { class: "metric" },
          h(
            "div",
            { class: "metric-head" },
            h("span", {}, name),
            h("strong", {}, value, total && h("small", {}, total)),
          ),
          gauge(percent, `${name} ${Math.round(percent)}%`),
        ),
      ),
    ),
    h(
      "div",
      { class: "host-foot" },
      h("small", {}, uiText("Live host readings")),
      link(uiText("Manage host →"), "/setup", "btn ghost small"),
    ),
  );
  const releases = panel(
    uiText("Recent releases"),
    uiText("Latest releases from applications you can access."),
  );
  releases
    .querySelector("header")
    .append(link(uiText("View all →"), "/deployments", "btn ghost small"));
  releases.append(
    (feed.deployments || []).length
      ? h(
          "ol",
          { class: "timeline" },
          ...(feed.deployments || []).slice(0, 5).map((r) =>
            h(
              "li",
              { class: `${releaseTone(r)}${r.current ? " live" : ""}` },
              link(
                [
                  h(
                    "div",
                    {},
                    h("strong", {}, r.projectName),
                    h(
                      "small",
                      { class: "mono" },
                      short(r.revision || r.id),
                      " · ",
                      r.branch,
                    ),
                  ),
                  h(
                    "div",
                    { class: "actions" },
                    releaseBadge(r),
                    h("small", {}, when(r.createdAt)),
                  ),
                ],
                projectUrl(r.projectSlug), "", newTab,
              ),
            ),
          ),
        )
      : empty(
          uiText("Your first release starts here."),
          uiText("History appears when you deploy."),
        ),
  );
  const history = panel(uiText("Resource history"), uiText("CPU and memory over time"));
  const chart = h("div", { class: "panel-body chart" });
  const controls = h("div", { class: "actions" });
  history.querySelector("header").append(controls);
  history.append(chart);
  root.append(
    h(
      "div",
      { class: "stack" },
      h(
        "div",
        { class: "split" },
        h("div", { class: "stack" }, appPanel, releases),
        h(
          "div",
          { class: "stack" },
          resources,
          panel(
            uiText("Workspace readiness"),
            uiText("Prepare your host for a release"),
            h(
              "div",
              { class: "compact-list" },
              ...[
                [
                  uiText("Git identity"),
                  doctor.git?.identity ? uiText("Configured") : uiText("View setup"),
                  "/setup",
                ],
                [
                  uiText("Host tools"),
                  uiText("{0} installed", (doctor.tools || []).filter((t) => t.status === "Installed").length),
                  "/setup",
                ],
                ["CLI & AI", uiText("Connect your tools"), "/settings/account"],
              ].map(([name, detail, url]) =>
                link(
                  [
                    h("div", {}, h("strong", {}, name), h("small", {}, detail)),
                    icon("arrow"),
                  ],
                  url,
                  "list-row",
                ),
              ),
            ),
          ),
        ),
      ),
      history,
    ),
  );
  const loadHistory = async (days) => {
    controls
      .querySelectorAll("button")
      .forEach((b) =>
        b.classList.toggle("primary", Number(b.dataset.range) === days),
      );
    try {
      const data = await ctx.api.get("/api/metrics?range=" + days);
      if (!ctx.active()) return;
      chart.replaceChildren(resourceChart(data.samples || []));
    } catch (e) {
      chart.replaceChildren(h("p", { class: "muted" }, e.message));
    }
  };
  for (const days of [1, 7, 30]) {
    const b = button(uiText("{0}d", days), () => loadHistory(days), "small");
    b.dataset.range = days;
    controls.append(b);
  }
  void loadHistory(7);
}
function resourceChart(samples) {
  if (samples.length < 2)
    return empty(
      uiText("Collecting resource samples"),
      uiText("The chart appears after two samples. See current values under Host health."),
    );
  const left = 36,
    right = 996,
    top = 10,
    bottom = 178;
  const x = (i) => left + (i * (right - left)) / Math.max(1, samples.length - 1);
  const y = (v) =>
    bottom - (Math.min(100, Math.max(0, Number(v) || 0)) * (bottom - top)) / 100;
  const chart = svg("svg", {
    viewBox: "0 0 1000 200",
    role: "img",
    "aria-label": uiText("CPU and memory history"),
    preserveAspectRatio: "none",
  });
  for (const tick of [0, 25, 50, 75, 100]) {
    chart.append(
      svg("line", { class: "grid", x1: left, x2: right, y1: y(tick), y2: y(tick) }),
      svg("text", { class: "axis", x: 0, y: y(tick) + 3 }, `${tick}%`),
    );
  }
  const defs = svg("defs");
  const fade = svg(
    "linearGradient",
    { id: "cpu-fade", x1: 0, y1: 0, x2: 0, y2: 1 },
    svg("stop", { offset: "0%", "stop-color": "var(--ok)", "stop-opacity": 0.28 }),
    svg("stop", { offset: "100%", "stop-color": "var(--ok)", "stop-opacity": 0 }),
  );
  defs.append(fade);
  chart.append(defs);
  const cpuPoints = samples.map((s, i) => `${x(i)},${y(s.cpuPercent)}`);
  chart.append(
    svg("polygon", {
      points: `${left},${bottom} ${cpuPoints.join(" ")} ${right},${bottom}`,
      fill: "url(#cpu-fade)",
    }),
  );
  for (const [key, tone] of [
    ["memoryPercent", "var(--busy)"],
    ["cpuPercent", "var(--ok)"],
  ]) {
    chart.append(
      svg("polyline", {
        fill: "none",
        stroke: tone,
        "stroke-width": 2,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
        "vector-effect": "non-scaling-stroke",
        points: samples.map((s, i) => `${x(i)},${y(s[key])}`).join(" "),
      }),
    );
  }
  const dot = (tone) => {
    const mark = h("i");
    mark.style.background = tone;
    return mark;
  };
  return h(
    "div",
    {},
    chart,
    h(
      "div",
      { class: "chart-legend" },
      h("span", {}, dot("var(--ok)"), "CPU"),
      h("span", {}, dot("var(--busy)"), uiText("Memory")),
      h("span", {}, uiText("Sampled from the host")),
    ),
  );
}
