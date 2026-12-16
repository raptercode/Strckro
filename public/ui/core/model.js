import { language, uiText } from "./i18n.js";
import { runtimeLabel } from "./runtimes.js";
import { bytes } from "./dom.js";
export const groups = {
  workspace: {
    label: uiText("Workspace"),
    icon: "grid",
    links: [
      [uiText("Overview"), "/", "master"],
      [uiText("Applications"), "/projects"],
      [uiText("Deployments"), "/deployments"],
      [uiText("Activity"), "/activity", "audit.read"],
    ],
  },
  infrastructure: {
    label: uiText("Infrastructure"),
    icon: "server",
    links: [
      [uiText("Host & runtimes"), "/setup", "master"],
      [uiText("Databases"), "/databases", "database"],
      [uiText("Cloudflare Tunnel"), "/tunnel", "master"],
      [uiText("Mail (Beta)"), "/mail", "master"],
    ],
  },
  access: {
    label: uiText("Access"),
    icon: "key",
    links: [
      [uiText("Team & organizations"), "/members", "master"],
      [uiText("Git credentials"), "/credentials", "credentials"],
    ],
  },
  settings: {
    label: uiText("Settings"),
    icon: "settings",
    links: [
      [uiText("Account & CLI"), "/settings/account"],
      [uiText("System updates"), "/settings/updates", "master"],
      [uiText("Integrations"), "/settings/monitor", "master"],
    ],
  },
};
export function can(access, permission, project) {
  if (access?.user?.role === "master") return true;
  return (access?.organizations || []).some(
    (org) =>
      (!project || org.id === project.organizationId) &&
      org.permissions?.includes(permission),
  );
}
export function navigation(access) {
  return Object.entries(groups)
    .map(([id, group]) => ({
      ...group,
      id,
      links: group.links.filter(
        ([, path, permission]) =>
          !permission ||
          (permission === "master"
            ? access?.user?.role === "master"
            : permission === "credentials"
              ? [
                  "credentials.use",
                  "credentials.create",
                  "credentials.update",
                  "credentials.delete",
                ].some((p) => can(access, p))
              : permission === "database"
                ? ["database.read", "database.write"].some((p) => can(access, p))
                : can(access, permission)),
      ),
    }))
    .filter((g) => g.links.length);
}
export function routeFor(input) {
  const url = new URL(input, "http://local");
  const path = url.pathname;
  if (path === "/invite")
    return { id: "invite", module: "auth", group: "access", url };
  const flow = path.match(
    /^\/projects\/(?:new|([a-z][a-z0-9-]{0,62})\/edit)(?:\/(repository|review))?$/,
  );
  if (flow)
    return {
      id: "project-form",
      module: "project",
      group: "workspace",
      slug: flow[1] || "",
      step: flow[2] === "repository" ? 2 : flow[2] === "review" ? 3 : 1,
      url,
    };
  const application = path.match(/^\/projects\/([a-z][a-z0-9-]{0,62})\/manage$/);
  if (application) return { id: "application", module: "release", group: "workspace", slug: application[1], url };
  const logs = path.match(/^\/projects\/([a-z][a-z0-9-]{0,62})\/logs$/);
  if (logs)
    return {
      id: "logs",
      module: "project",
      group: "workspace",
      slug: logs[1],
      url,
    };
  const db = path.match(/^\/databases\/([a-f0-9-]{36})\/console$/i);
  if (db)
    return {
      id: "console",
      module: "infrastructure",
      group: "infrastructure",
      slug: db[1],
      url,
    };
  if (path === "/mail/setup")
    return {
      id: "mail-setup",
      module: "mail",
      group: "infrastructure",
      url,
      master: true,
    };
  const requestedSection = url.searchParams.get("section");
  const settings =
    path === "/settings"
      ? ["account", "updates", "monitor"].includes(requestedSection)
        ? requestedSection
        : "account"
      : path.match(/^\/settings\/(account|updates|monitor)$/)?.[1];
  if (settings && ["account", "updates", "monitor"].includes(settings))
    return {
      id: settings,
      module: "settings",
      group: "settings",
      url,
      master: settings !== "account",
    };
  const routes = {
    "/": ["overview", "workspace", "workspace", true],
    "/projects": ["projects", "workspace", "workspace"],
    "/deployments": ["deployments", "workspace", "workspace"],
    "/activity": ["activity", "workspace", "workspace"],
    "/setup": ["setup", "infrastructure", "infrastructure", true],
    "/databases": ["databases", "infrastructure", "infrastructure"],
    "/tunnel": ["tunnel", "tunnel", "infrastructure", true],
    "/mail": ["mail", "mail", "infrastructure", true],
    "/webmail": ["webmail", "mail", "infrastructure", true],
    "/members": ["members", "access", "access", true],
    "/credentials": ["credentials", "access", "access"],
  };
  const r = routes[path];
  return r
    ? { id: r[0], module: r[1], group: r[2], master: !!r[3], url }
    : { id: "not-found", group: "workspace", url };
}
// True while the owner has turned the application's service off.
export const isOff = (project) =>
  project.service?.enabled === false || project.runtimeStatus?.state === "off";
