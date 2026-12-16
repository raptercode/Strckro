# Strckro names

Use **Strckro** for the product and `strckro-<version>.tar.gz` for current release archives. Older archives named `dashboard-portal-*` refer to the same product. The installer domain remains `dashboard-portal.cloud`.

The runtime still reads documented `HOSTMGR_*` settings. Only use a `STRCKRO_*` variable where your installed version reads it, for example `STRCKRO_UPDATE_PRIVATE_KEY_PATH` on a release workstation. `hostmgr_session` is a server-managed cookie, `dp_` is an issued CLI token prefix and `modern-host-manager:dev` is the local Compose image tag.

**Prompt for your AI assistant**

> Inspect the installed Strckro version and my deployment templates. List legacy references by file and line, without printing secrets. Update product text, archive URLs and supported settings to match that version. Preserve working environment keys, service paths and volumes. Keep cookie values and issued tokens intact. Show the diff and verify configuration and sign-in before applying any host changes.
