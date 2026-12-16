import { language, uiText } from "../../core/i18n.js";
// Pure rules of the Mail workspace: no DOM, so they run in tests as they do in the browser.

export function mailStepAvailable(step, mail) {
  if (step <= 2) return true;
  if (step <= 4) return !!mail.hostname && !!mail.domains?.length;
  if (step === 5)
    return !!mail.hostname && !!mail.domains?.length && !!mail.outboundMode;
  if (step === 6) return mail.configure?.status === "configured";
  return mail.configure?.status === "configured" && !!mail.mailboxes?.length;
}

export const DNS_KINDS = ["mx", "spf", "dkim", "dmarc"];
const DNS_STATUS = {
  verified: [uiText("Verified"), "success"],
  pending: [uiText("Pending"), "neutral"],
  not_found: [uiText("Missing"), "warn"],
  mismatch: [uiText("Mismatch"), "warn"],
  error: [uiText("Check unavailable"), "danger"],
};
export function dnsStatus(record) {
  const [label, tone] = DNS_STATUS[record?.status] || DNS_STATUS.pending;
  return { label, tone, verified: record?.status === "verified" };
}
// DNS never blocks a domain: this is how well other servers will accept its mail.
export function domainHealth(entry) {
  const states = DNS_KINDS.map((kind) => entry.dns?.[kind]?.status || "pending");
  const verified = states.filter((state) => state === "verified").length;
  if (verified === DNS_KINDS.length)
    return { id: "ready", label: uiText("DNS complete"), tone: "success", verified };
  if (states.every((state) => state === "pending"))
    return { id: "pending", label: uiText("DNS check pending"), tone: "pending", verified };
  return {
    id: "incomplete",
    label: `DNS ${verified}/${DNS_KINDS.length}`,
    tone: "warn",
    verified,
  };
}
// A record that is not verified yet is looked at again by itself; a verified
// one only after `staleMs`, in case it was changed at the DNS provider.
export function dnsCheckDue(entry, now = Date.now(), staleMs = 6 * 60 * 60 * 1000) {
  return DNS_KINDS.some((kind) => {
    const record = entry.dns?.[kind];
    if (record?.status !== "verified") return true;
    const checked = Date.parse(record.checkedAt || "");
    return !Number.isFinite(checked) || now - checked > staleMs;
  });
}

const FOLDERS = {
  INBOX: ["Inbox", "inbox"],
  Sent: ["Sent", "send"],
  Drafts: ["Drafts", "file"],
  Junk: ["Spam", "alert"],
  Trash: ["Trash", "trash"],
};
export const folderLabel = (id) => FOLDERS[id] ? uiText(FOLDERS[id][0]) : id;
export const folderIcon = (id) => FOLDERS[id]?.[1] || "folder";
// In folders of mail the owner wrote, the other party is the recipient.
export const folderShowsRecipients = (id) => id === "Sent" || id === "Drafts";

export const MAIL_PAGE_SIZE = 40;
const VIEWS = ["domains", "mailboxes", "server"];
export function mailLocation(input) {
  const url = new URL(input, "http://local");
  const view = url.searchParams.get("view");
  const offset = Number.parseInt(url.searchParams.get("offset") || "0", 10);
  return {
    view: VIEWS.includes(view) ? view : "inbox",
    ...(url.searchParams.get("account") === "1" ? { account: true } : {}),
    box: url.searchParams.get("box") || "",
    folder: url.searchParams.get("folder") || "INBOX",
    offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
    message: url.searchParams.get("message") || "",
  };
}
export function mailHref(location = {}) {
  const params = new URLSearchParams();
  if (VIEWS.includes(location.view)) params.set("view", location.view);
  else {
    if (location.account) params.set("account", "1");
    if (location.box) params.set("box", location.box);
    if (location.folder && location.folder !== "INBOX")
      params.set("folder", location.folder);
    if (location.offset > 0) params.set("offset", String(location.offset));
    if (location.message) params.set("message", location.message);
  }
  const query = params.toString();
  const path = VIEWS.includes(location.view) ? "/mail" : "/webmail";
  return query ? `${path}?${query}` : path;
}

export const personLabel = (person) =>
  person?.name || person?.address || uiText("(unknown sender)");