export function projectStatus(project) {
  const d = project.deployment || {},
    s = project.sync || {},
    release = d.releases?.[0];
  if (
    project.runtimeOperation?.status === "running" ||
    ["queued", "running"].includes(project.deploymentProgress?.status) ||
    ["deploying", "rolling_back", "awaiting_activation"].includes(d.state)
  )
    return {
      id: "building",
      label: uiText("In progress"),
      tone: "pending",
      phase: operationLabel(project),
    };
  // Turned off by the owner on purpose: neutral, not a fault.
  if (isOff(project))
    return { id: "off", label: uiText("Off"), tone: "neutral" };
  const recovered = recoveredAfterFailure(project);
  if (
    project.runtimeStatus?.state === "down" ||
    ["failed", "needs_ssh_key"].includes(s.status) ||
    d.state === "failed" ||
    (release?.status === "failed" && !recovered)
  )
    return { id: "down", label: uiText("Needs attention"), tone: "danger" };
  if (d.state === "active" && d.activeReleaseId)
    return { id: "ready", label: uiText("Live"), tone: "success" };
  return { id: "pause", label: uiText("Ready to release"), tone: "neutral" };
}
const phaseLabels = {
  source_copy: uiText("Preparing source"),
  dependencies: uiText("Installing dependencies"),
  install: uiText("Installing dependencies"),
  build: uiText("Building"),
  worker_preflight: uiText("Preparing worker without starting its process"),
  candidate_health: uiText("Checking candidate health"),
  docker_preflight: uiText("Checking Docker Compose"),
  health_check: uiText("Checking health"),
  health: uiText("Checking health"),
  host_activation: uiText("Activating on host"),
  activation: uiText("Activating release"),
  start: uiText("Starting service"),
};
const terminalLabels = {
  succeeded: uiText("Deployment succeeded"),
  failed: uiText("Deployment failed"),
  cancelled: uiText("Deployment cancelled"),
  interrupted: uiText("Deployment interrupted"),
};
// One line on where a deployment is: the phase it is in, or how it ended.
export function deployProgressLabel(progress = {}) {
  if (terminalLabels[progress.status]) return terminalLabels[progress.status];
  if (progress.status === "queued") return uiText("Queued for deployment");
  const label =
    phaseLabels[progress.phase] ||
    (progress.phase ? progress.phase.replaceAll("_", " ") : uiText("Preparing deployment"));
  if (progress.phaseStatus === "skipped") return label + uiText(" · skipped");
  return progress.phaseStatus === "passed" ? label + uiText(" · passed") : label;
}
// What the application shows about its latest deployment, or null if none.
// A rollback in progress, or a successful one after a failure, comes first.
export function progressSummary(project) {
  const progress = project.deploymentProgress;
  const rollingBack = project.deployment?.state === "rolling_back";
  if (!progress && !rollingBack) return null;
  const recovered = recoveredAfterFailure(project);
  const active =
    rollingBack || ["queued", "running"].includes(progress?.status);
  return {
    active,
    rollingBack,
    recovered,
    failed:
      !rollingBack &&
      !recovered &&
      ["failed", "interrupted"].includes(progress?.status),
    jobId: progress?.id || null,
    label: rollingBack
      ? uiText("Rolling back…")
      : recovered
        ? uiText("Rolled back to release {0}", String(project.deployment.activeReleaseId).slice(0, 8))
        : deployProgressLabel(progress),
  };
}
// The phase to show next to "In progress".
export function operationLabel(project) {
  const operation = project.runtimeOperation;
  if (operation?.status === "running")
    return operation.kind === "restart"
      ? uiText("Restarting application")
      : operation.kind === "stop"
        ? uiText("Turning off…")
        : operation.kind === "start"
          ? uiText("Turning on…")
          : uiText("Working");
  const summary = progressSummary(project);
  return summary?.active ? summary.label : "";
}
const releaseOf = (project, id) =>
  project.deployment?.releases?.find((release) => release.id === id);
