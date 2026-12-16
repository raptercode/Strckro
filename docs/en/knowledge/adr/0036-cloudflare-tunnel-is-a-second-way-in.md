# ADR 0036: Cloudflare Tunnel is a second way in, managed with an API token

[ภาษาไทย](../../../th/knowledge/adr/0036-cloudflare-tunnel-is-a-second-way-in.md)

- Status: Accepted
- Date: 2026-12-14

## Context

Every domain reached the host through Nginx on public ports 80 and 443, with a Let's Encrypt certificate. Hosts behind NAT, or owners who do not want open web ports, could not be served. The owner chose to cover both the Portal and projects, and to let the Portal manage Cloudflare with an API token.

## Decision

- **A separate path.** The tunnel has its own Nginx site and hostname list. Project domains, certificates and the direct Portal site are not changed by it.
- **Portal manages Cloudflare, helper manages the host.** The Portal creates a remotely managed tunnel, ingress rules and proxied CNAMEs; the root helper (`tunnel-apply`, `tunnel-remove`, `tunnel-status`) installs `cloudflared`, runs it as its own user and renders the site. The helper reads ports and Nginx settings from the database, not from the request.
- **Unix socket, not loopback.** Trusting `CF-Connecting-IP` from 127.0.0.1 would let any deployed project choose its visitor address. The socket directory admits only root and the connector's group.
- **Secrets.** The API token is vault-encrypted in Portal state. The connector token is not stored by the Portal; it is written to a root-only file.
- **No silent DNS takeover.** Existing address records are replaced only on confirmation, removal deletes only a record that still points at the tunnel, and the mail hostname is refused.
- **`--tunnel` install.** A host without a public address installs without the public Portal site and certificate.

## Consequences

- TLS for tunnel hostnames ends at Cloudflare, which can read the traffic.
- Turning off or deleting a project keeps the rules above: off answers 502; delete removes its hostnames.
- The token can edit DNS in every zone it is scoped to.

## Not verified

No real Cloudflare account, `cloudflared`, Nginx or systemd was used; Cloudflare and the helper are simulated in tests. To check on a host: `nginx -t` with the Unix-socket site and its reload; the `unix:` ingress service; `TUNNEL_TOKEN` in the unit; the apt repository install; the socket after an Nginx restart and a reboot; the visitor address in `X-Real-IP`; and a `--tunnel` install.
