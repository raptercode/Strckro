import { button } from "./dom.js";
import { language, setLanguage } from "./i18n.js";

export function languageSwitch({ canLeave, refresh = () => location.reload() } = {}) {
  const next = language === "en" ? "th" : "en";
  return button(next === "th" ? "ไทย" : "EN", async () => {
    if (canLeave && !await canLeave()) return;
    setLanguage(next);
    refresh();
  }, "small language-switch", {
    lang: next,
    "aria-label": next === "th" ? "เปลี่ยนเป็นภาษาไทย" : "Switch to English",
  });
}
