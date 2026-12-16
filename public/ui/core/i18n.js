import { messages } from "./i18n-messages.js";

export function selectLanguage(preference, browserLanguages = []) {
  if (preference === "en" || preference === "th") return preference;
  for (const tag of browserLanguages) {
    const primary = tag.toLowerCase().split("-")[0];
    if (primary === "en" || primary === "th") return primary;
  }
  return "en";
}

function preference() {
  try {
    const saved = localStorage.getItem("strckro.language");
    if (saved) return saved;
  } catch {}
  return document.cookie.match(/(?:^|; *)strckro_language=(en|th)(?:;|$)/)?.[1];
}

export let language = typeof document === "undefined" ? "en" : selectLanguage(preference(), navigator.languages);
export function setLanguage(next) {
  language = selectLanguage(next);
  document.documentElement.lang = language;
  document.cookie = `strckro_language=${language}; Path=/; Max-Age=31536000; SameSite=Lax`;
  try { localStorage.setItem("strckro.language", language); } catch {}
}

export function textFor(locale, id, ...values) {
  const message = locale === "th" && Object.hasOwn(messages, id) ? messages[id] : id;
  return values.length ? message.replace(/\{(\d+)\}/g, (token, index) => index < values.length ? String(values[index]) : token) : message;
}

export const uiText = (id, ...values) => textFor(language, id, ...values);
