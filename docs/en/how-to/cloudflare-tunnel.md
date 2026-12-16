# Cloudflare Tunnel

[ภาษาไทย](../../th/how-to/cloudflare-tunnel.md)

Publish the Portal and web applications through Cloudflare, without a public IP address or open web ports. Mail cannot go through a tunnel, and workers have no HTTP.

## API token

In Cloudflare, **My Profile → API Tokens → Create Token → Custom token**:

- Account › Cloudflare Tunnel › Edit
- Zone › DNS › Edit
- Zone › Zone › Read

Limit the token to the account and zones Strckro should manage. It is stored encrypted on the host and is never shown again.

## Connect and publish

1. Open **Infrastructure → Cloudflare Tunnel** (owner only), paste the token and select **Connect Cloudflare**. The Account ID is needed only when the token reaches more than one account. Strckro creates a tunnel, installs `cloudflared` from Cloudflare's package repository and starts `strckro-tunnel.service`.
2. Enter a public hostname, choose the Portal or a web project, and select **Publish hostname**. Strckro adds the Nginx route, the tunnel ingress rule and a proxied CNAME record.
3. If the hostname already has an A, AAAA or CNAME record, Strckro lists it and replaces it only after you confirm.

The hostname must belong to a zone in the same account. Cloudflare's free certificate covers one subdomain level (`app.example.com`, not `a.b.example.com`). No certificate is issued on the host, and the project's **Manage domain** screen is not involved: that screen remains the direct route through ports 80 and 443.

**Remove** deletes the route and the DNS record that still points at this tunnel. **Disconnect** does so for every hostname, then removes the connector and the tunnel. **Apply again** rewrites the host and Cloudflare from the saved list.

## Install on a host without a public address

```bash
sudo ./strckro.sh --tunnel --domain=portal.example.com --email=admin@example.com
```

`--tunnel` installs no Portal site on ports 80/443 and requests no certificate; updates keep the choice. Reach the Portal the first time over SSH, then publish the Portal hostname:

```bash
ssh -L 3100:127.0.0.1:3100 user@host
```

Open `http://localhost:3100`. `--tunnel` needs the flags shown above; the Setup UI and `install.sh` do not offer it yet.

## How it is wired

`cloudflared` talks to Nginx over `/run/strckro-tunnel/nginx.sock`, reachable only by root and the `strckro-tunnel` group. Nginx takes the visitor address from `CF-Connecting-IP` on that socket only, so sign-in limits and `X-Real-IP` keep working and a deployed project cannot forge them. Routes are in `/etc/nginx/sites-available/strckro-tunnel.conf`; the connector token is in `/etc/hostmgr/tunnel/token.env` (root only).

## Troubleshoot

- `systemctl status strckro-tunnel` and `journalctl -u strckro-tunnel`
- *Connector running* but Cloudflare status not *healthy*: the host needs outbound access to Cloudflare (port 7844, TCP and UDP).
- A token was revoked: **Disconnect**, then accept **Disconnect anyway** and delete the tunnel and DNS records in Cloudflare.