const identity = (release) =>
  release
    ? `${release.id} (commit ${release.revision?.slice(0, 7) || uiText("Unknown")})`
    : uiText("Release not found");
// Both releases are named by id and commit; when the commit is the same the
// confirmation says so, because the visible commit will not change.
export function rollbackConfirmation(project, targetId) {
  const active = releaseOf(project, project.deployment?.activeReleaseId);
  const target = releaseOf(project, targetId);
  const same =
    active?.revision && active.revision === target?.revision
      ? uiText(" Both releases use the same commit. The commit ID will stay the same.")
      : "";
  return uiText("Roll back {0} from {1} to {2}?{3}", project.name, identity(active), identity(target), same);
}
// Restart reuses the deployed release and its ENV; the text names the release.
export function restartConfirmation(project) {
  const active = releaseOf(project, project.deployment?.activeReleaseId);
  return uiText("Restart the process from release {0}{1}? The app will stop briefly and use its deployed environment. Deploy again to build with updated environment variables.", String(project.deployment?.activeReleaseId || "").slice(0, 8), active?.revision ? ` · commit ${active.revision.slice(0, 12)}` : "");
}
// Turning off keeps releases, ENV, storage and domains; only the running service stops.
export function stopConfirmation(project) {
  const hosts = project.domains?.hosts?.length
    ? ` Its domains (${project.domains.hosts.join(", ")}) stay configured and will answer 502 until it is turned on.`
    : " Its domains, if any, stay configured and will answer 502 until it is turned on.";
  return uiText("This stops {0} and keeps it off after a reboot.{1} Releases, environment and storage are kept, and deploys are paused while it is off.", project.name, hosts);
}
// The three stations of a release: source → build → serving. Pure, so the
// list, the overview and the application sheet always agree with each other.
export function pipelineStages(project) {
  const d = project.deployment || {},
    s = project.sync || {},
    latest = d.releases?.[0],
    building = projectStatus(project).id === "building";
  const source =
    s.status === "synced"
      ? ["ok", "synced"]
      : ["failed", "needs_ssh_key"].includes(s.status)
        ? ["bad", s.status === "needs_ssh_key" ? "needs SSH key" : "sync failed"]
        : s.status === "syncing"
          ? ["busy", "syncing"]
          : ["idle", "not synced"];
  const build = building
    ? ["busy", "in progress"]
    : latest?.status === "failed" && !recoveredAfterFailure(project)
      ? ["bad", "failed"]
      : latest
        ? ["ok", "succeeded"]
        : ["idle", "no release yet"];
  const serving = isOff(project)
    ? ["idle", "off"]
    : project.runtimeStatus?.state === "down"
      ? ["bad", "down"]
      : d.state === "active" && d.activeReleaseId
        ? ["ok", "live"]
        : ["idle", "not live"];
  return [
    { key: "source", label: uiText("Source"), state: source[0], detail: uiText(source[1]) },
    { key: "build", label: uiText("Build"), state: build[0], detail: uiText(build[1]) },
    { key: "serving", label: uiText("Serving"), state: serving[0], detail: uiText(serving[1]) },
  ];
}
export const runtimeName = (project) => runtimeLabel(project);
export const slugify = (value) => {
  const result = String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return (/^[a-z]/.test(result) ? result : result ? "app-" + result : "").slice(
    0,
    63,
  );
};
export const isWorker = (project) => project.serviceType === "worker";
// What the Storage tab says about an application's persistent storage, from
// GET /api/projects/:slug/storage. Pure, so the wording can be tested.
export function storageSummary(data) {
  if (!data?.configured) return { configured: false };
  const { state, usage } = data;
  const meaning =
    state === "active"
      ? uiText("The active release links to this directory. Files persist through deployment, rollback and restart.")
      : state === "pending"
        ? data.deployed
          ? uiText("The active release will link to this directory on the next deployment.")
          : uiText("This directory will be created on the first deployment.")
        : data.notice || uiText("Could not read host status");
  return {
    configured: true,
    tone: state === "active" ? "success" : state === "pending" ? "pending" : "danger",
    label:
      state === "active"
        ? uiText("Active")
        : state === "pending"
          ? uiText("Awaiting next deployment")
          : uiText("Status unavailable"),
    meaning,
    rows: [
      [uiText("Mount path"), data.path, true],
      [uiText("Host directory"), data.directory, true],
      [uiText("Space used"), usage ? bytes(usage.bytes) : "—"],
      [uiText("Item count"), usage ? uiText("{0} items", usage.items.toLocaleString(language)) : "—"],
      [
        uiText("Available disk space"),
        usage ? uiText("{0} of {1}", bytes(usage.availableBytes), bytes(usage.totalBytes)) : "—",
      ],
    ],
    // The folder is there but counting failed or timed out.
    uncounted: data.available !== false && data.exists === true && !usage,
    simulated: data.simulated === true,
  };
}
export function validateService(draft) {
  if (
    isWorker(draft) &&
    !["node", "bun", "go", "python"].includes(draft.runtime)
  )
    return uiText("Workers support Node.js, Bun, Go and Python scripts.");
  if (
    isWorker(draft) &&
    draft.runtime === "python" &&
    (draft.pythonMode || "script") !== "script"
  )
    return uiText("Python workers require script mode.");
  return "";
}
export function syncPayload(project) {
  const result = { ...project };
  for (const key of [
    "sync",
    "deployment",
    "deploymentProgress",
    "runtimeStatus",
    "runtimeOperation",
    "environment",
    "domains",
    "autoSync",
    "createdAt",
    "updatedAt",
    "actionsHook",
    "githubWebhook",
  ])
    delete result[key];
  if (isWorker(result)) {
    result.port = null;
    result.healthCheckEnabled = false;
    result.healthCheckPath = "/";
  }
  return result;
}

