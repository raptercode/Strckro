import { uiText } from "../core/i18n.js";
// /mail manages the service; /webmail is the standalone reader and composer.
import { h, link, icon, heading, panel, empty } from "../core/dom.js";
import {
  domainHealth,
  folderIcon,
  folderLabel,
  mailHref,
  mailLocation,
  mailShortcut,
} from "./mail/model.js";
import { wizard } from "./mail/setup.js";
import { domainsView, mailboxesView, serverView } from "./mail/manage.js";
import { createComposer, inboxView } from "./mail/client.js";

export { mailStepAvailable } from "./mail/model.js";

const REFRESH_MS = 30_000;

export async function mount(ctx) {
  return ctx.route.id === "mail-setup" ? wizard(ctx) : workspace(ctx);
}

async function workspace(ctx) {
  const webmail = ctx.route.id === "webmail";
  const location = mailLocation(ctx.route.url);
  const account = webmail ? ctx.state.mailboxSession : null;
  if (account) Object.assign(location, { view: "inbox", account: true, box: account.id });
  // Keep old mailbox bookmarks working after moving the reader to /webmail.
  if (!webmail && location.view === "inbox" &&
      ["box", "folder", "message", "offset"].some((key) => ctx.route.url.searchParams.has(key))) {
    return ctx.go(mailHref(location), { replace: true });
  }
  if (webmail && location.view !== "inbox") {
    return ctx.go(mailHref(location), { replace: true });
  }
  if (!webmail && location.view === "inbox") location.view = "domains";
  const data = account
    ? { mail: { domains: [], mailboxes: [account], configure: { status: "configured" } } }
    : await ctx.api.get("/api/mail", { ttl: 0, force: true });
  if (!ctx.active()) return;
  if (data.mail.configure?.status !== "configured") {
    ctx.root.replaceChildren(
      heading(
        uiText("Mail (Beta)"),
        uiText("Manage mail for your domains and read or write messages in Webmail."),
        link(uiText("Configure mail"), "/mail/setup", "btn primary"),
      ),
      panel(
        uiText("Set up mail on your infrastructure."),
        uiText("Check connectivity, set the hostname and delivery method, then activate the service."),
        empty(
          uiText("Mail service is not configured."),
          uiText("After setup, manage domains and accounts here. Open Webmail to read, compose and reply to messages."),
          link(uiText("Start mail setup →"), "/mail/setup", "btn primary"),
        ),
      ),
    );
    return;
  }

  // The mailbox is an app, not a page: it takes the viewport under the top bar.
  // The class lives on this screen's own root, and the attribute on the shared
  // container is removed by onDispose, so no other screen inherits the layout.
  const container = ctx.root.parentElement;
  ctx.root.classList.add("mail-fill");
  if (container) {
    container.dataset.fill = "mail";
    ctx.onDispose(() => {
      if (container.dataset.fill === "mail") delete container.dataset.fill;
    });
  }

  const side = h("aside", { class: "mail-side", "aria-label": uiText("Mail") });
  const settingsHead = h("header", { class: "mail-settings-head" });
  const main = h("section", { class: "mail-main" });
  const app = h("div", { class: "mail-app", "data-mode": "mail" }, side, h("div", { class: "mail-stage" }, settingsHead, main));
  const ws = {
    ctx,
    data,
    account,
    mailboxPath: (id) => `/api/${account ? "webmail" : "mail"}/mailboxes/${id}`,
    readOnly: () => Boolean(account && account.sendEnabled === false),
    main,
    folders: [],
    location,
    token: 0,
    // The open message has its own token: choosing another message must not
    // rebuild the list, only retire the reader that is still loading.
    readerToken: 0,
    tick: null,
    // Set while a message list is on screen and can swap its reader in place.
    listLive: false,
    select: null,
    reloadList: null,
    // Set by the message list: keyboard actions, delete-and-advance, and the
    // actions of the open message once it has loaded.
    keys: null,
    deleteById: null,
    readerActions: null,
    // A view checks this after every await: the reader may have moved on meanwhile.
    alive: (token) => ctx.active() && token === ws.token,
    readerAlive: (token, reader) => ws.alive(token) && reader === ws.readerToken,
    mailbox: () => {
      const boxes = ws.data.mail.mailboxes;
      return boxes.find((box) => box.id === ws.location.box) || boxes[0] || null;
    },
    refresh: async () => {
      ws.data = await ctx.api.get("/api/mail", { ttl: 0, force: true });
      sidebar();
    },
    show: (patch = {}, { replace = false } = {}) => {
      const next = { ...ws.location, ...patch };
      // Crossing between the reader and administration also changes the shell.
      if (webmail !== (next.view === "inbox")) return ctx.go(mailHref(next), { replace });
      // Changing folder or mailbox starts at its newest message again.
      if ("folder" in patch || "box" in patch || "view" in patch)
        Object.assign(next, { offset: patch.offset || 0, message: patch.message || "" });
      if (next.view !== "inbox") Object.assign(next, { message: "" });
      // Opening or closing a message inside the same list keeps the list as it is.
      const inPlace =
        ws.listLive &&
        ws.location.view === "inbox" &&
        next.view === "inbox" &&
        ["box", "folder", "offset"].every((key) => next[key] === ws.location[key]);
      ws.location = next;
      ctx.locate(mailHref(next), { replace });
      if (inPlace) ws.select();
      else render();
    },
  };
  ws.sidebar = sidebar;
  ws.composer = createComposer(ws);

  const go = (patch) => (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    ws.show(patch);
  };
  const entry = (name, label, patch, { count, current, alert } = {}) => {
    const item = h(
      "a",
      { class: "mail-nav-item", href: mailHref({ ...ws.location, message: "", offset: 0, ...patch }), onclick: go(patch) },
      icon(name),
      h("span", {}, label),
      alert && h("i", { class: "mail-nav-alert", title: alert }),
      count > 0 && h("b", { class: "mail-nav-count" }, count > 999 ? "999+" : count),
    );
    if (current) item.setAttribute("aria-current", "page");
    return item;
  };

  const tab = (name, label, patch, { current, alert } = {}) => {
    const item = h(
      "a",
      { class: "mail-tab", href: mailHref({ ...ws.location, message: "", offset: 0, ...patch }), onclick: go(patch) },
      icon(name),
      h("span", {}, label),
      alert && h("i", { class: "mail-nav-alert", title: alert }),
    );
    if (current) item.setAttribute("aria-current", "page");
    return item;
  };

  let painted = "";
  function sidebar() {
    const mail = ws.data.mail;
    const { view, folder } = ws.location;
    const mailbox = ws.mailbox();
    const settings = view !== "inbox";
    app.dataset.mode = settings ? "settings" : "mail";
    const standard = ["INBOX", "Sent", "Drafts", "Junk", "Trash"];
    const known = new Map(ws.folders.map((item) => [item.id, item]));
    const folderIds = [...standard, ...ws.folders.map((item) => item.id).filter((id) => !standard.includes(id))];
    const unhealthy = mail.domains.filter((item) => domainHealth(item).id !== "ready").length;
    const alert = unhealthy ? uiText("{0} domains have incomplete DNS records", unhealthy) : "";
    // Counts are refreshed in the background. Rebuilding identical links would
    // swallow a click that lands between a press and its release.
    const signature = JSON.stringify([view, folder, mailbox?.id, mail.mailboxes, ws.folders, unhealthy]);
    if (signature === painted) return;
    painted = signature;
    side.replaceChildren(
      mailbox?.sendEnabled !== false && h(
        "button",
        {
          type: "button",
          class: "btn primary mail-compose-button",
          "aria-label": uiText("Compose"),
          disabled: !mailbox,
          onclick: () => ws.composer.open(),
        },
        icon("edit"),
        h("span", {}, uiText("Compose")),
      ),
      mail.mailboxes.length > 1
        ? h(
            "select",
            {
              class: "mail-account",
              "aria-label": uiText("Mailbox"),
              onchange: (event) => ws.show({ view: "inbox", box: event.currentTarget.value, folder: "INBOX" }),
            },
            ...mail.mailboxes.map((box) =>
              h("option", { value: box.id, selected: box.id === mailbox?.id }, `${box.localPart}@${box.domain}`),
            ),
          )
        : mailbox && h(
            "div",
            { class: account ? "mail-account-active" : "" },
            h("p", { class: "mail-account-name", title: `${mailbox.localPart}@${mailbox.domain}` }, `${mailbox.localPart}@${mailbox.domain}`),
            account?.sendEnabled === false && h("small", { class: "muted" }, uiText("Read only")),
          ),
      h(
        "nav",
        { class: "mail-nav", "aria-label": uiText("Folders") },
        ...folderIds.map((id) =>
          entry(folderIcon(id), folderLabel(id), { view: "inbox", folder: id }, {
            // Unread mail is what the reader acts on; Drafts shows how many are waiting.
            count: id === "Drafts" ? known.get(id)?.total : id === "Trash" ? 0 : known.get(id)?.unread,
            current: view === "inbox" && folder === id,
          }),
        ),
      ),
      !account && h(
        "nav",
        { class: "mail-nav mail-nav-foot", "aria-label": uiText("Settings") },
        link([icon("settings"), h("span", {}, uiText("Mail settings"))], "/mail", "mail-nav-item", { target: "_blank", rel: "noopener" }),
      ),
    );
    settingsHead.replaceChildren(
      h(
        "a",
        {
          class: "btn ghost mail-back",
          href: mailHref({ view: "inbox", box: mailbox?.id }),
          target: "_blank",
          rel: "noopener",
        },
        icon("mail"),
        h("span", {}, uiText("Open Webmail ↗")),
      ),
      h(
        "nav",
        { class: "mail-tabs", "aria-label": uiText("Mail settings") },
        tab("globe", uiText("Domains"), { view: "domains" }, { current: view === "domains", alert }),
        tab("users", uiText("Mailboxes"), { view: "mailboxes" }, { current: view === "mailboxes" }),
        tab("server", uiText("Server"), { view: "server" }, { current: view === "server" }),
      ),
    );
  }

  function render() {
    ws.token += 1;
    ws.readerToken += 1;
    ws.tick = null;
    ws.listLive = false;
    ws.select = null;
    ws.reloadList = null;
    ws.keys = null;
    ws.deleteById = null;
    ws.readerActions = null;
    sidebar();
    const { view } = ws.location;
    if (view === "domains") domainsView(ws);
    else if (view === "mailboxes") mailboxesView(ws);
    else if (view === "server") serverView(ws);
    else void inboxView(ws);
  }

  // Keyboard shortcuts for the message list. One listener for the whole
  // workspace, removed with the screen; the list decides what each key does.
  const onKey = (event) => {
    if (!ws.keys || ws.location.view !== "inbox" || event.defaultPrevented) return;
    const action = mailShortcut(event);
    if (!action) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), .mail-compose")) return;
    if (document.querySelector("dialog[open]")) return;
    if (ws.keys(action)) event.preventDefault();
  };
  document.addEventListener("keydown", onKey);
  ctx.onDispose(() => document.removeEventListener("keydown", onKey));

  // The page heading is kept for assistive technology and the document title only.
  ctx.root.replaceChildren(h("h1", { class: "mail-title" }, webmail ? "Webmail" : uiText("Mail settings")), app);
  render();
  // The unread count belongs in the sidebar on every view, not only on the inbox.
  if (ws.location.view !== "inbox" && ws.mailbox())
    void ctx.api
      .get(`/api/mail/mailboxes/${ws.mailbox().id}/folders`, { ttl: 0, force: true })
      .then((result) => {
        if (!ctx.active()) return;
        ws.folders = result.folders;
        sidebar();
      })
      .catch(() => {});
  ctx.poll(async () => {
    await ws.tick?.();
  }, REFRESH_MS);
}
