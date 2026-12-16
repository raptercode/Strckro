import { languageSwitch } from "../core/language-switch.js";
import { uiText } from "../core/i18n.js";
import { h, link, button, submit, field, form, icon } from "../core/dom.js";
const brand = () =>
  link(
    [
      h("img", { src: "/ui/brand/logo.svg", width: 32, height: 32, alt: "" }),
      h("strong", {}, "strckro", h("i", {}, ".")),
    ],
    "/",
    "brand",
  );
export function mailboxLogin({ root, api, onSuccess }) {
  const email = field(uiText("Mailbox email"), "email", { type: "email", required: true, autocomplete: "username", maxLength: 254 });
  const password = field(uiText("Password"), "password", { type: "password", required: true, autocomplete: "current-password", maxLength: 128 });
  root.replaceChildren(h(
    "section",
    { class: "auth-single" },
    h(
      "div",
      { class: "auth-box" },
      h("img", { src: "/ui/brand/logo.svg", width: 36, height: 36, alt: "" }),
      languageSwitch(),
      h("h1", {}, "Strckro Mail"),
      form(async (values) => {
        await api.post("/api/webmail/login", values);
        password.control.value = "";
        await onSuccess();
      }, email, password, submit(uiText("Sign in to mailbox"))),
    ),
  ));
  document.title = uiText("Sign in · Strckro Mail");
  email.control.focus();
}

export async function login({ root, api, session, onSuccess }) {
  const bootstrap = session.bootstrapRequired;
  const title = bootstrap ? uiText("Create your workspace.") : uiText("Welcome back.");
  const email = field(uiText("Email"), "email", {
    type: "email",
    required: true,
    autocomplete: "username",
    maxLength: 254,
  });
  const password = field(bootstrap ? uiText("New password") : uiText("Password"), "password", {
    type: "password",
    required: true,
    minLength: 12,
    maxLength: 128,
    autocomplete: bootstrap ? "new-password" : "current-password",
    hint: bootstrap
      ? uiText("Use at least 12 characters with uppercase and lowercase letters, a number and a symbol.")
      : undefined,
  });
  const confirmation = bootstrap
    ? field(uiText("Confirm password"), "confirmation", {
        type: "password",
        required: true,
        minLength: 12,
        maxLength: 128,
        autocomplete: "new-password",
      })
    : null;
  const current =
    bootstrap && session.bootstrapRequiresInstallerPassword
      ? field(uiText("Installer password"), "currentPassword", {
          type: "password",
          required: true,
          autocomplete: "current-password",
        })
      : null;
  const f = form(
    async (values) => {
      if (bootstrap && values.password !== values.confirmation)
        throw new Error(uiText("The passwords do not match"));
      await api.post(bootstrap ? "/api/bootstrap" : "/api/login", {
        email: values.email,
        password: values.password,
        ...(bootstrap ? { confirmPassword: values.confirmation } : {}),
        ...(current ? { currentPassword: values.currentPassword } : {}),
      });
      password.control.value = "";
      if (confirmation) confirmation.control.value = "";
      if (current) current.control.value = "";
      await onSuccess();
    },
    email,
    current,
    password,
    confirmation,
    submit(bootstrap ? uiText("Create owner account") : uiText("Sign in to workspace →")),
  );
  root.replaceChildren(
    h(
      "section",
      { class: "auth" },
      h(
        "aside",
        { class: "auth-intro" },
        brand(),
        h(
          "div",
          { class: "auth-copy" },
          h(
            "span",
            { class: "overline" },
            uiText("FROM YOUR FIRST COMMIT TO YOUR NEXT RELEASE"),
          ),
          h(
            "h1",
            {},
            uiText("Less waiting."),
            h("br"),
            h("em", {}, uiText("More shipping.")),
          ),
          h(
            "p",
            {},
            uiText("Manage apps, source and releases from your own workspace or the CLI."),
          ),
        ),
        h("img", {
          class: "auth-art",
          src: "/ui/brand/hero-track.svg",
          width: 760,
          height: 214,
          alt: "",
        }),
        h(
          "footer",
          {},
          h("span", {}, uiText("Your infrastructure. Your rules.")),
          h("span", {}, "Strckro"),
        ),
      ),
      h(
        "div",
        { class: "auth-content" },
        h(
          "div",
          { class: "auth-box" },
          languageSwitch(),
          h(
            "span",
            { class: "overline" },
            bootstrap ? uiText("FIRST-RUN SETUP") : uiText("SIGN IN TO STRCKRO"),
          ),
          h("h1", {}, title),
          h(
            "p",
            {},
            bootstrap
              ? uiText("Create the first owner account to manage this host.")
              : uiText("Sign in to manage your apps and infrastructure."),
          ),
          f,
          h(
            "div",
            { class: "auth-foot" },
            uiText("SELF-HOSTED / DEPLOYMENT WORKSPACE"),
          ),
        ),
      ),
    ),
  );
  email.control.focus();
}
export async function invitation({ root, api, invitationToken }) {
  const url = new URL(location.href);
  const token = invitationToken ?? url.searchParams.get("token") ?? "";
  url.searchParams.delete("token");
  history.replaceState(history.state, "", url);
  const status = h("p", { role: "status", class: "notice", hidden: true });
  const password = field(uiText("New password"), "password", {
    type: "password",
    minLength: 12,
    maxLength: 128,
    required: true,
    autocomplete: "new-password",
    hint: uiText("Use uppercase and lowercase letters, a number and a symbol."),
  });
  const confirmation = field(uiText("Confirm password"), "passwordConfirmation", {
    type: "password",
    minLength: 12,
    maxLength: 128,
    required: true,
    autocomplete: "new-password",
  });
  const f = form(
    async (v) => {
      if (v.password !== v.passwordConfirmation)
        throw new Error(uiText("The passwords do not match"));
      await api.post("/api/invitations/accept", { token, ...v });
      password.control.value = confirmation.control.value = "";
      f.hidden = true;
      status.hidden = false;
      status.textContent =
        uiText("Account activated. Sign in with your email and new password.");
    },
    password,
    confirmation,
    submit(uiText("Activate account")),
  );
  if (!token) {
    f.hidden = true;
    status.hidden = false;
    status.textContent = uiText("The invitation link is invalid or missing a token.");
  }
  root.replaceChildren(
    h(
      "section",
      { class: "auth-single" },
      h(
        "div",
        { class: "auth-box" },
        brand(),
        languageSwitch({ refresh: () => invitation({ root, api, invitationToken: token }) }),
        h("span", { class: "overline" }, uiText("YOU’RE INVITED")),
        h("h1", {}, uiText("Join the workspace.")),
        h(
          "p",
          { class: "muted" },
          uiText("Set a password to activate your invited account."),
        ),
        f,
        status,
        link(uiText("Back to sign-in →"), "/", "btn ghost"),
      ),
    ),
  );
}
export async function mount(ctx) {
  return invitation(ctx);
}