export function sourceCredentials(access, credentials, organizationId) {
  if (!can(access, "credentials.use", { organizationId })) return [];
  return credentials.filter(
    (c) =>
      c.organizationId === organizationId ||
      (access?.user?.role === "master" && !c.organizationId),
  );
}
export function sourceIsLocked(access, project, credentials) {
  if (!project || access?.user?.role === "master") return false;
  if (project.sshKeyId) return true;
  if (!project.credentialId) return false;
  const credential = credentials.find((c) => c.id === project.credentialId);
  return (
    !can(access, "credentials.use", project) ||
    credential?.organizationId !== project.organizationId
  );
}
export function defaultSourceCredential(
  access,
  credentials,
  organizationId,
  repository,
  defaultId,
) {
  if (String(repository).startsWith("git@")) return null;
  let host;
  try {
    host = new URL(repository).hostname.toLowerCase();
  } catch {
    return null;
  }
  const items = sourceCredentials(access, credentials, organizationId).filter(
    (c) => c.host?.toLowerCase() === host,
  );
  return (
    items.find((c) => c.organizationId === organizationId && c.isDefault) ||
    items.find((c) => c.id === defaultId) ||
    null
  );
}
export function hasNewerSyncedRevision({
  syncStatus,
  syncRevision,
  deployedRevision,
}) {
  return (
    syncStatus === "synced" &&
    !!syncRevision &&
    syncRevision !== deployedRevision
  );
}
export function recoveredAfterFailure(project) {
  const d = project.deployment || {},
    latest = d.releases?.[0],
    active = d.releases?.find((r) => r.id === d.activeReleaseId);
  if (
    d.state !== "active" ||
    latest?.status !== "failed" ||
    active?.status !== "active"
  )
    return false;
  const failedAt = Math.max(
    ...[
      latest.createdAt,
      ...(latest.events || [])
        .filter((e) => e.status === "failed")
        .map((e) => e.at),
      project.deploymentProgress?.updatedAt,
    ]
      .map(Date.parse)
      .filter(Number.isFinite),
  );
  return Number.isFinite(failedAt) && Date.parse(active.activatedAt) > failedAt;
}
