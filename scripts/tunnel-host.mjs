// Host side of Cloudflare Tunnel: the cloudflared service and the Nginx site it talks to.
//
// cloudflared reaches Nginx over a Unix socket, not loopback TCP. Nginx has to believe
// CF-Connecting-IP from the connector, and believing it from 127.0.0.1 would let any deployed
// project choose its own visitor address. Only root and the connector's group can reach the
// socket's directory, so only they can speak for a visitor.
//
// The tunnel is a separate way in: it has its own site file and never edits the project or
// Portal sites that serve ports 80 and 443.

export const TUNNEL_SITE_NAME = 'strckro-tunnel.conf';
export const TUNNEL_PORTAL_TARGET = '@portal';
export const TUNNEL_MAX_ROUTES = 50;
export const TUNNEL_USER = 'strckro-tunnel';
export const TUNNEL_SERVICE = 'strckro-tunnel.service';
export const TUNNEL_SOCKET_DIR = '/run/strckro-tunnel';
export const TUNNEL_SOCKET = `${TUNNEL_SOCKET_DIR}/nginx.sock`;
export const CLOUDFLARED = '/usr/bin/cloudflared';

const HOSTNAME = /^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const TARGET = /^(?:@portal|[a-z][a-z0-9-]{0,62})$/;
const TOKEN = /^[A-Za-z0-9+/_=-]{40,4096}$/;

export function validateTunnelRoutes(routes) {
  if (!Array.isArray(routes) || routes.length > TUNNEL_MAX_ROUTES) throw new Error(`A tunnel takes up to ${TUNNEL_MAX_ROUTES} hostnames.`);
  const seen = new Set();
  return routes.map((route) => {
    const hostname = String(route?.hostname ?? '');
    const target = String(route?.target ?? '');
    if (!HOSTNAME.test(hostname) || !TARGET.test(target) || seen.has(hostname)) throw new Error('A tunnel route is invalid.');
    seen.add(hostname);
    return { hostname, target };
  });
}

export const validTunnelToken = (token) => typeof token === 'string' && TOKEN.test(token);

const proxyBlock = (port, extra = '') => `    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
${extra}    }
`;

// sites: [{ hostname, port, portal, directives }]. portal settings mirror the installer's Portal site.
export function renderTunnelSite(sites, { socket = TUNNEL_SOCKET, proxySnippet = null, limits = false } = {}) {
  const servers = sites.map((site) => {
    const settings = site.portal
      ? `    server_tokens off;\n    client_max_body_size 64k;\n    add_header X-Frame-Options "DENY" always;\n`
      : site.directives ?? '';
    const extra = site.portal
      ? [
          proxySnippet ? `        include ${proxySnippet};\n` : '',
          limits ? '        limit_req zone=strckro_requests burst=200 nodelay;\n        limit_req_status 429;\n        limit_req_log_level warn;\n' : '',
          '        proxy_set_header Connection "";\n        proxy_read_timeout 600s;\n        proxy_send_timeout 600s;\n'
        ].join('')
      : '';
    return `server {
    listen unix:${socket};
    server_name ${site.hostname};
    set_real_ip_from unix:;
    real_ip_header CF-Connecting-IP;
    real_ip_recursive off;
${settings}    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
    if ($http_x_forwarded_proto = http) { return 308 https://$host$request_uri; }
${proxyBlock(site.port, extra)}}
`;
  });
  return `# Managed by Dashboard Portal. Do not edit.
server {
    listen unix:${socket} default_server;
    server_name _;
    return 404;
}
${servers.join('')}`;
}

export const tmpfilesConfig = () => `d ${TUNNEL_SOCKET_DIR} 0750 root ${TUNNEL_USER} -\n`;

// Nginx can leave a Unix socket behind when it stops, and then refuses to start again.
export const nginxDropIn = () => `[Service]\nExecStartPre=-/bin/rm -f ${TUNNEL_SOCKET}\n`;

export function tunnelUnit(environmentFile) {
  return `[Unit]
Description=Strckro Cloudflare Tunnel connector
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=simple
User=${TUNNEL_USER}
Group=${TUNNEL_USER}
EnvironmentFile=${environmentFile}
ExecStart=${CLOUDFLARED} --no-autoupdate tunnel run
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true

[Install]
WantedBy=multi-user.target
`;
}
