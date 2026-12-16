import { uiText } from "./i18n.js";
export function domainDnsStatus(result) {
  const labels = {
    ok: uiText("DNS verified"),
    proxied: uiText("DNS proxied by Cloudflare"),
    mismatch: uiText("DNS mismatch"),
    unresolved: uiText("DNS record missing"),
    error: uiText("DNS check failed"),
    checking: uiText("Checking DNS"),
  };
  return labels[result?.status] || uiText("DNS check pending");
}
export function domainProxyStatus(result) {
  return result?.proxy?.detected || result?.status === "proxied"
    ? uiText("Proxy enabled (Cloudflare)")
    : result?.resolved?.length
      ? uiText("Cloudflare proxy not detected")
      : uiText("Proxy status unknown");
}
export function domainReadiness(dns, edge) {
  if (["mismatch", "unresolved", "error"].includes(dns?.status))
    return { label: uiText("Invalid Configuration"), variant: "needs" };
  return edge?.passed &&
    edge?.tls?.status === "valid" &&
    ["ok", "proxied"].includes(dns?.status)
    ? { label: uiText("Valid Configuration"), variant: "ready" }
    : { label: uiText("Pending Verification"), variant: "muted" };
}
export function domainDnsRecords(hostname, result) {
  const addresses = result?.expected || [];
  const hasIPv4 = addresses.some((x) => !x.includes(":"));
  return addresses.map((value) => ({
    type: value.includes(":") ? "AAAA" : "A",
    name: hostname,
    value,
    optional: hasIPv4 && value.includes(":"),
  }));
}
export const MAX_DOMAINS = 10;
// One sentence on what to do next, for the DNS status of a domain.
export function domainDetail(result) {
  if (result?.status === "proxied")
    return uiText("Cloudflare proxy is enabled. You can verify and issue TLS while it is active. Check that the origin in Cloudflare points to the IP below.");
  if (result?.status === "ok")
    return uiText("DNS points to this host. Select Verify to enable Nginx and TLS.");
  if (result?.status === "unresolved")
    return uiText("No DNS record found yet. Set the records below, allow time for propagation, then select Verify again.");
  if (result?.status === "mismatch")
    return uiText("DNS points to a different host. Update the records below, then select Verify again.");
  return result?.detail || uiText("Domain added. Checking DNS and TLS.");
}
// TLS is the origin's own certificate, apart from what a CDN shows visitors.
export function domainTls(edge) {
  const tls = edge?.tls;
  if (tls?.status === "valid") return { text: uiText("TLS ready"), ready: true };
  if (edge?.status === "not-loaded") return { text: uiText("TLS awaiting verification"), ready: false };
  if (tls?.status === "invalid")
    return { text: uiText("TLS certificate failed verification"), ready: false };
  if (tls?.status === "unreachable")
    return { text: uiText("TLS origin unreachable"), ready: false };
  if (edge?.status === "checking")
    return { text: uiText("Checking TLS"), ready: false };
  return { text: uiText("TLS pending"), ready: false };
}
export function domainError(error) {
  if (error.message === "Enter a valid DNS hostname.")
    return new Error(uiText("Enter a hostname such as api.example.com without a scheme or path."));
  if (/failed to fetch|networkerror/i.test(error.message))
    return new Error(uiText("Could not reach the portal. Refresh to check whether your changes were saved."));
  return error;
}
// A domain removal that the host refused: the saved list no longer holds a
// host that Nginx still serves, so cleanup can be retried explicitly.
export function needsCleanup(domains) {
  const saved = domains?.hosts || [];
  return (
    !!domains?.syncError &&
    (domains?.activeHosts || []).some((host) => !saved.includes(host))
  );
}
