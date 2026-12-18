# Changelog

## Unreleased

## 1.4.5 — 2026-12-19

- Preserve installed database drivers and their package versions when updating Strckro.

## 1.4.4 — 2026-12-17

- Masters can edit saved database connections, including the endpoint, credentials and TLS setting. Leave the password field blank to reuse the saved password.

## 1.4.3 — 2026-12-17

- Database console by organization: a Master shares a connection with an organization, and members run it with the new `database.read` or `database.write` permission. The console checks each statement as read or write while typing, refuses writes for read-only members, confirms writes, and runs SQL reads in a read-only transaction. Adds quick starts (list tables, browse a table), recent statements and CSV copy. See [access control](how-to/access-control.md#database-console). Not yet verified against a real PostgreSQL, MySQL, MongoDB or Redis server.
- Publish the Portal and web applications through Cloudflare Tunnel from **Infrastructure → Cloudflare Tunnel**, with a Cloudflare API token; `strckro.sh --tunnel` installs on a host without a public address. See [the guide](how-to/cloudflare-tunnel.md) and ADR 0037. Not yet verified against a real Cloudflare account or host.
- Add an English and Thai language switch across the Portal and Webmail.

## 1.4.2 — 2026-12-09

- Sign in to Webmail with the mailbox address and password to access one mailbox. Masters can reset mailbox passwords, which ends existing Webmail sessions, and generate and copy a password when creating a mailbox or resetting its password.
- Set each mailbox to read-only or allow sending. The policy applies to Webmail and authenticated SMTP submission. Existing hosts must use **Mail → Server → Apply configuration again** before changing a mailbox policy. [ADR 0036](knowledge/adr/0036-mailbox-sessions-and-sending-policy.md)

## 1.4.1 — 2026-12-06

- Give the Webmail reader a clearer subject and sender header and a single frame for the message. Show Inbox previews on their own line in narrow layouts and strip stray HTML and CSS from previews.
- Hide broken placeholders for blocked external images. Readers can still choose to show external images for the open message or switch to plain text.

## 1.4.0 — 2026-12-01

- Applications open in their own tab with project navigation. Verify requests a certificate per hostname and supports redirected HTTP-01 challenges on existing HTTPS routes. Masters can edit per-application Nginx timeouts, request sizes, buffering and compression.

## 1.3.1 — 2026-11-30

- Separate mail administration at `/mail` from the Webmail reader at `/webmail`. Open Webmail in a new tab from the control panel or a mailbox, with its own header, folders and composer, without the server navigation.
- Reuse the signed-in Master session and existing mail services. Preserve old mailbox bookmarks, restore the control panel frame when creating the first mailbox, and keep the Webmail header within mobile widths.
- Cover the new-tab workflow, sending and reading a message, mailbox bookmarks, first-mailbox navigation and mobile layout with browser tests.

## 1.3.0 — 2026-11-23

- Refresh the light theme and Mail workspace with a full-height three-pane mailbox, tabbed settings, a docked compose window, mailbox shortcuts and filters, and a live setup checklist.
- Retry Certbot when another process holds its lock, reuse valid project certificates, and repair project ownership only when needed.
- Limit authenticated submission (port 587) per client address: 10 connections at once, 60 connections, sign-ins and messages and 300 recipients a minute, 100 recipients per message. Port 25 keeps Postfix defaults and no longer offers sign-in. A signed-in client may send only as an address its login owns. Existing hosts get this with **Mail → Server → Apply configuration again** ([ADR 0034](knowledge/adr/0034-mail-submission-limits-project-smtp-and-delivery-status.md)).
- Change a mailbox password from **Mail → Mailboxes → Change password**, with the same policy and generator as a new mailbox (helper operation `set-mailbox-password`).
- Delivery status of mail a mailbox sent (`GET /api/mail/mailboxes/<id>/delivery`), read from the Postfix log in journald and limited to that mailbox's own messages, and a counts-only queue summary (`GET /api/mail/queue`) shown on **Mail → Server**. The sandbox simulates both from the Sent folder.
- Project SMTP: **Mail → Server → Project SMTP** issues a login for one project that may send only as one From address, shows its password once and writes `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` into the project's encrypted environment for the next deploy. Revoking it, removing its domain or deleting the project removes it.
- The installer ships a new helper module, `scripts/mail-delivery-log.mjs`.
- Not verified on a real host: nothing here has run against Postfix, Dovecot or journald. The assumptions to check are listed in ADR 0034.
- Turn an application (web service or worker) off and on from **Deploy → Turn off / Turn on**, or with `POST /api/projects/<slug>/stop` and `/start` (helper operations `stop-project` and `start-project`). Off means `systemctl disable --now`, so it survives a reboot (Docker Compose: `docker compose down`, keeping volumes and images); releases, ENV, storage, domains and Nginx are untouched and the domains answer 502. While off, Create release, rollback, Restart and automatic deploy are refused or recorded as blocked with "Project is turned off". The list, overview and pipeline track show a neutral **Off** instead of Needs attention. Same permission as Restart; not available to `skctl` tokens. See ADR 0035.
- Not verified on a real host: nothing here has run against systemd or Docker. The assumptions to check are listed in ADR 0035.

## 1.2.1 — 2026-11-16

- Write the installer configuration as literal data, including TLS email addresses with punctuation. Reject multiline values and preserve file ownership and permissions when replacing the configuration.
- Verify the Ed25519 signature of the selected release manifest with the bundled public key and check the archive against the signed SHA-256 before extracting or running it. The bootstrap requires Python 3 and OpenSSL 3.

## 1.2.0 — 2026-11-15

- Install on more systems with the same command. The installer now supports Ubuntu 22.04, 24.04 and 25.04 and Debian 12 and 13, on amd64 and arm64. It checks the OS and CPU before changing anything, picks the matching Node.js and Bun builds with per-architecture checksums, installs `libatomic1` on arm64, and falls back to a catch-all TLS server block on Nginx older than 1.19.4 (`ssl_reject_handshake` is still used on 1.19.4 and newer).
- Set `server_names_hash_bucket_size 64` in Strckro's Nginx limits file so `nginx -t` passes on arm64 hosts. If the host already sets it, Strckro drops its own value with a warning instead of failing the install.
- Setup UI. When you run the installer without `--domain` and `--email` (for example `curl -fsSL https://dashboard-portal.cloud/install.sh | bash -s -- --node-major=24`), it starts a temporary web page that asks for the domain and a reachable TLS email, shows live installation progress and prints a one-time installer password at the end. It listens on `127.0.0.1` only and prints an `ssh -L` command and a token URL; the token, cookie and CSRF protections are described in the production installation guide. Add `--no-ui` for the earlier terminal prompts, `--ui-public` to listen on all interfaces over plain HTTP, or `--ui-port=N` to change port 8787. **This is the new default for an install with no domain and email.** Scripts that relied on terminal prompts must pass `--no-ui`.
- `sudo strckro update` never opens the Setup UI. It passes `--no-ui` and the saved domain, email and Node.js major to the installer.
- Retry `certbot` for about 30 seconds when another Certbot run holds its lock, and let Dovecot traverse the project configuration directory once the mail service is installed.
- Node.js 24 stays the default major version. 20, 22 and 26 can be chosen with `--node-major`.
- New Docker test matrix under `test/matrix` that installs on each OS and architecture in systemd containers, drives the Setup UI end to end and upgrades a real 1.1.5 host.
- Tested: on Node.js 24 and 26, 19 of 20 OS and architecture combinations pass; the 1.1.5 → 1.2.0 upgrade passes on Ubuntu 24.04 amd64. **Not verified: Debian 13 on arm64.** It failed in the emulated test (systemd `226/NAMESPACE`) and has not been tried on real arm64 hardware. Other arm64 results come from QEMU only. The Setup UI was exercised on Ubuntu 24.04 and Debian 12 only. Let's Encrypt issuance was tested with a stand-in `certbot`, not on a public host.

## 1.1.5 — 2026-11-11

- Master accounts can find existing global Git credentials under **Git credentials → Global (legacy)** and replace a token while keeping all project bindings.
- Mailbox creation now supplies Dovecot with the password confirmation and gives the mail service access to the domain directory. Newly created mailboxes can authenticate over SMTP and open their Inbox over IMAP. Existing mailboxes affected by the earlier bug may need an in-place repair.

## 1.1.4 — 2026-11-11

- Give the Mail setup test email a clear subject, a short plain-text note that explains the test, and a unique `Message-ID`. Postfix and relay submissions use the same message.
- Show the SMTP error in the Mail setup test form and refresh **Last test** after a failed send, keeping the selected sender and recipient available for a retry.

## 1.1.3 — 2026-11-11

- Read and send mail in the Portal. **Mail** now opens on a mailbox reader: folders (Inbox, Sent, Drafts, Spam, Trash) with unread counts, a message list with sender, subject, preview and attachment marker, a reading view, and a compose window for new messages, replies, reply-all and forwards. Star, mark read or unread, delete to Trash, erase from Trash, restore, and download attachments. A sent message is filed in Sent, where an IMAP client sees it too. It works with every inbound mail port closed. Master only. The root helper only lists and moves Maildir files by mailbox, folder and message reference; the Portal decodes them, shows sender HTML only in a sandboxed frame with remote images off until asked, and always serves attachments as downloads. Sending goes to the host's own Postfix on loopback. Composing has no attachments, drafts or search yet. New installer file `maildir-store.mjs`; see the how-to and ADR 0033.
- Add and remove mail domains in one step. A domain added to a running mail service is written to the host at once (new helper operation `sync-mail-domains`: address maps, DKIM tables, reload) and removing one no longer depends on its DNS state. Before, a new domain did nothing until its four DNS records were verified and **Activate mail service** was run again, it blocked creating mailboxes on every domain meanwhile, and an unverified domain could not be removed. MX, SPF, DKIM and DMARC are now a domain's health, checked automatically (on add, when the view opens, every 90 seconds while unverified) and shown per record with the host and value to enter and a copy button. Configuring the service still needs the mail hostname to resolve to the host, a matching PTR for direct delivery and the confirmed ports. A domain added earlier without a second activation reaches the host at the next add or remove, or with **Apply configuration again**.
- Show connectivity, activation and test results in the mail setup as short lists instead of raw JSON. The setup is now for the first configuration only; domains, mailboxes and the server are managed from **Mail**.
- Verify the configured mail hostname for STARTTLS when the Portal sends through local Postfix.
- Not verified on a real host: nothing in these changes has run against Postfix, Dovecot or OpenDKIM. Tests cover the Maildir module on real files (Windows and Ubuntu under WSL2), message decoding and composing, the SMTP dialogue against a scripted server, the API in the sandbox and the Portal's requests to a recording helper; the interface was exercised in a browser against the sandbox.

## 1.1.2 — 2026-11-10

- Show persistent storage in the application. A new read-only **Storage** tab gives the mount path, the host folder, whether the live release already uses it (*In use* or *Waiting for the next deploy*), the bytes in regular files, the number of items and the free disk space, with **Measure again**. The Portal asks the root helper (`project-storage-status`), which reads link metadata itself but counts the folder with `find` and `df` run as the project's own Unix user, never following links and giving up after 20 seconds; one reading is shared for five seconds. Visible with `project.view` through `GET /api/projects/<slug>/storage`. It shows no file names and cannot download, upload or delete files. See the how-to and the ADR 0032 addendum.

## 1.1.1 — 2026-11-09

- Add persistent project storage. Files an application wrote next to its code were lost at the next deploy or rollback, because each release directory is replaced and old ones are deleted. A native project (Node.js, Bun, Go, Python, PHP, workers) can now set a **Mount path** such as `uploads`; the Portal keeps `/srv/hostmgr/projects/<slug>/shared/storage` outside `releases/` and links it into every release at that path, at deploy and at rollback, so the application keeps using `./uploads` unchanged. The link is made as the project's own Unix user, never by root; a file at the path stops the deployment instead of being deleted; Docker Compose keeps named volumes. Applies at the next deployment, needs `project.configure`, and deleting the application deletes its storage. New installer file `project-storage.mjs`. See the how-to and ADR 0032.

- Count portal login, invitation and CLI login attempts per visitor. Behind Nginx every request used to arrive from `127.0.0.1`, so five wrong passwords from anyone locked the owner out for 15 minutes. The portal now reads `X-Real-IP`, but only on a loopback connection that also carries a secret (`HOSTMGR_PROXY_TOKEN`) which Nginx stamps from a root-only snippet, so a process on the host, such as a deployed project, cannot spoof its address to escape the limit.
- Let Nginx report the visitor address behind Cloudflare Proxy (`/etc/nginx/conf.d/strckro-realip.conf`, trusting `CF-Connecting-IP` only from Cloudflare's published ranges). Projects receive the visitor in `X-Real-IP`. Installed by `strckro.sh` on install and update, and dropped with a warning when Nginx itself reports it as a duplicate of a `real_ip_header` or `real_ip_recursive` the host already sets at http level (Nginx decides, so another site's own `server` block is never mistaken for a conflict). The configuration passed `nginx -t` and was exercised on Ubuntu 24.04 with Nginx 1.24; a complete `sudo strckro update` on a real host has not been tried.
- Move the pinned Node.js runtimes to the October 2026 security releases: 22.23.4, 24.22.2 and 26.13.0 (previously 22.23.3, 24.18.0 and 26.10.0), with checksums taken from the GPG-signed `SHASUMS256.txt` of each release. They fix High-severity issues such as the Brotli out-of-bounds write in `node:zlib` (CVE-2026-111497). Node.js 20 has no fixed build because it is end of life, so the installer now warns when the Portal runs on it.
- Keep other Node.js majors current on update: a project service names `/opt/node-v<version>`, so every major already provisioned under `/opt` moves to its pinned release too. A failure there is a warning that keeps the existing runtime, not a failed Portal update.
- Make anonymous endpoints cheap. Every request used to copy the whole portal state before the caller was identified, and an anonymous caller could trigger that thousands of times a second (`/api/*` without a credential, a bogus bearer token, a webhook for a project that does not exist, CLI login polling). A request with no credential the portal recognises is now answered without copying or writing state, CLI login polling is limited per visitor, and Nginx gives each address a request budget (40/s, burst 200, `/etc/nginx/conf.d/strckro-limits.conf`).
- Throttle guessing harder. Sign-in attempts are now also counted per account (10 in 15 minutes across all visitors, existing or not), so guesses spread over many addresses stay bounded; an IPv6 visitor counts as its whole /64, in the Portal and in Nginx; an attempt is counted when it starts and given back if it succeeds, so simultaneous guesses cannot all slip through and a success no longer resets a visitor's earlier failures; a wrong email costs one password hash, checked on the thread pool two at a time, so response time no longer reveals which accounts exist and a flood cannot stall the Portal; failed sign-ins write at most one audit entry a second; and guessing the installer password at first-run bootstrap is limited per visitor and overall. A visitor that has signed in to an account since the Portal started is not refused by that account's limit, so a stranger cannot lock the owner out of their usual address; restarting the Portal clears all counters. Every source address in 127.0.0.0/8 is one local visitor, and a flood of password checks keeps places in the queue for such known visitors. Failures are written to the audit log at most once a second and the held-back ones are written together when the second ends. Behaviour to know: a successful sign-in no longer clears a visitor's earlier failures, so five failures in total from one shared address lock that address for the 15-minute window.
- Refuse notification webhooks that point at private addresses. A member who could manage webhooks could aim the portal at `127.0.0.1`, a LAN host or a cloud metadata address and read the HTTP status back. Destinations must now be public: checked when saved and again at every delivery, with the connection pinned to the address that was checked, no redirects followed and no response body kept. `HOSTMGR_WEBHOOK_ALLOW_PRIVATE=true` is the host owner's opt-in for a private network.
- Contain deployed projects. Their systemd units now set `MemoryMax=85%`, `TasksMax=4096` and close kernel interfaces (`ProtectKernelTunables/Modules/Logs`, `ProtectControlGroups`, `LockPersonality`, `RestrictSUIDSGID`, `RestrictAddressFamilies`). Existing projects pick them up at their next deployment.
- Remove superseded Node.js runtimes on update, but only an older `/opt/node-v<version>` of a major whose pinned release is installed and working, that is exactly what the Node.js archive unpacks to (nothing installed into it: no global package, `etc/npmrc`, application or dotfile), that no unit (a linked one included) or project configuration names and no process has its executable or working directory in; if `/proc` cannot be read nothing is removed. A project service on Node 24 follows the Portal's runtime at its next restart; one on another major keeps its path until redeployed.
- Refuse to prepare a release that is missing files. `release:prepare` archives committed `HEAD`, so a runtime file that was never committed used to be left out silently, and the Portal that imports it failed to start. It now stops on untracked runtime files (`--allow-untracked=yes` overrides) and warns about uncommitted edits.
- Send deployment notifications to Discord as an embed from "Strckro" with the logo, naming the project, runtime, branch, commit, release, duration and domain inside the embed. Other providers are unchanged.

## 1.1.0 — 2026-11-07

- Replace the monolithic frontend with the Signal interface: shared host strip and rail, responsive application inventory, source → build → serving tracks, health gauges, release timelines and system-aware light/dark themes.
- Load workspaces and APIs on demand, keep navigation in one document, pause polling in hidden tabs, and protect unsaved forms and ENV edits. Add keyboard search and a loopback-only preview with isolated temporary data.
- Restore per-domain DNS, Cloudflare proxy and origin TLS status, explicit Refresh/Verify and removal retries, deployment progress with on-demand logs, and release/commit confirmations for Restart and Rollback.
- Add runtime/framework logo menus and repository-driven detection, plus explicit Auto/npm/pnpm selection retained through deployment and rollback. Reject conflicting packageManager declarations.
- Complete Strckro installer, host-command and archive naming. Hosts using the legacy dashboard-portal updater must run strckro.sh once; existing host paths, services and signing trust are retained. See the migration guide.
- Replace obsolete markup assertions with model tests and real browser workflows. Local validation does not establish Ubuntu/systemd/Nginx/TLS, fresh-install or reboot acceptance; publication does not update installed hosts.

## 1.0.4 — 2026-11-06

- Introduce Strckro branding, a layered SVG logo, a redesigned login/Overview experience, and a dedicated deployment activity workspace with project/status filters and live metadata refresh.
- Add scoped, expiring CLI credentials, browser/device login with explicit approval, token management/revocation, and bearer access to allowed project workflows. Existing organization permissions are rechecked at mutation commit.
- Add atomic revision-checked ENV patches and a metadata-only deployment feed. Publish the renamed `strckro` CLI (`skctl` and `strckro`) with legacy config/credential compatibility.
- Keep host service identifiers, paths, commands and signed update trust compatible. Publishing this release does not update an installed host; real Linux/systemd/Nginx/TLS acceptance remains separate from local fixtures.

## 1.0.3 — 2026-10-20

- Restart the active native app process after a failed sync/deployment without creating another release or replacing its deployed ENV. Restart checks process stability and configured HTTP health, reports progress and failures, and blocks overlapping project operations.
- Move ENV and deployment planning into a wide workspace with searchable variable rows, direct Environment / Build / Review navigation and unsaved-edit protection. Saving ENV applies it to the next deployment, including its build; Restart keeps the deployed ENV.
- Keep Deploy, Sync latest, ENV, Restart app and Logs visible on project cards. Restart supports native systemd apps; Docker Compose retains its deployment workflow.
- Explicit Sync latest retries a cached failed revision or returns to the latest commit after rollback when Auto deploy permits it. Configuration saves, background polling, disabled Auto deploy and Actions mode retain their separate behavior.
- Successful rollback updates the card, shows release IDs and identifies same-commit targets. Historical failure logs remain accessible without announcing a new failure or labeling a completed job as running.

## 1.0.2 — 2026-10-20

- Wait up to 30 seconds for live HTTP/TLS probes after a graceful Nginx reload when the managed configuration is correct. A new domain no longer rolls back immediately because an old worker rejects its TLS handshake; genuine configuration errors still fail immediately.
- Use fresh HTTP connections during readiness checks and distinguish certificate, HTTP routing and upstream failures.
- Regression tests cover delayed workers, retry limits, configuration failures and connection reuse. Before publication, the patch passed the real Verify API, all eight Nginx/TLS checks and HTTPS 200 on an existing Ubuntu host. Fresh installation and reboot acceptance remain separate.

## 1.0.1 — 2026-10-20

- Domain replacement and removal update the named certificate's exact domain set. Certificate preflight falls back to bounded public DNS queries when the host resolver retains a negative answer; HTTP-01 validation remains required.
- Add domains before configuring DNS, view the required A/AAAA records, then Verify to configure Nginx/TLS. Pending domains do not interrupt existing active domains or later app deployments. Refresh checks status without changing configuration.
- Show Cloudflare Proxy status from public IPv4/IPv6 DNS without requiring Proxy to be disabled, and check the origin TLS certificate with SNI, hostname and trust validation. The proxy's hidden origin IP and visitor-facing CDN certificate remain separate.
- Saved domain state and Nginx/TLS activation have separate outcomes, visible errors and explicit retry. Rejected removal of the last domain no longer counts as a successful sync. Dialogs prevent duplicate actions and ignore stale responses after closing or changing projects.
- Local automated fixtures cover the failure/retry paths; real certificate issuance and production recovery require host acceptance after installing this patch.

## 1.0.0 — 2026-10-15

- Stable release scope: one Ubuntu amd64 host and trusted repositories. Publication does not update an installed host.
- Web/API projects can deploy without a domain. Long-running Node.js, Bun, Go and Python-script Workers use no Portal-assigned port or HTTP probe; empty ENV is allowed. Workers build without starting a candidate consumer, stop the old service before cutover, check process stability and attempt recovery after activation failure.
- Installer/update/helper/CLI operations share maintenance leases, preserve consistent state snapshots and recover failed installation changes. Monitor usage writes also respect maintenance exclusion.
- Navigation groups related tasks; Settings has separate account, update and Monitor integration pages, with mobile keyboard/focus improvements.
- Retains v0.8.6–0.8.9 pnpm and Prisma compatibility, Node-major preservation and project-scoped Monitor field allowlists. Existing projects default to Web; service type and Worker runtime cannot change after a release exists.
- Operational Mail and remote `dpctl` are deferred. PHP/Compose/ASGI/WSGI and one-shot Workers are unsupported. Process stability does not certify queue/job success or exactly-once delivery.
- Validation uses local/Docker suites and fixtures. Clean-host provisioning, real helper/systemd/Nginx/TLS, reboot and whole-host restore remain unverified; see the [acceptance record](knowledge/plans/v1-acceptance-record.md). This release does not claim hostile-tenant isolation.

## 0.8.9 — 2026-10-10

- Resolve the Prisma CLI from installed package bin metadata, including Prisma 8 `dist/prisma.js`.
- Run Prisma 8 `contract emit` before build; retain `generate` for Prisma 2–7 and skip ordinary apps.
- Distinguish missing packages, invalid CLI entry points and contract errors, with redacted diagnostics. No database operations run automatically.

## 0.8.8 — 2026-10-09

- Restrict Monitor token deployment responses to explicit job, release-health, and event fields. Build/startup `failureLog` and private stored job metadata no longer reach the Monitor API; authorized Portal log readers retain their detailed diagnostics.
- Add a current Monitor API reference for AI clients and a proposed, separately versioned `dashboard-portal-client` plan. The client and its ENV-writing APIs are not part of this release.

## 0.8.7 — 2026-10-06

- Detect Prisma in Node/Bun projects and generate the installed client before build, with the project environment. No extra build script is required; no automatic migrations, seeding or CLI downloads.
- Support pnpm 12 and discover pnpm beside the selected Node runtime as well as global system locations. Setup installation remains optional.
- Show the detected npm/pnpm commands and lockfile in deployment configuration.

## 0.8.6 — 2026-10-06

- Add optional pnpm installation in Setup. Portal installation and updates never install pnpm automatically.
- Node projects select npm/pnpm from packageManager and lockfiles. Missing or mismatched pnpm fails with actionable guidance; project operations never download or switch the manager.
- Use pnpm for install, build, health checks, host startup and rollback with the selected Node runtime. Frozen pnpm lockfiles are enforced and relative dependency symlinks survive activation.
- Preserve redacted dependency-install errors in deployment logs instead of hiding the npm/pnpm root cause.
- See [pnpm projects](how-to/pnpm-projects.md) for setup, supported versions and project settings.

## 0.8.5 — 2026-09-30

- CLI `-h`/`--help` lists commands and options; `-v`/`--versions`/`--version` reports Portal and runtime versions without sudo. Command-specific help is available before privileged actions.
- Portal updates preserve the configured Node major, detecting the current runtime on legacy installations without a saved major.
- The installer prepares only the selected Portal Node major and links global Node/npm/npx to it. Unused Node 26 no longer blocks Node 20/22/24 updates; Node 26 selection prepares libatomic1.
- Older updaters that pass no major are supported through installer detection of the existing configuration or service runtime. Fresh installations still default to 24; existing project runtimes are retained.

## 0.8.4 — 2026-09-30

### Changed

- Sync, deploy, deployment wizard and rollback show progress on project cards without automatically opening a log dialog.
- Project cards refresh every 1.5 seconds during deployment and every 5 seconds while idle, including automatically triggered jobs. Hidden tabs pause requests.
- Cards show preparation, dependency installation, build, health checks, activation and the final result. Deployment logs remain available through an explicit details action.
- Automatic card updates preserve open menus/details and keyboard focus. Deployment summaries respect project access and exclude log messages and private failure details.

### Validation boundary

- Automated tests cover polling, concurrent project updates, terminal states, transient errors, focus preservation and scoped API summaries.
- Interactive browser and production-host acceptance remain unverified; publishing this release does not update an installed host.

## 0.8.3 — 2026-09-30

### Added

- Portal runtime support for Node.js 20.20.2+, 22.13+, 24.x and 26.x.
- Independent Node 20/22/24/26 selection for native Node projects, including build, health checks, host activation and release rollback.
- Installer `--node-major` option with checksum-verified runtimes; signed updates preserve the selected Portal major.
- SQLite compatibility adapter using better-sqlite3 on Node 20 and the existing node:sqlite driver on newer supported majors, with the same database file/schema.
- MIT license and practical installation, upgrade, backup and nvm documentation.

### Fixed

- Docker image includes the scripts and views needed by the Portal.
- Node 20 installation prepares native dependencies and readable service permissions before switching the application.

### Upgrade notes

- Default Portal and existing app runtime remains Node 24; Node 20 is retained for compatibility despite its upstream end of life.
- Back up Portal state and its existing encryption key together before updating.
- No database conversion is required for the driver adapter. Application-specific native dependencies may need a rebuild when changing Node.
- Local tests do not replace Ubuntu installation, systemd, Nginx/TLS and reboot acceptance checks.

Earlier releases: [GitHub Releases](https://github.com/raptercode/Strckro/releases).
