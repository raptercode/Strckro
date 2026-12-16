import { uiText } from "../core/i18n.js";
import { domainsPane } from "./domains.js";
import { createPoller } from "../core/polling.js";
import {
  h,
  icon,
  link,
  button,
  submit,
  field,
  form,
  check,
  badge,
  panel,
  empty,
  track,
  runtimeMark,
  short,
  when,
  skeleton,
} from "../core/dom.js";
import {
  projectStatus,
  pipelineStages,
  progressSummary,
  rollbackConfirmation,
  restartConfirmation,
  stopConfirmation,
  isOff,
  runtimeName,
  syncPayload,
  isWorker,
  storageSummary,
} from "../core/model.js";
import { secretReveal } from "../core/overlays.js";
import { logoName } from "../core/runtimes.js";
import {
  parseEnvironmentDocument,
  updateEnvironmentDocument,
  mergeEnvironmentDocument,
  ENVIRONMENT_MAX_BYTES,
} from "../environment-editor.js";
const pathFor = (p) => "/api/projects/" + encodeURIComponent(p.slug);
export async function mount(ctx) {
  const { projects } = await ctx.api.get("/api/projects");
  if (!ctx.active()) return;
  const initial = projects.find(item => item.slug === ctx.route.slug);
  if (!initial) throw new Error(uiText("Application not found."));
  const initialTab = ctx.route.url.searchParams.get("tab") || "deploy";
  let project = initial, tabVersion = 0;
  const meta = h("div", { class: "workspace-meta" });
  const actions = h("div", { class: "actions" });
  const body = h("div", { class: "stack" });
  ctx.root.replaceChildren(
    link("← Applications", "/projects", "text-button"),
    h("header", { class: "panel-head" }, h("h1", {}, initial.name), actions),
    meta, body,
  );
  // The track and status stay in the header, whichever tab is open.
  const paintMeta = () => {
    const status = projectStatus(project);
    meta.replaceChildren(
      h(
        "div",
        { class: "track-block" },
        track(pipelineStages(project), { large: true }),
        h(
          "div",
          { class: "track-legend" },
          h("span", {}, uiText("Source")),
          h("span", {}, uiText("Build")),
          h("span", {}, uiText("Serving")),
        ),
      ),
      h(
        "div",
        { class: "meta-id" },
        runtimeMark(logoName(project)),
        h(
          "div",
          { class: "meta-stack" },
          badge(status.phase || status.label, status.tone),
          h(
            "small",
            { class: "mono" },
            project.slug,
            " · ",
            runtimeName(project),
          ),
        ),
      ),
    );
  };
  paintMeta();
  const panes = h("div", { class: "dialog-pane", role: "tabpanel" });
  panes.id = `application-pane-${initial.slug}`;
  const tabs = h("nav", {
    class: "tabs",
    role: "tablist",
    "aria-label": uiText("Application sections"),
  });
  let dirty = false,
    secretCleanup = () => {};
  const validTabs = [
    ["deploy", uiText("Deploy"), ctx.can("project.view", project)],
    [
      "environment",
      uiText("Environment"),
      ctx.can("env.read", project) || ctx.can("env.write", project),
    ],
    [
      "domains",
      uiText("Domains"),
      ctx.can("domains.manage", project) && !isWorker(project),
    ],
    // Docker Compose keeps its data in named volumes, so there is nothing to show for it.
    [
      "storage",
      uiText("Storage"),
      ctx.can("project.view", project) && project.runtime !== "docker-compose",
    ],
    ["nginx", "Nginx", ctx.master() && !isWorker(project)],
    ["releases", uiText("Releases"), ctx.can("logs.read", project)],
    ["automation", uiText("Automation"), ctx.can("project.configure", project)],
    ["notifications", uiText("Notifications"), ctx.master()],
  ].filter((x) => x[2]);
  const reloadProject = async () => {
    const list = await ctx.api.get("/api/projects", { force: true });
    const latest = list.projects.find((p) => p.slug === project.slug);
    if (latest) project = latest;
    if (ctx.active()) paintMeta();
    listener?.(project);
    return project;
  };
  // While something runs for this application, keep reading it. The header,
  // the open tab and the lists follow; logs are only opened when asked for.
  let listener = null,
    watching = false,
    announce = false,
    watchTimer = 0;
  const running = () => projectStatus(project).id === "building";
  const watch = (announceEnd = false) => {
    announce ||= announceEnd;
    if (watching) return;
    watching = true;
    const tick = async () => {
      if (!ctx.active()) {
        watching = false;
        return;
      }
      if (!document.hidden) await reloadProject().catch(() => {});
      if (ctx.active() && running()) {
        watchTimer = setTimeout(tick, 2000);
        return;
      }
      watching = false;
      document.dispatchEvent(new CustomEvent("strckro:projects-changed"));
      if (announce && ctx.active()) {
        announce = false;
        const summary = progressSummary(project);
        if (summary) ctx.toast(summary.label, summary.failed);
      }
    };
    watchTimer = setTimeout(tick, 1200);
  };
  const hooks = {
    watch,
    listen: (fn) => {
      listener = fn;
    },
  };
  const select = async (id, force = false) => {
    if (
      !force &&
      dirty &&
      !(await ctx.confirm(
        uiText("Discard unsaved changes?"),
        uiText("Unsaved values will be lost."),
        uiText("Discard changes"),
      ))
    )
      return;
    ctx.locate(ctx.route.url.pathname + "?tab=" + encodeURIComponent(id), { replace: true });
    dirty = false;
    ctx.dirty(false);
    secretCleanup();
    secretCleanup = () => {};
    listener = null;
    const version = ++tabVersion;
    tabs.querySelectorAll("button").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === id);
      b.setAttribute("aria-selected", String(b.dataset.tab === id));
      b.tabIndex = b.dataset.tab === id ? 0 : -1;
    });
    panes.setAttribute(
      "aria-labelledby",
      `application-tab-${initial.slug}-${id}`,
    );
    skeleton(panes);
    try {
      const body = h("div", { class: "stack" });
      const active = () => ctx.active() && version === tabVersion;
      if (id === "deploy")
        await deployPane(
          ctx,
          project,
          body,
          () => select("environment"),
          reloadProject,
          hooks,
        );
      if (id === "environment")
        secretCleanup = await environmentPane(ctx, project, body, (value) => {
          dirty = value;
          ctx.dirty(value);
        });
      if (id === "domains")
        await domainsPane(ctx, project, body, {
          reload: reloadProject,
          isOpen: active,
        });
      if (id === "nginx") {
        const editor = field(uiText("Advanced Nginx settings"), "directives", {
          type: "textarea", value: project.nginxDirectives || "", rows: 12,
          placeholder: "client_max_body_size 32M;\nproxy_read_timeout 120s;",
        });
        editor.control.addEventListener("input", () => {
          dirty = editor.control.value !== (project.nginxDirectives || "");
          ctx.dirty(dirty);
        });
        body.append(form(async values => {
          const result = await ctx.api.post(pathFor(project) + "/nginx", { directives: values.directives });
          project = result.project;
          dirty = false;
          ctx.dirty(false);
          ctx.toast(result.detail);
        }, editor, h("details", { class: "disclosure" },
          h("summary", {}, uiText("Supported directives")),
          h("p", {}, "Sizes: client_max_body_size. Timeouts in seconds: client_body_timeout, client_header_timeout, send_timeout, keepalive_timeout, proxy_connect_timeout, proxy_read_timeout, proxy_send_timeout. On/off: proxy_buffering, proxy_request_buffering, gzip, server_tokens. Integers: gzip_comp_level, gzip_min_length.")),
          submit(uiText("Save Nginx settings"))));
      }
      if (id === "storage") await storagePane(ctx, project, body);
      if (id === "releases")
        releasePane(ctx, project, body, {
          current: () => project,
          reload: reloadProject,
          refresh: () => select("releases", true),
          watch,
        });
      if (id === "automation")
        await automationPane(ctx, project, body, () =>
          select("automation", true),
        );
      if (id === "notifications")
        await hooksPane(ctx, project, body, () =>
          select("notifications", true),
        );
      if (active()) panes.replaceChildren(body);
    } catch (e) {
      if (ctx.active() && version === tabVersion)
        panes.replaceChildren(
          h("p", { class: "error", role: "alert" }, e.message),
          button(uiText("Try again"), () => select(id, true)),
        );
    }
  };
  for (const [id, label] of validTabs) {
    const b = button(label, () => select(id), "ghost");
    b.dataset.tab = id;
    b.id = `application-tab-${initial.slug}-${id}`;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", panes.id);
    tabs.append(b);
  }
  tabs.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const choices = [...tabs.querySelectorAll("button")];
    const current = choices.indexOf(document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? choices.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : choices.length - 1)) %
            choices.length;
    choices[next]?.focus();
    choices[next]?.click();
  });
  body.append(tabs, panes);
  ctx.onDispose(() => {
    secretCleanup();
    clearTimeout(watchTimer);
    dirty = false;
  });
  actions.append(
    ctx.can("project.configure", project) &&
      link(
        uiText("Edit application"),
        `/projects/${encodeURIComponent(project.slug)}/edit`,
        "btn secondary",
      ),
    ctx.can("logs.read", project) &&
      link(
        uiText("Runtime logs"),
        `/projects/${encodeURIComponent(project.slug)}/logs`,
        "btn secondary",
      ),
    ctx.master() &&
      button(
        uiText("Delete application"),
        async () => {
          if (
            !(await ctx.confirm(
              uiText("Delete {0}?", project.name),
              uiText("This stops the service, deletes releases and environment variables, and removes domains and webhooks. This cannot be undone.") +
                (project.storagePath
                  ? uiText(" Files in persistent storage ({0}) will also be deleted.", project.storagePath)
                  : ""),
              uiText("Delete permanently"),
              project.name,
            ))
          )
            return;
          await ctx.api.delete(pathFor(project));
          ctx.dirty(false);
          ctx.toast(uiText("Application deleted"));
          await ctx.go("/projects", { replace: true, force: true });
        },
        "danger",
      ),
  );
  void select(
    validTabs.some((x) => x[0] === initialTab) ? initialTab : validTabs[0]?.[0],
    true,
  );
  if (running()) watch();

}
async function deployPane(ctx, p, root, environment, reloadProject, hooks) {
  const config = await ctx.api.get(pathFor(p) + "/deploy-configuration", {
    ttl: 0,
  });
  const cfg = config.configuration || {};
  const progress = h("div", { class: "progress-line", role: "status" });
  const offNote = h("div", { class: "notice off-note", role: "status", hidden: true });
  const actions = [];
  let power = null;
  const busy = () => projectStatus(p).id === "building";
  const guard = () => {
    if (busy())
      throw new Error(uiText("An operation is running for this app. Wait for it to finish."));
  };
  // After anything that changes the application: read it again, tell the lists,
  // and keep watching only when a deployment may have started.
  const settle = async (watch) => {
    await reloadProject().catch(() => {});
    document.dispatchEvent(new CustomEvent("strckro:projects-changed"));
    if (watch !== undefined) hooks.watch(watch);
  };
  const paint = (latest) => {
    Object.assign(p, latest);
    const summary = progressSummary(p);
    progress.hidden = !summary;
    progress.className =
      "progress-line" +
      (summary?.active ? " active" : "") +
      (summary?.failed ? " failed" : "");
    progress.replaceChildren(
      ...(summary
        ? [
            h("i", { class: "led" }),
            h("strong", {}, summary.label),
            summary.active && h("small", {}, uiText("Auto update")),
            ctx.can("logs.read", p) &&
              summary.jobId &&
              button(
                summary.recovered || summary.rollingBack
                  ? uiText("View failed deployment")
                  : uiText("View details"),
                () => openJobLog(ctx, summary.jobId, p.name),
                "ghost small",
              ),
          ]
        : []),
    );
    offNote.hidden = !isOff(p);
    offNote.textContent = isOff(p)
      ? uiText("This application is turned off. Its domains answer 502 and deploys are paused until you turn it on.")
      : "";
    if (power) power.textContent = isOff(p) ? uiText("Turn on") : uiText("Turn off");
    // The button helper re-enables a button when its handler ends; this runs after.
    setTimeout(() => {
      for (const control of actions) {
        const blocked = control.dataset.needsOn === "true" && isOff(p);
        control.disabled = busy() || blocked;
        control.title = busy()
          ? uiText("Operation in progress")
          : blocked
            ? uiText("Turn the application on first")
            : "";
      }
    }, 0);
  };
  hooks.listen(paint);
  root.append(
    progress,
    offNote,
    h(
      "dl",
      { class: "key-values" },
      ...Object.entries({
        Source: p.repository,
        Branch: p.branch,
        Runtime: cfg.runtime,
        Dependencies: cfg.packageManager,
        Lockfile: cfg.lockfile?.name,
        Build: cfg.buildScript,
        Start: cfg.startScript,
        "Active release": short(p.deployment?.activeReleaseId),
      }).flatMap(([key, value]) => [
        h("dt", {}, key),
        h("dd", {}, value || "—"),
      ]),
    ),
  );
  const note = ctx.can("env.read", p)
    ? uiText("{0} saved environment keys", p.environment?.keys?.length || 0)
    : uiText("Use the environment saved on the server");
  root.append(
    h(
      "div",
      { class: "notice" },
      note,
      uiText(" · Environment changes take effect on the next deployment"),
    ),
    h(
      "div",
      { class: "actions" },
      (ctx.can("env.read", p) || ctx.can("env.write", p)) &&
        button(uiText("Manage environment"), environment),
    ),
  );
  if (ctx.can("deploy.start", p)) {
    const sync = button(uiText("Sync latest"), async () => {
      guard();
      const result = await ctx.api.post("/api/projects/sync", {
        ...syncPayload(p),
        retryDeployment: true,
      });
      ctx.toast(
        result.sync?.detail ||
          result.project?.sync?.detail ||
          uiText("Source synced"),
      );
      await settle(false);
    });
    const create = button(
      uiText("Create release"),
      async () => {
        guard();
        if (p.sync?.status !== "synced")
          throw new Error(uiText("Sync the source before deploying"));
        if (
          !isWorker(p) &&
          !p.environment?.keys?.length &&
          ctx.can("env.read", p)
        )
          throw new Error(
            uiText("Web services require at least one environment variable. Save it under Environment first."),
          );
        if (
          !(await ctx.confirm(
            uiText("Create a release?"),
            uiText("{0} · {1}. Build separately and check health before switching the active release.", p.name, short(p.sync?.revision)),
            uiText("Create release"),
          ))
        )
          return;
        const result = await ctx.api.post(pathFor(p) + "/deploy");
        ctx.toast(
          result.activation === "queued" ? uiText("Deployment queued") : uiText("Release created"),
        );
        await settle(true);
      },
      "primary",
      { "data-needs-on": "true" },
    );
    const restart =
      p.runtime !== "docker-compose" &&
      p.deployment?.activeReleaseId &&
      button(uiText("Restart app"), async () => {
        guard();
        if (
          !(await ctx.confirm(
            uiText("Restart {0}?", p.name),
            restartConfirmation(p),
            uiText("Restart app"),
          ))
        )
          return;
        try {
          await ctx.api.post(pathFor(p) + "/restart", {
            confirm: true,
            releaseId: p.deployment.activeReleaseId,
          });
          ctx.toast(uiText("Restarted with the current release and environment"));
        } finally {
          // The application is read again even when the request failed.
          await settle();
        }
      }, "secondary", { "data-needs-on": "true" });
    // Off keeps releases, ENV, storage and domains; only the running service stops.
    power =
      p.deployment?.activeReleaseId &&
      button(isOff(p) ? uiText("Turn on") : uiText("Turn off"), async () => {
        guard();
        const turningOff = !isOff(p);
        if (
          turningOff &&
          !(await ctx.confirm(
            uiText("Turn off {0}?", p.name),
            stopConfirmation(p),
            uiText("Turn off"),
          ))
        )
          return;
        try {
          await ctx.api.post(pathFor(p) + (turningOff ? "/stop" : "/start"), {
            ...(turningOff ? { confirm: true } : {}),
            releaseId: p.deployment.activeReleaseId,
          });
          ctx.toast(
            turningOff
              ? uiText("Application turned off · domains answer 502")
              : uiText("Application turned on"),
          );
        } finally {
          await settle();
        }
      });
    actions.push(sync, create);
    if (restart) actions.push(restart);
    if (power) actions.push(power);
    root.append(
      h("div", { class: "form-actions" }, sync, create, restart, power),
    );
  }
  paint(p);
}
async function openJobLog(ctx, jobId, name) {
  const { job } = await ctx.api.get("/api/jobs/" + encodeURIComponent(jobId), {
    force: true,
  });
  trackJob(ctx, job, name);
}
async function environmentPane(ctx, p, root, setDirty) {
  const base = pathFor(p),
    mayRead = ctx.can("env.read", p),
    mayWrite = ctx.can("env.write", p);
  const meta = await ctx.api.get(base + "/environment/metadata", { ttl: 0 });
  let revision = meta.environment.revision;
  if (!mayRead) {
    const keys = meta.environment.keys || [];
    root.append(
      h(
        "div",
        { class: "notice" },
        uiText("This account cannot read environment values. Saving updates only the specified keys."),
      ),
      h("small", {}, uiText("Keys: "), keys.join(", ") || uiText("No environment variables")),
    );
    const f = form(
      async (values) => {
        await ctx.api.patch(base + "/environment", {
          revision,
          set: { [values.key]: values.value },
          unset: [],
        });
        revision = (
          await ctx.api.get(base + "/environment/metadata", { ttl: 0 })
        ).environment.revision;
        setDirty(false);
        ctx.toast(uiText("Environment saved"));
        f.reset();
      },
      field(uiText("Key name"), "key", { required: true, pattern: "[A-Z_][A-Z0-9_]*" }),
      field(uiText("Value (leave blank to save an empty value)"), "value", {
        type: "password",
        autocomplete: "new-password",
      }),
      mayWrite && submit(uiText("Save key")),
    );
    if (mayWrite) root.append(f);
    return () => {
      f.querySelectorAll("input").forEach((i) => (i.value = ""));
    };
  }
  const data = await ctx.api.get(base + "/environment", { ttl: 0 });
  let saved = data.environment?.content || "",
    mode = "file",
    documentText = saved;
  const editor = field(".env document", "environment", {
    type: "textarea",
    rows: 13,
    value: saved,
    spellcheck: false,
    autocomplete: "off",
    readOnly: !mayWrite,
  });
  editor.control.classList.add("code");
  const rows = h("div", { class: "env-rows" });
  const filter = h("input", {
    type: "search",
    placeholder: uiText("Filter key names…"),
    "aria-label": uiText("Filter environment keys"),
  });
  const section = h("div");
  const status = h(
    "small",
    { role: "status" },
    uiText("Saved values apply to the next release."),
  );
  const list = [];
  const head = h(
    "div",
    { class: "env-head", "aria-hidden": "true" },
    h("span", {}, "KEY"),
    h("span", {}, "VALUE"),
    h("span"),
  );
  const hint = h(
    "p",
    { class: "muted env-empty" },
    mayWrite
      ? uiText("No keys yet. Select Add key to begin.")
      : uiText("No saved environment variables"),
  );
  // The column header, the empty hint and the filter follow how many rows exist.
  const sync = () => {
    head.hidden = !list.length;
    hint.hidden = !!list.length;
    filter.hidden = list.length <= 6;
    if (filter.hidden && filter.value) {
      filter.value = "";
      list.forEach((x) => (x.row.hidden = false));
    }
  };
  const collect = () => {
    if (mode === "file")
      return parseEnvironmentDocument(editor.control.value).content;
    const variables = list
      .map((row) => ({ key: row.key.value.trim(), value: row.value.value }))
      .filter((v) => v.key || v.value);
    return updateEnvironmentDocument(documentText, variables);
  };
  const changed = () => {
    setDirty(true);
    status.textContent = uiText("You have unsaved changes");
  };
  editor.control.oninput = changed;
  const addRow = (variable = { key: "", value: "" }) => {
    const key = h("input", {
      "aria-label": uiText("ENV key"),
      value: variable.key,
      placeholder: "KEY",
      readOnly: !mayWrite,
      spellcheck: false,
    });
    const value = h("input", {
      "aria-label": uiText("ENV value"),
      value: variable.value,
      placeholder: uiText("Value"),
      readOnly: !mayWrite,
      autocomplete: "off",
      spellcheck: false,
    });
    const row = h("div", { class: "env-row" }, key, value);
    const entry = { key, value, row };
    key.oninput = value.oninput = changed;
    const remove = button(
      icon("close"),
      () => {
        list.splice(list.indexOf(entry), 1);
        row.remove();
        sync();
        changed();
      },
      "icon",
      { "aria-label": uiText("Remove environment key") },
    );
    if (mayWrite) row.append(remove);
    list.push(entry);
    rows.append(row);
    sync();
  };
  const setMode = (next) => {
    documentText = collect();
    mode = next;
    if (mode === "file") {
      editor.control.value = documentText;
      section.replaceChildren(editor);
    } else {
      list.length = 0;
      rows.replaceChildren();
      parseEnvironmentDocument(documentText).variables.forEach(addRow);
      // With nothing saved yet, start with a blank KEY / VALUE pair so the
      // fields are visible. It is ignored on save until something is typed.
      if (mayWrite && !list.length) addRow();
      section.replaceChildren(
        filter,
        head,
        rows,
        hint,
        mayWrite &&
          button(
            [icon("plus"), uiText("Add key")],
            () => {
              addRow();
              changed();
              list.at(-1).key.focus();
            },
            "small",
          ),
      );
      sync();
    }
    fileBtn.setAttribute("aria-pressed", String(mode === "file"));
    rowBtn.setAttribute("aria-pressed", String(mode === "rows"));
  };
  filter.oninput = () =>
    list.forEach((x) => {
      x.row.hidden = !x.key.value
        .toLowerCase()
        .includes(filter.value.toLowerCase());
    });
  const modeButton = (label, target, pressed) =>
    h(
      "button",
      {
        type: "button",
        "aria-pressed": String(pressed),
        onclick: () => setMode(target),
      },
      label,
    );
  const fileBtn = modeButton(uiText("Entire .env file"), "file", true);
  const rowBtn = modeButton(uiText("Individual keys"), "rows", false);
  const upload = h("input", {
    type: "file",
    hidden: true,
    accept: ".env,text/plain",
    "aria-label": uiText("Import environment"),
  });
  upload.onchange = async () => {
    try {
      const file = upload.files?.[0];
      if (!file) return;
      if (file.size > ENVIRONMENT_MAX_BYTES)
        throw new Error(uiText("Environment files must be 128 KB or smaller"));
      documentText = mergeEnvironmentDocument(collect(), await file.text());
      mode = "file";
      editor.control.value = documentText;
      section.replaceChildren(editor);
      fileBtn.setAttribute("aria-pressed", "true");
      rowBtn.setAttribute("aria-pressed", "false");
      changed();
    } catch (e) {
      ctx.toast(e.message, true);
    } finally {
      upload.value = "";
    }
  };
  const save = button(
    uiText("Save environment"),
    async () => {
      const content = collect();
      const latest = await ctx.api.get(base + "/environment/metadata", {
        ttl: 0,
      });
      if (latest.environment.revision !== revision)
        throw new Error(
          uiText("The environment was changed elsewhere. Close and reopen Environment to load the latest values."),
        );
      const result = await ctx.api.post(base + "/environment", {
        mode: "replace",
        content,
      });
      Object.assign(p, result.project);
      saved = content;
      documentText = content;
      revision = (await ctx.api.get(base + "/environment/metadata", { ttl: 0 }))
        .environment.revision;
      setDirty(false);
      status.textContent = uiText("Saved · applies on the next deployment");
      ctx.toast(uiText("Environment saved"));
    },
    "primary",
  );
  root.append(
    h(
      "p",
      { class: "muted" },
      uiText("Edit the file or individual keys. Use KEY= for an empty value or explicitly remove a key."),
    ),
    h(
      "div",
      { class: "actions spread" },
      h(
        "div",
        { class: "segmented", role: "group", "aria-label": uiText("Environment editor mode") },
        fileBtn,
        rowBtn,
      ),
      mayWrite &&
        h(
          "div",
          { class: "actions" },
          button(uiText("Import .env"), () => upload.click(), "small"),
          save,
        ),
    ),
    upload,
    status,
    section,
  );
  section.append(editor);
  return () => {
    saved = "";
    documentText = "";
    editor.control.value = "";
    list.forEach((x) => (x.value.value = ""));
  };
}
// Persistent storage: where it is, whether the live release uses it and how much is in it. Read-only;
// the Mount path itself is set in the application form. The wording lives in storageSummary().
async function storagePane(ctx, p, root) {
  const base = pathFor(p) + "/storage";
  const view = h("div", { class: "stack" });
  const edit =
    ctx.can("project.configure", p) &&
    link(
      p.storagePath ? uiText("Edit mount path") : uiText("Set mount path"),
      `/projects/${encodeURIComponent(p.slug)}/edit/repository`,
      "btn secondary",
    );
  const paint = (data) => {
    const summary = storageSummary(data);
    if (!summary.configured) {
      view.replaceChildren(
        empty(
          uiText("Persistent storage is not configured"),
          uiText("Files written inside a release, such as ./uploads, are lost on deployment or rollback. Set a mount path to keep them outside releases."),
          edit || undefined,
        ),
      );
      return;
    }
    const measure = button(uiText("Measure again"), async () => {
      paint(await ctx.api.get(base, { ttl: 0, force: true }));
    });
    view.replaceChildren(
      panel(
        uiText("Persistent storage"),
        uiText("Directory stored outside releases"),
        h(
          "div",
          { class: "panel-body stack" },
          h(
            "div",
            { class: "actions" },
            badge(summary.label, summary.tone),
            h("small", {}, summary.meaning),
          ),
          h(
            "dl",
            { class: "key-values" },
            ...summary.rows.flatMap(([key, value, mono]) => [
              h("dt", {}, key),
              h("dd", { class: mono ? "mono" : "" }, value),
            ]),
          ),
          summary.simulated &&
            h(
              "div",
              { class: "notice" },
              uiText("Simulated sandbox data"),
            ),
          summary.uncounted &&
            h(
              "div",
              { class: "notice warning" },
              uiText("Could not measure directory size. Large directories may need another attempt."),
            ),
          h(
            "small",
            {},
            uiText("Size includes actual files and excludes symlink targets. Deleting the app also deletes its storage."),
          ),
          h("div", { class: "actions" }, measure, edit),
        ),
      ),
    );
  };
  paint(await ctx.api.get(base, { ttl: 0 }));
  root.append(view);
}
function releasePane(ctx, p, root, { current, reload, refresh, watch }) {
  const releases = p.deployment?.releases || [];
  if (!releases.length) {
    root.append(empty(uiText("No releases yet"), uiText("Deploy to start release history.")));
    return;
  }
  const live = releases.find((r) => r.id === p.deployment.activeReleaseId);
  root.append(
    ...releases.map((r) => {
      // Two releases can carry the same commit; say so, since it will not change.
      const sameCommit =
        r.id !== live?.id && !!r.revision && r.revision === live?.revision;
      return panel(
        uiText("Release {0}", short(r.id)),
        `${short(r.revision)} · ${when(r.createdAt)}`,
        h(
          "div",
          { class: "panel-body stack" },
          h(
            "div",
            { class: "actions" },
            badge(
              r.id === live?.id ? uiText("Live") : r.status,
              r.status === "failed"
                ? "danger"
                : r.id === live?.id
                  ? "success"
                  : "neutral",
            ),
            sameCommit &&
              h("small", {}, uiText("Same commit as the active release")),
            button(uiText("View logs"), () => {
              const d = ctx.dialog(uiText("Release log"), { wide: true });
              d.body.append(
                h(
                  "pre",
                  { class: "code" },
                  (r.events || [])
                    .map(
                      (e) =>
                        `${when(e.at)} ${e.phase || e.status}: ${e.message || ""}`,
                    )
                    .join("\n") + (r.failureLog ? "\n\n" + r.failureLog : ""),
                ),
              );
            }),
            ctx.can("deploy.rollback", p) &&
              r.id !== live?.id &&
              r.status === "superseded" &&
              button(
                uiText("Rollback"),
                async () => {
                  const latest = current();
                  if (projectStatus(latest).id === "building")
                    throw new Error(uiText("An operation is running for this app. Wait for it to finish."));
                  if (
                    !(await ctx.confirm(
                      uiText("Roll back release"),
                      rollbackConfirmation(latest, r.id),
                      uiText("Roll back"),
                    ))
                  )
                    return;
                  const result = await ctx.api.post(
                    pathFor(latest) + "/rollback",
                    { releaseId: r.id },
                  );
                  ctx.toast(
                    result.activation === "queued" ||
                      result.activation === "pending"
                      ? uiText("Rollback queued")
                      : uiText("Rolled back to release {0}", short(r.id)),
                  );
                  await reload().catch(() => {});
                  document.dispatchEvent(
                    new CustomEvent("strckro:projects-changed"),
                  );
                  watch(true);
                  await refresh();
                },
                "secondary",
              ),
          ),
        ),
      );
    }),
  );
}
async function automationPane(ctx, p, root, refresh) {
  const auto = p.autoSync || {};
  root.append(
    h(
      "p",
      { class: "muted" },
      uiText("Check source every five minutes or trigger a GitHub or Actions hook after CI succeeds."),
    ),
    h(
      "div",
      { class: "actions" },
      badge(
        auto.enabled ? uiText("Auto deploy enabled") : uiText("Manual deployments"),
        auto.enabled ? "success" : "neutral",
      ),
      button(
        auto.enabled ? uiText("Disable auto deploy") : uiText("Enable auto deploy"),
        async () => {
          if (
            !(await ctx.confirm(
              uiText("Change auto deploy?"),
              auto.enabled
                ? uiText("Stop automatic source checks and deployments")
                : uiText("New commits may deploy after Git sync"),
              uiText("Confirm"),
            ))
          )
            return;
          await ctx.api.post(pathFor(p) + "/auto-sync", {
            enabled: !auto.enabled,
          });
          Object.assign(
            p,
            (await ctx.api.get("/api/projects", { force: true })).projects.find(
              (x) => x.slug === p.slug,
            ),
          );
          await refresh();
        },
        "primary",
      ),
    ),
  );
  for (const [kind, label] of [
    ["github-webhook", "GitHub push webhook"],
    ["actions-hook", "GitHub Actions hook"],
  ])
    root.append(
      panel(
        label,
        uiText("Tokens and secrets are shown only at creation. Keep them in a secret manager."),
        h(
          "div",
          { class: "panel-body actions" },
          button(uiText("Create / rotate secret"), async () => {
            if (
              !(await ctx.confirm(
                uiText("Create a new secret?"),
                uiText("The current secret for {0} will stop working.", label),
                uiText("Regenerate"),
              ))
            )
              return;
            const r = await ctx.api.post(pathFor(p) + "/" + kind, {
              action: "rotate",
            });
            secretReveal(label, JSON.stringify(r, null, 2));
          }),
          button(
            uiText("Disable hook"),
            async () => {
              if (
                await ctx.confirm(
                  uiText("Disable hook?"),
                  uiText("Stop accepting requests through {0}", label),
                  uiText("Close"),
                )
              ) {
                await ctx.api.post(pathFor(p) + "/" + kind, {
                  action: "disable",
                });
                ctx.toast(uiText("Hook disabled"));
              }
            },
            "danger",
          ),
        ),
      ),
    );
}
async function hooksPane(ctx, p, root, refresh) {
  const data = await ctx.api.get("/api/notification-hooks");
  const hooks = (data.hooks || []).filter((x) => x.projectSlug === p.slug);
  root.append(
    ...hooks.map((x) =>
      h(
        "div",
        { class: "list-row" },
        h("div", {}, h("strong", {}, x.name), h("small", {}, x.provider)),
        button(
          uiText("Delete"),
          async () => {
            if (await ctx.confirm(uiText("Delete notification hook?"), x.name, uiText("Delete"))) {
              await ctx.api.delete("/api/notification-hooks/" + x.id);
              await refresh();
            }
          },
          "danger",
        ),
      ),
    ),
  );
  if (!data.vaultReady) {
    root.append(h("p", { class: "notice" }, uiText("Credential vault unavailable")));
    return;
  }
  root.append(
    form(
      async (v) => {
        await ctx.api.post("/api/notification-hooks", {
          ...v,
          projectSlug: p.slug,
          events: ["deployment.succeeded", "deployment.failed"],
        });
        ctx.toast(uiText("Notification hook saved"));
        await refresh();
      },
      field(uiText("Hook name"), "name", { required: true }),
      field(uiText("Provider"), "provider", {
        choices: ["discord", "google-chat", "slack", "generic"],
      }),
      field("Webhook URL", "endpoint", {
        type: "url",
        required: true,
        autocomplete: "off",
      }),
      submit(uiText("Add notification hook")),
    ),
  );
}
export function trackJob(ctx, initial, title, onComplete = () => {}) {
  const d = ctx.dialog(title + " · deployment", { wide: true });
  const status = h("div");
  const output = h("pre", {
    class: "code logs-output",
    tabIndex: 0,
    "aria-label": uiText("Deployment log"),
  });
  d.body.append(status, output);
  d.actions.append(
    link(uiText("Deployment history"), "/deployments", "btn secondary"),
    button(uiText("Close"), () => d.close(true)),
  );
  const paint = (job) => {
    status.replaceChildren(
      badge(
        job.status,
        job.status === "succeeded"
          ? "success"
          : job.status === "failed"
            ? "danger"
            : "pending",
      ),
    );
    output.textContent =
      (job.events || [])
        .map(
          (e) =>
            when(e.at) + " " + (e.phase || e.status) + ": " + (e.message || ""),
        )
        .join("\n") + (job.failureLog ? "\n" + job.failureLog : "");
  };
  const poller = createPoller({
    load: () =>
      ctx.api
        .get("/api/jobs/" + encodeURIComponent(initial.id), { force: true })
        .then((r) => r.job),
    render: (job) => {
      paint(job);
      if (!["queued", "running"].includes(job.status)) {
        ctx.api.invalidate("/api/projects");
        void Promise.resolve(onComplete(job)).catch((e) =>
          ctx.toast(e.message, true),
        );
        ctx.toast(
          job.status === "succeeded"
            ? uiText("Deployment completed")
            : uiText("Deployment finished with status ") + job.status,
          job.status !== "succeeded",
        );
      }
    },
    terminal: (job) => !["queued", "running"].includes(job.status),
    visible: () => !document.hidden,
    interval: 2000,
    onError: (e) =>
      status.replaceChildren(
        h("p", { class: "error" }, e.message),
        button(uiText("Try again"), () => poller.run()),
      ),
  });
  d.onClosed = () => poller.stop();
  ctx.onDispose(() => poller.stop());
  paint(initial);
  if (["queued", "running"].includes(initial.status)) poller.start();
  return d;
}
