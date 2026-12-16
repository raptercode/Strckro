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
  runtimeMark,
  short,
  when,
} from "../core/dom.js";
import { picker } from "../core/picker.js";
import {
  runtimes,
  frameworkLabel,
  frameworkAllowed,
  frameworksFor,
  frameworkPatch,
  detectionPatch,
  logoName,
} from "../core/runtimes.js";
import {
  slugify,
  syncPayload,
  validateService,
  isWorker,
  runtimeName,
  sourceCredentials,
  sourceIsLocked,
  defaultSourceCredential,
} from "../core/model.js";
export async function mount(ctx) {
  return ctx.route.id === "logs" ? logs(ctx) : projectForm(ctx);
}
const defaults = {
  name: "",
  slug: "",
  repository: "",
  branch: "main",
  directory: "/",
  runtime: "node",
  nodeMajor: 24,
  nodePackageManager: "auto",
  buildScript: "build",
  startScript: "start",
  serviceType: "web",
  autoPort: true,
  healthCheckEnabled: true,
  healthCheckPath: "/",
  pythonMode: "script",
  pythonEntry: "main.py",
  pythonInstall: "requirements",
  pythonRequirements: "requirements.txt",
  phpMode: "server",
  phpDocroot: "public",
  phpRouter: "",
  phpInstall: "composer",
  goPackage: ".",
  composeFile: "compose.yaml",
  composeService: "",
  storagePath: "",
};
async function projectForm(ctx) {
  const editing = !!ctx.route.slug;
  const key = "strckro.projectDraft." + (ctx.route.slug || "new");
  let stored;
  try {
    stored = JSON.parse(sessionStorage.getItem(key) || "null");
  } catch {}
  let project = null;
  if (editing) {
    project = (await ctx.api.get("/api/projects")).projects.find(
      (p) => p.slug === ctx.route.slug,
    );
    if (!project) {
      ctx.root.replaceChildren(
        empty(uiText("App not found"), uiText("The app may have been deleted or you may lack access.")),
      );
      return;
    }
    if (!ctx.can("project.configure", project)) {
      ctx.root.replaceChildren(
        empty(uiText("You cannot edit this app"), uiText("Contact your organization administrator.")),
      );
      return;
    }
  }
  const orgs = (ctx.state.access?.organizations || []).filter(
    (o) =>
      ctx.master() ||
      o.permissions.includes(editing ? "project.configure" : "project.create"),
  );
  if (!editing && !orgs.length) {
    ctx.root.replaceChildren(
      empty(uiText("You cannot create apps"), uiText("Contact your organization administrator.")),
    );
    return;
  }
  let draft = {
    ...defaults,
    ...(project ? syncPayload(project) : {}),
    ...(stored || {}),
  };
  if (editing) {
    draft.slug = project.slug;
    draft.serviceType = project.serviceType || "web";
    if (project.serviceType === "worker" && project.deployment?.activeReleaseId)
      draft.runtime = project.runtime;
  }
  if (!draft.organizationId) {
    draft.organizationId = orgs[0]?.id;
    draft.organization = orgs[0]?.name;
  }
  const sourceLocked =
    editing &&
    !ctx.master() &&
    !!(project.credentialId || project.sshKeyId) &&
    !ctx.can("credentials.use", project);
  const runtimeLocked =
    editing && isWorker(project) && !!project.deployment?.activeReleaseId;
  const save = (patch) => {
    draft = { ...draft, ...patch };
    sessionStorage.setItem(key, JSON.stringify(draft));
  };
  const route = (step) =>
    editing
      ? `/projects/${encodeURIComponent(ctx.route.slug)}/edit${step === 1 ? "" : step === 2 ? "/repository" : "/review"}`
      : "/projects/new" +
        (step === 1 ? "" : step === 2 ? "/repository" : "/review");
  const steps = h(
    "nav",
    { class: "steps", "aria-label": uiText("Application setup steps") },
    ...[uiText("Identity"), uiText("Source & runtime"), uiText("Review")].map((label, index) =>
      link(
        [h("span", { class: "step-number" }, index + 1), label],
        route(index + 1),
        `step-link ${ctx.route.step === index + 1 ? "active" : ""}`,
      ),
    ),
    h(
      "p",
      { class: "step-note" },
      uiText("Changes are saved on the host when you confirm the Review step. Your draft stays in this tab."),
    ),
  );
  const body = h("section", { class: "panel" });
  ctx.root.replaceChildren(
    heading(
      editing ? uiText("Edit {0}", project.name) : uiText("New application"),
      editing
        ? uiText("Edit the configuration and sync the source again.")
        : uiText("Connect a repository and choose how to run the app."),
      link(uiText("Cancel"), "/projects", "btn secondary"),
    ),
    h("div", { class: "form-layout" }, steps, body),
  );
  if (ctx.route.step === 1) {
    const name = field(uiText("Application name"), "name", {
      value: draft.name,
      required: true,
      maxLength: 80,
      placeholder: "Storefront",
    });
    const slug = field("Slug", "slug", {
      value: draft.slug,
      required: true,
      pattern: "[a-z][a-z0-9-]{0,62}",
      maxLength: 63,
      readOnly: editing,
      hint: uiText("Used for the service name and release directory. Locked after creation."),
    });
    let manual = !!draft.slug;
    slug.control.oninput = () => {
      manual = true;
    };
    name.control.oninput = () => {
      if (!manual && !editing) slug.control.value = slugify(name.control.value);
    };
    const org = field(uiText("Organization"), "organizationId", {
      choices: orgs.map((o) => [o.id, o.name]),
      value: draft.organizationId,
      required: true,
      disabled: editing && !ctx.master(),
    });
    const type = field(uiText("Service type"), "serviceType", {
      choices: [
        ["web", uiText("Web / API — HTTP endpoint")],
        ["worker", uiText("Worker — background process")],
      ],
      value: draft.serviceType,
      disabled: editing,
      hint: uiText("Web services receive HTTP on a port. Workers have no domain or HTTP health endpoint."),
    });
    const f = form(
      async (v) => {
        const organizationId = org.control.value;
        save({
          ...v,
          slug: editing ? project.slug : v.slug,
          organizationId,
          organization: orgs.find((o) => o.id === organizationId)?.name,
          serviceType: editing ? project.serviceType || "web" : v.serviceType,
        });
        ctx.dirty(false);
        await ctx.go(route(2));
      },
      h(
        "div",
        { class: "form-heading" },
        h("h2", {}, uiText("Application identity")),
        h("p", {}, uiText("Name your app, select an organization and choose a service type.")),
      ),
      name,
      slug,
      org,
      type,
      h("div", { class: "form-actions" }, submit(uiText("Continue to source →"))),
    );
    f.addEventListener("input", () => ctx.dirty(true));
    body.append(f);
    return;
  }
  if (ctx.route.step === 2) {
    if (!draft.name || !draft.slug) {
      await ctx.go(route(1), { replace: true, force: true });
      return;
    }
    const credentialData = ctx.can("credentials.use", {
      organizationId: draft.organizationId,
    })
      ? await ctx.api.get(
          "/api/credentials?organizationId=" +
            encodeURIComponent(draft.organizationId),
        )
      : { credentials: [] };
    const credentials = credentialData.credentials || [];
    const boundLocked =
      sourceLocked || sourceIsLocked(ctx.state.access, project, credentials);
    const source = h("div", { class: "stack" });
    const runtimeArea = h("div", { class: "stack" });
    const repo = field(uiText("Repository URL"), "repository", {
      value: draft.repository,
      required: true,
      maxLength: 500,
      placeholder: "https://github.com/org/app.git",
      readOnly: boundLocked,
      hint: uiText("Supports HTTPS and git@ URLs. The protocol is selected from the URL."),
    });
    const branch = field(uiText("Branch"), "branch", {
      value: draft.branch,
      required: true,
    });
    const directory = field(uiText("App directory"), "directory", {
      value: draft.directory,
      required: true,
      placeholder: "/apps/web",
      readOnly: boundLocked,
    });
    const credential = field(uiText("Git credential"), "credentialId", {
      choices: [
        ["", uiText("Public repository / no token")],
        ...sourceCredentials(
          ctx.state.access,
          credentials,
          draft.organizationId,
        ).map((c) => [c.id, `${c.name} · ${c.host}`]),
      ],
      value: draft.credentialId || "",
      disabled: boundLocked,
    });
    const chooseDefault = () => {
      if (boundLocked) return;
      const defaultCredential = defaultSourceCredential(
        ctx.state.access,
        credentials,
        draft.organizationId,
        repo.control.value,
        credentialData.defaultCredentialId,
      );
      const current = credentials.find(
        (c) => c.id === credential.control.value,
      );
      let host;
      try {
        host = new URL(repo.control.value).hostname;
      } catch {}
      if (current && current.host !== host) credential.control.value = "";
      if (!credential.control.value && defaultCredential)
        credential.control.value = defaultCredential.id;
      credential.control.disabled = repo.control.value
        .trim()
        .startsWith("git@");
    };
    repo.control.addEventListener("change", chooseDefault);
    chooseDefault();
    const protocol = () =>
      repo.control.value.trim().startsWith("git@") ? "ssh" : "https";
    const requestSpec = () => ({
      organizationId: draft.organizationId,
      repository: repo.control.value.trim(),
      protocol: protocol(),
      credentialId: sourceLocked
        ? project.credentialId || ""
        : credential.control.value,
      branch: branch.control.value,
      directory: directory.control.value,
    });
    const settings = h("div", { class: "stack" });
    // A folder inside the app that survives deploys, rollbacks and restarts. Docker Compose keeps
    // its data in named volumes instead, so the box is hidden for that runtime.
    const storageField = field(uiText("Mount path (optional)"), "storagePath", {
      value: draft.storagePath || "",
      placeholder: "uploads",
      maxLength: 160,
      hint: uiText("Directory to preserve across deployments and restarts, such as uploads or public/uploads. Applies on the next deployment."),
    });
    const storageBox = h(
      "fieldset",
      {},
      h("legend", {}, uiText("Persistent storage")),
      h("div", { class: "stack" }, storageField),
    );
    const note = h("small", { role: "status", class: "detect-note" });
    const found = h("div", { class: "detected", hidden: true });
    const branchList = h("datalist", { id: "repository-branches" });
    let detection = null;
    let missing = new Set(); // optional runtimes the host does not have
    let picks = 0; // the user's own choices: detection must never undo one
    const fresh = (spec) =>
      ctx.active() && JSON.stringify(requestSpec()) === JSON.stringify(spec);
    const setNote = (state, text) => {
      note.dataset.state = state;
      note.textContent = text;
    };
    const keepRuntime = () => {
      for (const input of settings.querySelectorAll("[name]"))
        if (input.type === "checkbox") draft[input.name] = input.checked;
        else draft[input.name] = input.value;
    };
    const runtimeOptions = () =>
      Object.entries(runtimes).map(([value, spec]) => {
        const unavailable = missing.has(value);
        const seen = detection?.candidates?.some((c) => c.runtime === value);
        return {
          value,
          label: spec.label,
          detail: spec.detail,
          mark: () => runtimeMark(spec.logo),
          disabled: unavailable,
          title: unavailable ? uiText("Not installed on this host") : undefined,
          tag: unavailable ? uiText("Not installed") : seen ? uiText("Detected") : undefined,
        };
      });
    const frameworkOptions = (selectedRuntime) => {
      const seen = (detection?.candidates || [])
        .filter((c) => c.runtime === selectedRuntime && c.framework)
        .map((c) => c.framework);
      return [
        {
          value: "",
          label: uiText("No framework"),
          detail: uiText("Runtime only"),
          mark: () => runtimeMark(runtimes[selectedRuntime]?.logo),
        },
        ...frameworksFor(selectedRuntime).map(({ name, label }) => ({
          value: name,
          label,
          detail: seen.includes(name) ? uiText("Detected from repository") : uiText("Manual selection"),
          mark: () => runtimeMark(name),
          tag: seen.includes(name) ? uiText("Detected") : undefined,
        })),
      ];
    };
    const runtimePicker = picker({
      label: uiText("Runtime"),
      name: "runtime",
      value: draft.runtime,
      options: runtimeOptions(),
      disabled: runtimeLocked,
      onChange: (value) => {
        picks++;
        keepRuntime();
        draft.runtime = value;
        applyCandidate(value);
        paintRuntime();
        ctx.dirty(true);
      },
    });
    const frameworkPicker = picker({
      label: uiText("Framework (optional)"),
      name: "framework",
      value: draft.framework || "",
      options: frameworkOptions(draft.runtime),
      disabled: runtimeLocked,
      hint: uiText("Choose manually or detect from the repository."),
      onChange: (value) => {
        picks++;
        keepRuntime();
        draft.framework = value;
        Object.assign(draft, frameworkPatch(value, draft));
        paintRuntime();
        ctx.dirty(true);
      },
    });
    const paintPickers = () => {
      const selectedRuntime = runtimePicker.value;
      runtimePicker.setOptions(runtimeOptions());
      if (!frameworkAllowed(frameworkPicker.value, selectedRuntime))
        frameworkPicker.value = "";
      draft.framework = frameworkPicker.value;
      frameworkPicker.setOptions(frameworkOptions(selectedRuntime));
      frameworkPicker.hidden = !frameworksFor(selectedRuntime).length;
    };
    // Switching runtime applies what detection found for that runtime, if anything.
    const applyCandidate = (selectedRuntime) => {
      const candidate = detection?.candidates?.find(
        (c) => c.runtime === selectedRuntime,
      );
      if (candidate) {
        Object.assign(draft, detectionPatch(candidate, selectedRuntime), {
          framework: candidate.framework || "",
        });
        frameworkPicker.value = draft.framework;
      }
      paintPickers();
    };
    const renderDetected = () => {
      const name = detection?.recommendedRuntime;
      found.hidden = !name;
      if (!name) return;
      const framework = detection.recommendedFramework;
      const paths = (detection.evidence || []).map((item) => item.path);
      found.replaceChildren(
        runtimeMark(framework || runtimes[name]?.logo),
        h(
          "div",
          {},
          h(
            "strong",
            {},
            uiText("Detected "),
            framework ? frameworkLabel(framework) : runtimes[name]?.label,
            " · ",
            runtimes[name]?.label,
          ),
          h(
            "small",
            {},
            [detection.notice, paths.join(" · ")].filter(Boolean).join(" · "),
          ),
        ),
      );
    };
    const paintRuntime = () => {
      settings.replaceChildren();
      const selected = runtimePicker.value;
      draft.runtime = selected;
      storageBox.hidden = selected === "docker-compose";
      if (["node", "bun"].includes(selected)) {
        if (selected === "node")
          settings.append(
            h(
              "div",
              { class: "form-columns" },
              field(uiText("Node major"), "nodeMajor", {
                choices: [20, 22, 24, 26],
                value: draft.nodeMajor,
              }),
              field(uiText("Package manager"), "nodePackageManager", {
                choices: [
                  ["auto", uiText("Auto (from lockfile)")],
                  ["npm", "npm"],
                  ["pnpm", "pnpm"],
                ],
                value: draft.nodePackageManager,
              }),
            ),
          );
        settings.append(
          h(
            "div",
            { class: "form-columns" },
            field(uiText("Build script"), "buildScript", {
              value: draft.buildScript ?? "",
              hint: uiText("Package script name. Leave blank to skip the build."),
            }),
            field(uiText("Start script"), "startScript", {
              value: draft.startScript || "start",
              required: true,
            }),
          ),
        );
      }
      if (selected === "go")
        settings.append(
          field(uiText("Go package"), "goPackage", {
            value: draft.goPackage || ".",
            required: true,
            hint: uiText("Directory containing the main package, such as . or ./cmd/server"),
          }),
        );
      if (selected === "python")
        settings.append(
          h(
            "div",
            { class: "form-columns" },
            field(uiText("Run type"), "pythonMode", {
              choices: isWorker(draft)
                ? ["script"]
                : ["script", "asgi", "wsgi"],
              value: isWorker(draft) ? "script" : draft.pythonMode,
            }),
            field(uiText("Entry file / module"), "pythonEntry", {
              value: draft.pythonEntry || "main.py",
              required: true,
            }),
          ),
          field(uiText("Dependencies"), "pythonInstall", {
            choices: ["requirements", "project", "none"],
            value: draft.pythonInstall,
          }),
          field(uiText("Requirements path"), "pythonRequirements", {
            value: draft.pythonRequirements || "requirements.txt",
          }),
        );
      if (selected === "php")
        settings.append(
          field(uiText("Run mode"), "phpMode", {
            choices: [
              ["server", "PHP built-in server"],
              ["artisan", "Laravel / artisan"],
              ["spark", "CodeIgniter / spark"],
            ],
            value: draft.phpMode,
          }),
          field(uiText("Document root"), "phpDocroot", {
            value: draft.phpDocroot || "public",
          }),
          field(uiText("Router file (optional)"), "phpRouter", {
            value: draft.phpRouter || "",
          }),
          field(uiText("Dependencies"), "phpInstall", {
            choices: ["composer", "none"],
            value: draft.phpInstall,
          }),
        );
      if (selected === "docker-compose")
        settings.append(
          field(uiText("Compose file"), "composeFile", {
            value: draft.composeFile || "compose.yaml",
            required: true,
          }),
          field(uiText("Compose service"), "composeService", {
            value: draft.composeService || "web",
            required: true,
          }),
          h(
            "p",
            { class: "notice warning" },
            uiText("Use a trusted Compose repository. It must pass the host policy before activation."),
          ),
        );
    };
    // Detection fills the form, unless the user chose something in the meantime.
    const applyDetection = (result, startedAt, quiet) => {
      detection = result;
      const name = result.recommendedRuntime;
      if (name && !runtimeLocked && startedAt === picks) {
        keepRuntime();
        const candidate =
          result.candidates?.find((c) => c.runtime === name) || result;
        Object.assign(draft, detectionPatch(candidate, name), {
          runtime: name,
          framework: result.recommendedFramework || "",
        });
        runtimePicker.value = draft.runtime;
        frameworkPicker.value = draft.framework;
        paintRuntime();
        ctx.dirty(true);
        if (!quiet)
          ctx.toast(
            uiText("Selected {0}", frameworkLabel(draft.framework) || runtimes[name]?.label),
          );
      }
      paintPickers();
      renderDetected();
      setNote(
        "",
        name
          ? startedAt === picks
            ? ""
            : uiText("Runtime detected. Your selection was kept. Change the runtime to use the detected settings.")
          : result.notice || uiText("Runtime could not be detected. Select it manually."),
      );
    };
    const detectNow = async ({ quiet, startedAt = picks }) => {
      const spec = requestSpec();
      setNote("busy", uiText("Reading repository metadata…"));
      try {
        const result = await ctx.api.post("/api/projects/runtime-detect", spec);
        if (!fresh(spec)) return false;
        applyDetection(result.detection || {}, startedAt, quiet);
        return true;
      } catch (error) {
        if (fresh(spec))
          setNote("error", uiText("Automatic detection failed: {0}", error.message));
        throw error;
      }
    };
    // Branches first (so the right branch is scanned), then the runtime.
    const inspect = async ({ quiet }) => {
      const spec = requestSpec();
      const startedAt = picks;
      setNote("busy", uiText("Fetching branches and detecting the app…"));
      let names;
      try {
        const result = await ctx.api.post("/api/git/branches", spec);
        names = (result.branches || []).map((b) =>
          typeof b === "string" ? b : b.name,
        );
        if (!names.length) throw new Error(uiText("This repository has no selectable branches."));
      } catch (error) {
        if (ctx.active() && JSON.stringify(requestSpec()) === JSON.stringify(spec))
          setNote("error", uiText("Could not read repository: {0}", error.message));
        if (!quiet) throw error;
        return false;
      }
      if (!ctx.active()) return false;
      branchList.replaceChildren(...names.map((n) => h("option", { value: n })));
      branch.control.setAttribute("list", branchList.id);
      const wanted = names.includes(branch.control.value)
        ? branch.control.value
        : names.includes("main")
          ? "main"
          : names[0];
      branch.control.value = wanted;
      if (!quiet) ctx.toast(uiText("Found {0} branches", names.length));
      if (runtimeLocked) {
        setNote("", "");
        return true;
      }
      try {
        return await detectNow({ quiet, startedAt });
      } catch (error) {
        if (!quiet) throw error;
        return false;
      }
    };
    // Typing or pasting an HTTPS repository URL inspects it on its own.
    const autoInspect = { timer: 0, key: "", running: false, pending: false };
    const specKey = () =>
      JSON.stringify([
        draft.organizationId,
        repo.control.value.trim(),
        protocol(),
        credential.control.value,
      ]);
    const schedule = (delay = 450) => {
      if (boundLocked) return;
      clearTimeout(autoInspect.timer);
      autoInspect.timer = setTimeout(async () => {
        const value = repo.control.value.trim();
        if (!/^https:\/\/[^\s]+\.git(?:$|[?#])/.test(value)) return;
        if (!repo.control.checkValidity()) return;
        if (autoInspect.running) {
          autoInspect.pending = true;
          return;
        }
        const key = specKey();
        if (autoInspect.key === key) return;
        autoInspect.running = true;
        autoInspect.key = key;
        try {
          if (!(await inspect({ quiet: true }))) autoInspect.key = "";
        } finally {
          autoInspect.running = false;
          if (autoInspect.pending) {
            autoInspect.pending = false;
            schedule(0);
          }
        }
      }, delay);
    };
    ctx.onDispose(() => clearTimeout(autoInspect.timer));
    repo.control.addEventListener("input", () => schedule());
    repo.control.addEventListener("paste", () => schedule(60));
    credential.control.addEventListener("change", () => {
      autoInspect.key = "";
      schedule(60);
    });
    paintRuntime();
    paintPickers();
    // Optional runtimes the host lacks are shown, but cannot be chosen.
    void ctx.api
      .get("/api/doctor")
      .then((report) => {
        missing = new Set(
          (report.tools || [])
            .filter(
              (tool) =>
                ["go", "python", "php"].includes(tool.id) &&
                tool.status === "Missing",
            )
            .map((tool) => tool.id),
        );
        if (ctx.active()) paintPickers();
      })
      .catch(() => {});
    const detect = button(
      uiText("Detect application"),
      async () => {
        if (repo.control.reportValidity()) await detectNow({ quiet: false });
      },
      "secondary",
      { disabled: boundLocked || runtimeLocked },
    );
    const branches = button(
      uiText("Fetch branches"),
      async () => {
        if (repo.control.reportValidity()) await inspect({ quiet: false });
      },
      "secondary",
      { disabled: boundLocked },
    );
    source.append(
      h(
        "div",
        { class: "form-heading" },
        h("h2", {}, uiText("Source")),
        h("p", {}, draft.name, " · ", draft.organization),
      ),
      boundLocked &&
        h(
          "p",
          { class: "notice" },
          uiText("The credential is bound to the original source. This account cannot change the repository or credential."),
        ),
      repo,
      credential,
      branch,
      directory,
      h("div", { class: "actions" }, branches, detect),
      note,
      branchList,
    );
    runtimeArea.append(
      h(
        "div",
        { class: "form-heading" },
        h("h2", {}, uiText("Runtime configuration")),
        h(
          "p",
          {},
          isWorker(draft)
            ? uiText("Workers do not use an HTTP port or domain.")
            : uiText("Configure installation, build and startup."),
        ),
      ),
      found,
      runtimePicker,
      frameworkPicker,
      settings,
      storageBox,
    );
    let port, auto, health, healthPath;
    if (!isWorker(draft)) {
      port = field(uiText("Internal port"), "port", {
        type: "number",
        min: 1024,
        max: 65535,
        value: draft.port || "",
        readOnly: draft.autoPort !== false,
      });
      auto = check(
        uiText("Choose an available port automatically"),
        "autoPort",
        draft.autoPort !== false,
      );
      auto.querySelector("input").onchange = (e) => {
        port.control.readOnly = e.target.checked;
      };
      health = check(
        uiText("Check HTTP before activation"),
        "healthCheckEnabled",
        draft.healthCheckEnabled !== false,
        uiText("Accept a 2xx or 3xx response on loopback"),
      );
      healthPath = field(uiText("Health path"), "healthCheckPath", {
        value: draft.healthCheckPath || "/",
      });
      runtimeArea.append(
        h(
          "fieldset",
          {},
          h("legend", {}, uiText("HTTP service")),
          h("div", { class: "stack" }, auto, port, health, healthPath),
        ),
      );
    }
    const f = form(
      async (v, f) => {
        const values = {
          ...draft,
          ...v,
          ...requestSpec(),
          runtime: runtimePicker.value,
          framework: frameworkPicker.value,
          serviceType: draft.serviceType,
          autoPort: isWorker(draft) ? false : !!f.elements.autoPort?.checked,
          healthCheckEnabled: isWorker(draft)
            ? false
            : !!f.elements.healthCheckEnabled?.checked,
          nodeMajor: Number(v.nodeMajor || draft.nodeMajor || 24),
          storagePath:
            runtimePicker.value === "docker-compose"
              ? ""
              : String(v.storagePath ?? draft.storagePath ?? "")
                  .trim()
                  .replace(/^\.\//, "")
                  .replace(/\/+$/, ""),
        };
        if (boundLocked) {
          values.repository = project.repository;
          values.directory = project.directory;
          values.credentialId = project.credentialId || "";
          values.sshKeyId = project.sshKeyId || "";
        }
        values.port =
          isWorker(draft) || values.autoPort
            ? null
            : Number(v.port || draft.port) || null;
        const error = validateService(values);
        if (error) throw new Error(error);
        save(values);
        ctx.dirty(false);
        await ctx.go(route(3));
      },
      h("div", { class: "split equal" }, source, runtimeArea),
      h(
        "div",
        { class: "form-actions" },
        link("← Identity", route(1), "btn secondary"),
        submit(uiText("Review configuration →")),
      ),
    );
    f.addEventListener("input", () => ctx.dirty(true));
    body.append(f);
    return;
  }
  if (!draft.repository) {
    await ctx.go(route(2), { replace: true, force: true });
    return;
  }
  const payload = {
    ...syncPayload(draft),
    nodeMajor: Number(draft.nodeMajor),
    port: draft.autoPort ? null : draft.port ? Number(draft.port) : null,
    buildScript: draft.buildScript ?? "",
    healthCheckEnabled: isWorker(draft)
      ? false
      : draft.healthCheckEnabled !== false,
  };
  delete payload.autoPort;
  delete payload.skipBuild;
  // Leaving storage blank on a project that never had it is "no change": omit the key so that a
  // member who may only sync source is not treated as reconfiguring the project.
  if (!payload.storagePath && !project?.storagePath) delete payload.storagePath;
  body.append(
    h(
      "div",
      { class: "panel-body stack" },
      h(
        "div",
        { class: "form-heading with-mark" },
        runtimeMark(logoName(draft)),
        h(
          "div",
          {},
          h("h2", {}, uiText("Review your application")),
          h(
            "p",
            {},
            uiText("Confirm settings and sync the source. Build and activation happen when you create a release."),
          ),
        ),
      ),
      h(
        "dl",
        { class: "key-values" },
        ...Object.entries({
          Name: draft.name,
          Slug: draft.slug,
          Organization: draft.organization,
          Service: draft.serviceType,
          Repository: draft.repository,
          Directory: draft.directory,
          Branch: draft.branch,
          Runtime: runtimeName(draft),
          Build: draft.buildScript || uiText("Skip build"),
          Start: draft.startScript,
          Storage:
            draft.runtime === "docker-compose" ? uiText("Named volumes") : draft.storagePath,
          Port: isWorker(draft)
            ? uiText("No HTTP endpoint")
            : draft.autoPort
              ? uiText("Auto")
              : draft.port,
          Health: isWorker(draft)
            ? uiText("Not applicable")
            : draft.healthCheckEnabled
              ? draft.healthCheckPath
              : uiText("Disabled"),
        }).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v || "—")]),
      ),
      h(
        "p",
        { class: "notice" },
        uiText("After syncing, open the app workspace to configure environment variables and create a release."),
      ),
      form(
        async () => {
          const error = validateService(payload);
          if (error) throw new Error(error);
          const result = await ctx.api.post("/api/projects/sync", payload);
          sessionStorage.removeItem(key);
          ctx.dirty(false);
          ctx.toast(
            result.project?.sync?.status === "synced"
              ? uiText("Settings saved and source synced")
              : result.project?.sync?.detail || uiText("Application saved"),
          );
          await ctx.go("/projects");
        },
        h(
          "div",
          { class: "form-actions" },
          link("← Source & runtime", route(2), "btn secondary"),
          submit(uiText("Save and sync source")),
        ),
      ),
    ),
  );
}
async function logs(ctx) {
  const p = (await ctx.api.get("/api/projects")).projects.find(
    (p) => p.slug === ctx.route.slug,
  );
  if (!p) {
    ctx.root.replaceChildren(
      empty(uiText("App not found"), uiText("Check the slug or your access permissions.")),
    );
    return;
  }
  const output = h(
    "pre",
    { class: "code logs-output", tabIndex: 0, "aria-label": uiText("Runtime logs") },
    uiText("Reading logs…"),
  );
  const unit = h("small", { class: "mono" });
  const notice = h("div", { class: "notice", hidden: true });
  const auto = check(
    uiText("Auto refresh"),
    "auto",
    true,
    uiText("Updates every five seconds while this tab is active."),
  );
  const runtime = panel(
    uiText("Runtime log"),
    uiText("Latest lines from the active release’s systemd unit."),
  );
  const load = async () => {
    const result = await ctx.api.get(
      "/api/projects/" + encodeURIComponent(p.slug) + "/logs",
      { force: true, ttl: 0 },
    );
    if (!ctx.active()) return;
    unit.textContent = result.unit || "";
    notice.hidden = !result.simulated && result.available !== false;
    notice.textContent = result.simulated
      ? uiText("Local sandbox — simulated host logs")
      : result.notice || uiText("Logs unavailable");
    const bottom =
      output.scrollTop + output.clientHeight >= output.scrollHeight - 4;
    output.textContent = result.lines?.join("\n") || uiText("No logs yet");
    if (bottom) output.scrollTop = output.scrollHeight;
  };
  runtime
    .querySelector("header")
    .append(
      button(icon("refresh"), load, "icon", { "aria-label": uiText("Refresh logs") }),
    );
  runtime.append(
    h(
      "div",
      { class: "panel-body stack" },
      h("div", { class: "actions spread" }, unit, auto),
      notice,
      output,
    ),
  );
  const history = panel(
    uiText("Release history"),
    uiText("Choose a release to view events and build output."),
  );
  history.append(
    ...(p.deployment?.releases || []).map((r) =>
      h(
        "div",
        { class: "list-row" },
        h(
          "div",
          {},
          h("strong", {}, short(r.id)),
          h("small", {}, short(r.revision), " · ", when(r.createdAt)),
        ),
        h(
          "div",
          { class: "actions" },
          badge(r.status, r.status === "failed" ? "danger" : "neutral"),
          button(
            uiText("Log"),
            () => {
              const d = ctx.dialog("Release " + short(r.id), { wide: true });
              d.body.append(
                h(
                  "pre",
                  { class: "code" },
                  (r.events || [])
                    .map(
                      (e) =>
                        `${when(e.at)} ${e.phase || e.status}: ${e.message || ""}`,
                    )
                    .join("\n") +
                    "\n" +
                    (r.failureLog || ""),
                ),
              );
            },
            "small",
          ),
        ),
      ),
    ),
  );
  if (!p.deployment?.releases?.length)
    history.append(empty(uiText("No releases yet"), uiText("History appears after deployment.")));
  ctx.root.replaceChildren(
    heading(
      p.name + " / Logs",
      p.slug + " · " + p.branch,
      link(uiText("Applications"), "/projects", "btn secondary"),
    ),
    h("div", { class: "split" }, runtime, history),
  );
  await load();
  ctx.poll(async () => {
    if (auto.querySelector("input").checked) await load();
  }, 5000);
}