export function initials(person) {
  const source = (person?.name || person?.address || "?").trim();
  const words = source.split(/[\s._@-]+/).filter(Boolean);
  const letters =
    words.length > 1
      ? [...words[0]][0] + [...words[1]][0]
      : [...source].slice(0, 2).join("");
  return letters.toUpperCase();
}
export function formatMailDate(value, now = new Date(), locale = language) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString(
    locale,
    date.getFullYear() === now.getFullYear()
      ? { day: "numeric", month: "short" }
      : { day: "numeric", month: "short", year: "numeric" },
  );
}
export const formatMailDateLong = (value, locale = language) => {
  const date = new Date(value);
  return !value || Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(locale, {
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
};

const prefixed = (prefix, pattern, subject) => {
  const text = String(subject || "").trim();
  return pattern.test(text) ? text : `${prefix} ${text}`.trim();
};
const quote = (text) =>
  String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
const addressLine = (people) =>
  (people || [])
    .map((person) =>
      person.name ? `${person.name} <${person.address}>` : person.address,
    )
    .join(", ");
/**
 * What the compose window starts with for a reply, a reply to everyone or a
 * forward. `self` is the address of the mailbox that is replying.
 */
export function replyDraft(message, self, mode = "reply", folder = "INBOX") {
  const own = String(self || "").toLowerCase();
  const sentByOwner = message.from?.address === own;
  const sender = message.replyTo?.[0] || message.from;
  const when = formatMailDateLong(message.date);
  if (mode === "forward") {
    return {
      to: "",
      cc: "",
      subject: prefixed("Fwd:", /^(fwd?|ส่งต่อ):/i, message.subject),
      text: [
        "",
        "",
        "---------- Forwarded message ----------",
        uiText("From: {0}", addressLine([message.from])),
        uiText("Date: {0}", when),
        uiText("Subject: {0}", message.subject || ""),
        uiText("To: {0}", addressLine(message.to)),
        message.cc?.length ? uiText("Cc: {0}", addressLine(message.cc)) : null,
        "",
        message.text || "",
      ]
        .filter((line) => line !== null)
        .join("\n"),
      inReplyTo: null,
      references: [],
      answered: null,
    };
  }
  // Replying to a message the owner sent continues the conversation with its recipients.
  const primary = sentByOwner
    ? (message.to || []).map((person) => person.address)
    : [sender?.address];
  const others =
    mode === "reply-all"
      ? [...(sentByOwner ? [] : message.to || []), ...(message.cc || [])].map(
          (person) => person.address,
        )
      : [];
  const to = [...new Set(primary.filter(Boolean))];
  const cc = [...new Set(others.filter(Boolean))].filter(
    (address) => address !== own && !to.includes(address),
  );
  return {
    to: to.join(", "),
    cc: cc.join(", "),
    subject: prefixed("Re:", /^(re|ตอบกลับ):/i, message.subject),
    text: uiText("\n\nOn {0}, {1} wrote:\n{2}", when, personLabel(message.from), quote(message.text)),
    inReplyTo: message.messageId || null,
    references: [...(message.references || []), message.messageId].filter(Boolean),
    answered: { folder, id: message.id },
  };
}

export function hasRemoteContent(html) {
  return /(?:\b(?:src|srcset|background|poster)\s*=\s*["']?\s*|url\(\s*["']?\s*)(?:https?:)?\/\//i.test(
    String(html || ""),
  );
}
/**
 * The document for the sandboxed message frame. The policy comes first, so the
 * sender's markup cannot widen it: nothing loads from the network unless the
 * reader asks for images, and scripts never run (the frame has no allow-scripts).
 */
export function mailHtmlDocument(html, { images = false } = {}) {
  const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? " https:" : ""}; font-src data:`;
  // The CSP blocks the requests; hide the browser's broken-image placeholders.
  const blockedImages = images ? "" : 'img[src]:not([src^="data:" i]), img[srcset]:not([src], [srcset^="data:" i]) { display: none !important }';
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><base target="_blank"><meta name="color-scheme" content="light"><style>
    html { background: #fff; color: #1c211e; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Leelawadee UI", "Noto Sans Thai", sans-serif; overflow-wrap: anywhere }
    body { margin: clamp(12px, 3vw, 24px) }
    img { max-width: 100%; height: auto }
    table { max-width: 100% }
    a { color: #1a56c4 }
    blockquote { margin: 0 0 0 .6em; padding-left: .9em; border-left: 2px solid #cfd4d0; color: #4b544e }
    pre { white-space: pre-wrap }
    ${blockedImages}
  </style></head><body>${String(html || "")}</body></html>`;
}

// Text split into plain pieces and http(s) links, for a message without HTML.
export function linkify(text) {
  const parts = [];
  const pattern = /https?:\/\/[^\s<>"')\]]+/g;
  const source = String(text || "");
  let last = 0;
  for (const match of source.matchAll(pattern)) {
    const href = match[0].replace(/[.,;:!?]+$/, "");
    if (match.index > last) parts.push({ text: source.slice(last, match.index) });
    parts.push({ text: href, href });
    last = match.index + href.length;
  }
  if (last < source.length) parts.push({ text: source.slice(last) });
  return parts;
}

const PASSWORD_GROUPS = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "-_"];
export function generatePassword(length = 20, random = globalThis.crypto) {
  const byte = new Uint8Array(1);
  const choose = (alphabet) => {
    do { random.getRandomValues(byte); } while (byte[0] >= 256 - (256 % alphabet.length));
    return alphabet[byte[0] % alphabet.length];
  };
  const alphabet = PASSWORD_GROUPS.join("");
  return Array.from({ length }, (_, index) => choose(PASSWORD_GROUPS[index] || alphabet)).join("");
}

// ---- Reader craft: filters, shortcuts and what to open after a delete. ----

export const MAIL_FILTERS = [
  ["all", uiText("All")],
  ["unread", uiText("Unread")],
  ["starred", uiText("Starred")],
  ["attachment", uiText("Has attachment")],
];
// Filters only look at the messages already loaded for the current page.
export function filterMessages(messages, filter = "all") {
  const list = Array.isArray(messages) ? messages : [];
  if (filter === "unread") return list.filter((message) => !message.seen);
  if (filter === "starred") return list.filter((message) => !!message.flagged);
  if (filter === "attachment") return list.filter((message) => !!message.hasAttachments);
  return list;
}
// After a message is removed: the one below it, else the one above, else none.
export function neighbourAfterRemoval(ids, id) {
  const index = ids.indexOf(id);
  if (index < 0) return "";
  return ids[index + 1] ?? ids[index - 1] ?? "";
}

export const MAIL_SHORTCUTS = [
  ["j / k", uiText("Next / previous message")],
  ["r", uiText("Reply")],
  ["f", uiText("Forward")],
  ["c", uiText("Compose")],
  ["u", uiText("Toggle unread")],
  ["s", uiText("Toggle star")],
  ["# / Delete", uiText("Delete")],
  ["Esc", uiText("Close message")],
];
const SHORTCUT_KEYS = {
  j: "next",
  k: "prev",
  r: "reply",
  f: "forward",
  c: "compose",
  u: "unread",
  s: "star",
  "#": "delete",
  Delete: "delete",
  Escape: "close",
};
// Key event (or any object with the same fields) to an action name, or null.
// Ctrl, Meta and Alt always belong to the browser.
export function mailShortcut(event) {
  if (!event || event.ctrlKey || event.metaKey || event.altKey) return null;
  const key = typeof event.key === "string" && event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return Object.hasOwn(SHORTCUT_KEYS, key) ? SHORTCUT_KEYS[key] : null;
}

// ---- Delivery status of sent mail ----

export const normaliseMessageId = (id) => String(id || "").trim().toLowerCase();
// Delivery records grouped by Message-ID. One message has one record per recipient.
export function groupDelivery(records) {
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const key = normaliseMessageId(record?.messageId);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}
const DELIVERY_RANK = { sent: 0, deferred: 1, expired: 2, bounced: 3 };
const DELIVERY_VIEW = {
  sent: [uiText("Delivered"), "success", "delivered"],
  deferred: [uiText("Deferred"), "warn", "deferred"],
  bounced: [uiText("Bounced"), "danger", "bounced"],
  expired: [uiText("Expired"), "danger", "expired"],
};
export const deliveryStatusLabel = (status) => DELIVERY_VIEW[status]?.[0] || String(status || "");
export const deliveryTone = (status) => DELIVERY_VIEW[status]?.[1] || "neutral";
// The worst state among a message's records, or null when there are none
// (a missing record means "unknown", never "failed").
export function deliverySummary(records) {
  const list = (records || []).filter((record) => record && DELIVERY_VIEW[record.status]);
  if (!list.length) return null;
  const status = list.reduce((worst, record) => (DELIVERY_RANK[record.status] > DELIVERY_RANK[worst] ? record.status : worst), "sent");
  // One record per recipient: count recipients, not repeated attempts.
  const recipients = new Set(list.map((record) => record.recipient || record.queueId));
  const count = new Set(list.filter((record) => record.status === status).map((record) => record.recipient || record.queueId)).size;
  const total = recipients.size;
  const [label, tone, word] = DELIVERY_VIEW[status];
  return {
    status,
    tone,
    count,
    total,
    label: status === "sent" || total === 1 ? label : `${count} of ${total} ${word}`,
  };
}
