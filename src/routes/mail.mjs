import { dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseEnvironmentDocument, updateEnvironmentDocument } from '../../public/ui/environment-editor.js';
import { clientBucket } from '../client-address.mjs';
import { createFailureWindow } from '../failure-window.mjs';
import { appendAudit, initialMailState, validateDomain, validateEnvironmentContent, InputError } from '../core.mjs';
import { callHostHelper } from '../helper-client.mjs';
import { createGate, hashPassword, validateEmail, validateOwnerLogin, validateStrongPassword, verifyPasswordAsync } from '../auth.mjs';
import { checkSmtpOutbound } from '../mail-check.mjs';
import { checkDkimRecord, checkDmarcRecord, checkMailHostnameDns, checkMailMx, checkPtrRecord, checkSpfRecord } from '../dns-check.mjs';
import { MAIL_MAX_DOMAINS, dkimSelector, generateDkimKeyPair, mailDnsRecords, smtpDeliver, smtpSubmit, spfExpectedToken, suggestMailDefaults, validateLocalPart, validateMailHostname, validateOutboundMode } from '../mail-service.mjs';
import { composeMessage, readMessage, summarizeMessage } from '../mail-message.mjs';
import { MailStoreError, createHelperMailStore, createLocalMailStore } from '../mail-store.mjs';
import { MAIL_LIST_LIMIT, MAIL_LIST_MAX } from '../../scripts/maildir-store.mjs';
import { MAIL_CONFIG_VERSION, MAIL_SUBMISSION_LIMITS, buildMailPortPlan, demoInboundMailReadiness, submissionLogin } from '../../scripts/mail-host-config.mjs';
import { DELIVERY_HOURS_DEFAULT, DELIVERY_HOURS_MAX, DELIVERY_LIMIT_DEFAULT, DELIVERY_LIMIT_MAX, normalizeDeliveryReport, normalizeQueueSummary } from '../../scripts/mail-delivery-log.mjs';
import { simulateDeliveryRecords, simulateQueueSummary } from '../mail-delivery-sandbox.mjs';
import { AccessError } from '../access-api.mjs';
import { NotFoundError, readJson, sendJson, constantEqual } from '../http.mjs';
import { sessionIdHash, ABSENT_ACCOUNT_PASSWORD } from '../session-cookie.mjs';

export function createMailRoutes({ options, mode, store, statePath, secureCookie, proxyToken, vault, requireSession }) {
  const mailOutboundCheck = options.mailOutboundCheck ?? checkSmtpOutbound;
  const mailInboundCheck = options.mailInboundCheck ?? (() => checkMailInboundReadiness(mode, process.env.HOSTMGR_DEPLOY_HELPER_SOCKET));
  const mailDns = {
    hostname: options.mailHostnameCheck ?? checkMailHostnameDns,
    mx: options.mailMxCheck ?? checkMailMx,
    spf: options.mailSpfCheck ?? checkSpfRecord,
    dkim: options.mailDkimCheck ?? checkDkimRecord,
    dmarc: options.mailDmarcCheck ?? checkDmarcRecord,
    ptr: options.mailPtrCheck ?? checkPtrRecord
  };
  const mailSend = options.mailSend ?? smtpSubmit;
  const mailDeliver = options.mailDeliver ?? smtpDeliver;
  const mailHelper = options.mailHelper ?? callHostHelper;
  // Every mail change on a real host is one typed request to the root-owned helper.
  const callMailHelper = async (request, unavailable) => {
    const socketPath = options.mailHelperSocket ?? process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) throw new InputError(unavailable);
    return mailHelper(socketPath, request);
  };
  // The mailbox reader: the helper on a real host, a private directory in the sandbox.
  const mailStore = options.mailStore ?? (mode === 'host'
    ? createHelperMailStore({ call: (request) => callMailHelper(request, 'Host mailbox access is not available. Re-run the Strckro installer.'), spoolDirectory: join(dirname(statePath), 'mail-outbox') })
    : createLocalMailStore(options.mailStoreRoot ?? join(dirname(statePath), 'mail-sandbox')));
  const mailboxLoginFailures = createFailureWindow();
  const mailboxSessions = new Map();
  let mailboxPolicyUpdate = Promise.resolve();
  const mailboxPasswordChecks = createGate(2, 16);

  function mailboxSession(request) {
    const token = request.headers.cookie?.match(/(?:^|;\s*)strckro_webmail=([\w-]{43})(?:;|$)/)?.[1];
    const key = token && sessionIdHash(token);
    const session = key && mailboxSessions.get(key);
    if (!session || session.expiresAt <= Date.now()) return null;
    const mailbox = store.read((state) => state.mail?.mailboxes.find((item) => item.id === session.mailboxId));
    if (!mailbox || (mailbox.webmailAuthVersion ?? null) !== session.authVersion) return null;
    const { id, localPart, domain, displayName, sendEnabled } = mailbox;
    return { key, csrf: session.csrf, mailbox: { id, localPart, domain, displayName, sendEnabled: sendEnabled !== false } };
  }

  function mailboxCookie(token, maxAge) {
    return `strckro_webmail=${token}; HttpOnly; SameSite=Strict; Path=/api/webmail/; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;
  }

  async function handleWebmail(request, response, url) {
    if (request.method === 'POST' && url.pathname === '/api/webmail/login') return await handleMailboxLogin(request, response);
    const session = mailboxSession(request);
    if (request.method === 'GET' && url.pathname === '/api/webmail/session') {
      return sendJson(response, 200, { mailbox: session?.mailbox ?? null, csrfToken: session?.csrf ?? null });
    }
    if (!session) return sendJson(response, 401, { error: 'Sign in to your mailbox.' });
    if (request.method !== 'GET' && !constantEqual(request.headers['x-csrf-token'], session.csrf)) {
      return sendJson(response, 403, { error: 'Invalid CSRF token.' });
    }
    if (request.method === 'POST' && url.pathname === '/api/webmail/logout') {
      mailboxSessions.delete(session.key);
      response.setHeader('Set-Cookie', mailboxCookie('', 0));
      return sendJson(response, 200, { ok: true });
    }
    if (await dispatchMailbox(request, response, url, '/api/webmail/mailboxes/', session)) return;
    return sendJson(response, 404, { error: 'API endpoint not found.' });
  }

  async function handleMailboxLogin(request, response) {
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
      return sendJson(response, 415, { error: 'Use a JSON request.' });
    }
    const { email, password } = validateOwnerLogin(await readJson(request, 2048));
    const addressKey = `ip:${clientBucket(request, proxyToken)}`;
    const accountKey = `mailbox:${sessionIdHash(email)}`;
    if (mailboxLoginFailures.blocked(addressKey, 5) || mailboxLoginFailures.blocked(accountKey, 10)) {
      return sendJson(response, 429, { error: 'Too many sign-in attempts. Try again later.' });
    }
    const mailbox = store.read((state) => state.mail?.configure?.status === 'configured' &&
      state.mail.mailboxes.find((item) => `${item.localPart}@${item.domain}` === email));
    mailboxLoginFailures.fail(addressKey);
    mailboxLoginFailures.fail(accountKey);
    let verified;
    try {
      verified = await mailboxPasswordChecks(async () => {
        if (mode === 'host' && mailbox && !/[\r\n\0]/.test(password)) {
          const result = await callMailHelper({
            operation: 'authenticate-mailbox', domain: mailbox.domain, localPart: mailbox.localPart, password
          }, 'Mailbox sign-in is unavailable.');
          if (!result.ok) throw new Error('Mailbox authentication unavailable.');
          return result.authenticated === true;
        }
        const hash = mailbox && mode === 'demo'
          ? store.read((state) => state.mail.demoMailboxPasswordHashes?.[mailbox.id])
          : null;
        return await verifyPasswordAsync(password, hash || ABSENT_ACCOUNT_PASSWORD) && Boolean(hash);
      });
    } catch {
      mailboxLoginFailures.forgive(addressKey);
      mailboxLoginFailures.forgive(accountKey);
      return sendJson(response, 503, { error: 'Mailbox sign-in is temporarily unavailable.' });
    }
    const unchanged = mailbox && store.read((state) => state.mail?.mailboxes.some((item) =>
      item.id === mailbox.id && item.webmailAuthVersion === mailbox.webmailAuthVersion));
    if (!verified || !unchanged) return sendJson(response, 401, { error: 'Invalid mailbox address or password.' });
    mailboxLoginFailures.forgive(addressKey);
    mailboxLoginFailures.clear(accountKey);
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const maxAge = 8 * 60 * 60;
    const previous = mailboxSession(request);
    if (previous) mailboxSessions.delete(previous.key);
    for (const [key, session] of mailboxSessions) if (session.expiresAt <= Date.now()) mailboxSessions.delete(key);
    if (mailboxSessions.size >= 10_000) mailboxSessions.delete(mailboxSessions.keys().next().value);
    mailboxSessions.set(sessionIdHash(token), { mailboxId: mailbox.id, authVersion: mailbox.webmailAuthVersion ?? null, csrf: csrfToken, expiresAt: Date.now() + maxAge * 1000 });
    response.setHeader('Set-Cookie', mailboxCookie(token, maxAge));
    return sendJson(response, 200, { ok: true });
  }

  async function handleMailOutboundCheck(request, response) {
    if (!requireSession(request, response, true)) return;
    const report = await mailOutboundCheck();
    await store.update((state) => {
      state.mail ??= initialMailState();
      state.mail.readiness ??= { checkedAt: null, outbound: null, inbound: null };
      state.mail.readiness.outbound = report;
      state.mail.readiness.checkedAt = new Date().toISOString();
      appendAudit(state, {
        action: 'mail.outbound_check',
        outcome: 'success',
        actor: 'owner',
        target: 'smtp-egress',
        detail: `Outbound SMTP: ${report.ports.map((item) => `${item.port}=${item.status}`).join(', ')} → ${report.recommendation.mode}`
      });
    });
    return sendJson(response, 200, report);
  }

  async function handleMailReadinessCheck(request, response) {
    if (!requireSession(request, response, true)) return;
    const [outbound, inbound] = await Promise.all([mailOutboundCheck(), mailInboundCheck()]);
    const report = { checkedAt: new Date().toISOString(), outbound, inbound };
    await store.update((state) => {
      state.mail ??= initialMailState();
      state.mail.readiness = { checkedAt: report.checkedAt, outbound, inbound };
      appendAudit(state, {
        action: 'mail.readiness_check',
        outcome: 'success',
        actor: 'owner',
        target: 'mail-ports',
        detail: `Outbound ${outbound.ports.map((item) => `${item.port}=${item.status}`).join(', ')}; inbound ${inbound.ports.map((item) => `${item.port}=${item.status}`).join(', ')}`.slice(0, 240)
      });
    });
    return sendJson(response, 200, report);
  }

  function pendingDnsRecord() {
    return { status: 'pending', checkedAt: null, detail: null };
  }

  function mailEnabled(mail) {
    return Boolean(mail?.betaOptInAt || mail?.configure?.status === 'configured');
  }

  function requireMailOptIn() {
    if (!store.read((state) => mailEnabled(state.mail))) throw new InputError('Enable Mail Beta in Mail setup first.');
  }

  function mailSettingsView() {
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    const relayHost = mail.relay?.host ?? null;
    return {
      mail: {
        betaEnabled: mailEnabled(mail),
        hostname: mail.hostname,
        hostnameCheck: mail.hostnameCheck ?? null,
        outboundMode: mail.outboundMode,
        readiness: mail.readiness ?? { checkedAt: null, outbound: null, inbound: null },
        relay: mail.relay ? { host: mail.relay.host, port: mail.relay.port, username: mail.relay.username, hasPassword: Boolean(mail.relay.encryptedSecret) } : null,
        configure: mail.configure,
        ptr: mail.ptr,
        lastTest: mail.lastTest,
        domains: (mail.domains ?? []).map((entry) => {
          const selector = entry.dkim?.selectors?.find((item) => item.state === 'active') ?? entry.dkim?.selectors?.[0] ?? null;
          return {
            domain: entry.domain,
            createdAt: entry.createdAt,
            mailboxCount: (mail.mailboxes ?? []).filter((item) => item.domain === entry.domain).length,
            dns: entry.dns,
            dkimSelector: selector?.selector ?? null,
            records: mail.hostname && selector
              ? mailDnsRecords({ hostname: mail.hostname, domain: entry.domain, mode: mail.outboundMode, relayHost, selector: selector.selector, publicKey: selector.publicKey })
              : null
          };
        }),
        mailboxes: mail.mailboxes ?? [],
        // A host configured before the current generated configuration lacks the
        // submission limits and sender checks until it is applied again.
        configCurrent: mail.configure?.status === 'configured' && (mode !== 'host' || (mail.configure.configVersion ?? 1) >= MAIL_CONFIG_VERSION),
        smtpCredentials: (mail.submissionCredentials ?? []).map(publicSmtpCredential),
        smtpBlocked: smtpCredentialBlocker(mail)
      },
      projects: snapshot.projects.map((project) => ({ slug: project.slug, name: project.name ?? project.slug })),
      submissionLimits: MAIL_SUBMISSION_LIMITS,
      tool: snapshot.tools.mail ?? null,
      suggestions: suggestMailDefaults(snapshot.projects),
      vaultReady: Boolean(vault),
      maxDomains: MAIL_MAX_DOMAINS,
      dkimSelectorDefault: dkimSelector(),
      mode
    };
  }

  async function handleMailHostname(request, response) {
    if (!requireSession(request, response, true)) return;
    const hostname = validateMailHostname((await readJson(request)).hostname);
    let check = null;
    try { check = await mailDns.hostname(hostname); } catch { /* The A/AAAA check is advisory at this step. */ }
    await store.update((state) => {
      state.mail ??= initialMailState();
      state.mail.hostname = hostname;
      state.mail.hostnameCheck = check ? {
        status: check.proxied ? 'proxied' : check.status,
        checkedAt: new Date().toISOString(),
        detail: check.proxied ? 'Mail hostname must be DNS-only: CDN proxies cannot carry SMTP.' : (check.detail ?? null)
      } : null;
      state.mail.ptr = pendingDnsRecord();
      appendAudit(state, { action: 'mail.hostname_configure', outcome: 'success', actor: 'owner', target: hostname, detail: 'Mail hostname configured' });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailDomainAdd(request, response) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before adding a mail domain.');
    const domain = validateDomain({ hostname: (await readJson(request)).domain });
    const keyPair = generateDkimKeyPair();
    const encryptedPrivateKey = vault.encrypt(keyPair.privateKeyPem);
    let configured = false;
    await store.update((state) => {
      state.mail ??= initialMailState();
      if (state.mail.domains.some((item) => item.domain === domain)) throw new InputError('This mail domain is already configured.');
      if (state.mail.domains.length >= MAIL_MAX_DOMAINS) throw new InputError(`A host supports at most ${MAIL_MAX_DOMAINS} mail domains.`);
      state.mail.domains.push({
        domain,
        dkim: { selectors: [{ selector: keyPair.selector, publicKey: keyPair.publicKey, encryptedPrivateKey, state: 'active' }] },
        dns: { mx: pendingDnsRecord(), spf: pendingDnsRecord(), dkim: pendingDnsRecord(), dmarc: pendingDnsRecord() },
        createdAt: new Date().toISOString()
      });
      configured = state.mail.configure?.status === 'configured';
      appendAudit(state, { action: 'mail.domain_add', outcome: 'success', actor: 'owner', target: domain, detail: `DKIM selector ${keyPair.selector} generated (RSA 2048); private key stored encrypted` });
    });
    // A mail service that is already running learns the domain now. Its DNS
    // records are the owner's to publish afterwards; they never hold this back
    // and the service is not configured a second time (ADR 0033).
    if (mode === 'host' && configured) {
      try {
        const result = await callMailHelper({ operation: 'sync-mail-domains' }, 'Host mail configuration is not available. Re-run the Strckro installer.');
        if (!result.ok) throw new InputError(result.error || 'The host rejected the new mail domain.');
      } catch (error) {
        await store.update((state) => {
          state.mail.domains = state.mail.domains.filter((item) => item.domain !== domain);
          appendAudit(state, { action: 'mail.domain_add', outcome: 'failure', actor: 'owner', target: domain, detail: 'The host did not accept the domain; it was removed again' });
        });
        throw error instanceof InputError ? error : new InputError('The host could not apply the new mail domain. Nothing was changed.');
      }
    }
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailDomainDelete(request, response, domainName, url) {
    if (!requireSession(request, response, true)) return;
    const force = url.searchParams.get('force') === 'true';
    const snapshot = store.snapshot();
    const entry = (snapshot.mail?.domains ?? []).find((item) => item.domain === domainName);
    if (!entry) throw new NotFoundError('Mail domain was not found.');
    const attached = (snapshot.mail?.mailboxes ?? []).filter((item) => item.domain === domainName);
    if (attached.length && !force) throw new InputError(`This domain still has ${attached.length} mailbox(es). Delete them first or pass force=true.`);
    if (mode === 'host' && snapshot.mail?.configure?.status === 'configured') {
      const result = await callMailHelper({ operation: 'remove-mail-domain', domain: domainName, force }, 'Host mail cleanup is not configured. Re-run the Strckro installer.');
      if (!result.ok) throw new InputError(result.error || 'Host mail domain cleanup was rejected.');
    }
    await store.update((state) => {
      state.mail.domains = state.mail.domains.filter((item) => item.domain !== domainName);
      for (const mailbox of state.mail.mailboxes ?? []) {
        if (mailbox.domain === domainName && state.mail.demoMailboxPasswordHashes) delete state.mail.demoMailboxPasswordHashes[mailbox.id];
      }
      state.mail.mailboxes = (state.mail.mailboxes ?? []).filter((item) => item.domain !== domainName);
      // The helper already dropped this domain's project SMTP logins with the domain.
      for (const credential of (state.mail.submissionCredentials ?? []).filter((item) => item.domain === domainName)) removeSmtpEnvironment(state, credential);
      state.mail.submissionCredentials = (state.mail.submissionCredentials ?? []).filter((item) => item.domain !== domainName);
      appendAudit(state, { action: 'mail.domain_remove', outcome: 'success', actor: 'owner', target: domainName, detail: force && attached.length ? `Removed with ${attached.length} mailbox(es)` : 'Removed mail domain' });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailDnsCheck(request, response, domainName) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    const record = String(body.record ?? 'all');
    // The interface looks at DNS again by itself; that is not an owner action.
    const background = body.background === true;
    if (!['mx', 'spf', 'dkim', 'dmarc', 'all'].includes(record)) throw new InputError('Record must be mx, spf, dkim, dmarc, or all.');
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    const entry = (mail.domains ?? []).find((item) => item.domain === domainName);
    if (!entry) throw new NotFoundError('Mail domain was not found.');
    if (!mail.hostname) throw new InputError('Configure the mail hostname before checking DNS records.');
    const selector = entry.dkim?.selectors?.find((item) => item.state === 'active') ?? entry.dkim?.selectors?.[0] ?? null;
    const relayHost = mail.relay?.host ?? null;
    const wanted = record === 'all' ? ['mx', 'spf', 'dkim', 'dmarc'] : [record];
    const results = {};
    await Promise.all(wanted.map(async (kind) => {
      if (kind === 'mx') results.mx = await mailDns.mx(entry.domain, mail.hostname);
      else if (kind === 'spf') results.spf = await mailDns.spf(entry.domain, spfExpectedToken({ mode: mail.outboundMode, hostname: mail.hostname, relayHost }));
      else if (kind === 'dkim') results.dkim = selector
        ? await mailDns.dkim(selector.selector, entry.domain, selector.publicKey)
        : { status: 'error', checkedAt: new Date().toISOString(), detail: 'No DKIM key exists for this domain.' };
      else if (kind === 'dmarc') results.dmarc = await mailDns.dmarc(entry.domain);
    }));
    await store.update((state) => {
      const target = (state.mail?.domains ?? []).find((item) => item.domain === domainName);
      if (!target) return;
      const changed = Object.entries(results).some(([kind, value]) => target.dns?.[kind]?.status !== value.status);
      for (const [kind, value] of Object.entries(results)) target.dns[kind] = value;
      // An automatic re-check is recorded only when a record changed state, so the audit log is not filled with repeats.
      if (!background || changed) appendAudit(state, { action: 'mail.dns_check', outcome: 'success', actor: 'owner', target: `${record}:${domainName}`, detail: Object.entries(results).map(([kind, value]) => `${kind}=${value.status}`).join(', ') });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailPtrCheck(request, response) {
    if (!requireSession(request, response, true)) return;
    const mail = store.snapshot().mail ?? initialMailState();
    if (!mail.hostname) throw new InputError('Configure the mail hostname before checking PTR.');
    const result = await mailDns.ptr(mail.hostname);
    await store.update((state) => {
      state.mail.ptr = result;
      appendAudit(state, { action: 'mail.dns_check', outcome: 'success', actor: 'owner', target: `ptr:${mail.hostname}`, detail: `ptr=${result.status}` });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailOutboundMode(request, response) {
    if (!requireSession(request, response, true)) return;
    const input = validateOutboundMode(await readJson(request));
    if (input.relay && !vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before saving relay credentials.');
    await store.update((state) => {
      state.mail ??= initialMailState();
      state.mail.outboundMode = input.mode;
      state.mail.relay = input.relay
        ? { host: input.relay.host, port: input.relay.port, username: input.relay.username, encryptedSecret: vault.encrypt(input.relay.password) }
        : null;
      appendAudit(state, { action: 'mail.outbound_mode_configure', outcome: 'success', actor: 'owner', target: input.mode, detail: input.relay ? `Relay ${input.relay.host}:${input.relay.port} saved without exposing its password` : 'Direct MX delivery selected' });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailConfigure(request, response) {
    if (!requireSession(request, response, true)) return;
    requireMailOptIn();
    if ((await readJson(request)).confirm !== true) throw new InputError('Explicit confirmation is required.');
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    if (snapshot.tools.mail?.status !== 'Installed') throw new InputError('Install the mail server packages before configuring.');
    if (!mail.hostname) throw new InputError('Configure the mail hostname first.');
    if (!mail.domains?.length) throw new InputError('Add at least one mail domain first.');
    if (!mail.outboundMode) throw new InputError('Choose an outbound mode first.');
    if (mail.outboundMode !== 'direct' && !mail.relay?.encryptedSecret) throw new InputError('Save the relay credentials before configuring.');
    let hostConfiguration = null;
    if (mode === 'host') {
      assertHostMailReadiness(mail);
      const result = await callMailHelper({ operation: 'configure-mail' }, 'Host mail configuration is not available. Re-run the Strckro installer.');
      if (!result.ok) throw new InputError(result.error || 'Host mail configuration was rejected.');
      hostConfiguration = result;
    }
    await store.update((state) => {
      state.mail.configure = {
        status: 'configured',
        simulated: mode === 'demo',
        at: new Date().toISOString(),
        configVersion: mode === 'demo' ? MAIL_CONFIG_VERSION : (Number.isInteger(hostConfiguration?.configVersion) ? hostConfiguration.configVersion : 1),
        // Which public listeners the host really opened (a failed certificate keeps them on loopback).
        inbound: mode === 'demo' ? null : {
          smtp: hostConfiguration?.inbound?.smtp === true,
          submission: hostConfiguration?.inbound?.submission === true,
          imaps: hostConfiguration?.inbound?.imaps === true
        },
        detail: mode === 'demo'
          ? 'Simulated: Postfix/Dovecot/OpenDKIM configuration was not applied to this machine.'
          : (hostConfiguration?.notice || 'Host mail services configured only for the ports permitted by the latest readiness check.')
      };
      appendAudit(state, { action: 'mail.configure', outcome: 'success', actor: 'owner', target: state.mail.hostname, detail: `${state.mail.domains.length} domain(s), mode ${state.mail.outboundMode}${mode === 'demo' ? ' (simulated)' : ''}` });
    });
    return sendJson(response, 200, mailSettingsView());
  }

  async function handleMailboxCreate(request, response) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    if (mail.configure?.status !== 'configured') throw new InputError('Complete the mail installation step before creating mailboxes.');
    const domain = validateDomain({ hostname: body.domain });
    if (!mail.domains.some((item) => item.domain === domain)) throw new InputError('Selected mail domain is not configured.');
    const localPart = validateLocalPart(body.localPart);
    const password = validateStrongPassword(body.password, 'Mailbox password');
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 100) : '';
    if (mail.mailboxes.some((item) => item.domain === domain && item.localPart === localPart)) throw new InputError('This mailbox address already exists.');
    if (mode === 'host') {
      const result = await callMailHelper({ operation: 'create-mailbox', domain, localPart, password }, 'Host mailbox provisioning is not available. Re-run the Strckro installer.');
      if (!result.ok) throw new InputError(result.error || 'Host mailbox provisioning was rejected.');
    }
    const created = { id: randomUUID(), domain, localPart, displayName, createdAt: new Date().toISOString(), simulated: mode === 'demo' };
    await mailStore.create(created);
    const demoHash = mode === 'demo' ? hashPassword(password) : null;
    await store.update((state) => {
      state.mail.mailboxes.push(created);
      if (demoHash) (state.mail.demoMailboxPasswordHashes ??= {})[created.id] = demoHash;
      appendAudit(state, { action: 'mail.mailbox_create', outcome: 'success', actor: 'owner', target: `${localPart}@${domain}`, detail: 'Mailbox created without storing its password' });
    });
    return sendJson(response, 201, { ok: true, mailbox: created });
  }

  async function handleMailboxDelete(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const snapshot = store.snapshot();
    const mailbox = (snapshot.mail?.mailboxes ?? []).find((item) => item.id === id);
    if (!mailbox) throw new NotFoundError('Mailbox was not found.');
    if (mode === 'host' && snapshot.mail?.configure?.status === 'configured') {
      const result = await callMailHelper({ operation: 'delete-mailbox', domain: mailbox.domain, localPart: mailbox.localPart }, 'Host mailbox removal is not available. Re-run the Strckro installer.');
      if (!result.ok) throw new InputError(result.error || 'Host mailbox removal was rejected.');
    }
    await store.update((state) => {
      state.mail.mailboxes = state.mail.mailboxes.filter((item) => item.id !== id);
      if (state.mail.demoMailboxPasswordHashes) delete state.mail.demoMailboxPasswordHashes[id];
      appendAudit(state, { action: 'mail.mailbox_delete', outcome: 'success', actor: 'owner', target: `${mailbox.localPart}@${mailbox.domain}`, detail: 'Mailbox removed' });
    });
    return sendJson(response, 200, { ok: true });
  }

  // Only the listed fields may be sent; anything else is a mistake or a probe.
  function onlyFields(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Request body must be a JSON object.');
    const extra = Object.keys(body).filter((key) => !allowed.includes(key));
    if (extra.length) throw new InputError(`Unexpected field: ${extra[0].slice(0, 40)}.`);
    return body;
  }

  async function handleMailboxPassword(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const body = onlyFields(await readJson(request), ['password']);
    const mailbox = mailboxById(id);
    const mail = store.read((state) => ({ configured: state.mail?.configure?.status === 'configured' }));
    if (!mail.configured) throw new InputError('Complete the mail installation step before changing a mailbox password.');
    // The same policy as creating the mailbox.
    const password = validateStrongPassword(body.password, 'Mailbox password');
    const address = `${mailbox.localPart}@${mailbox.domain}`;
    if (mode === 'host') {
      const result = await callMailHelper({ operation: 'set-mailbox-password', domain: mailbox.domain, localPart: mailbox.localPart, password }, 'Host mailbox provisioning is not available. Re-run the Strckro installer.');
      if (!result.ok) {
        await store.update((state) => appendAudit(state, { action: 'mail.mailbox_password', outcome: 'failure', actor: 'owner', target: address, detail: 'The host refused the new password' }));
        if (result.code === 'not_found') throw new NotFoundError(result.error || 'Mailbox was not found.');
        throw new InputError(result.error || 'Host mailbox password change was rejected.');
      }
    }
    const changedAt = new Date().toISOString();
    const demoHash = mode === 'demo' ? hashPassword(password) : null;
    await store.update((state) => {
      const target = (state.mail?.mailboxes ?? []).find((item) => item.id === mailbox.id);
      if (!target) throw new NotFoundError('Mailbox was not found.');
      target.passwordChangedAt = changedAt;
      target.webmailAuthVersion = randomUUID();
      if (demoHash) (state.mail.demoMailboxPasswordHashes ??= {})[target.id] = demoHash;
      appendAudit(state, { action: 'mail.mailbox_password', outcome: 'success', actor: 'owner', target: address, detail: `Mailbox password changed without storing it${mode === 'demo' ? ' (simulated)' : ''}` });
    });
    return sendJson(response, 200, { ok: true, passwordChangedAt: changedAt, simulated: mode === 'demo' });
  }

  async function handleMailboxPolicy(request, response, id) {
    const { sendEnabled } = onlyFields(await readJson(request), ['sendEnabled']);
    if (typeof sendEnabled !== 'boolean') throw new InputError('Choose whether this mailbox can send.');
    const update = async () => {
      const mailbox = mailboxById(id);
      const configured = store.read((state) => state.mail?.configure);
      if (mode === 'host' && (configured?.configVersion ?? 1) < MAIL_CONFIG_VERSION) {
        throw new InputError('Apply the mail configuration again in Mail → Server before setting the sending policy.');
      }
      const setPolicy = (value) => store.update((state) => {
        const target = state.mail.mailboxes.find((item) => item.id === mailbox.id);
        if (!target) throw new NotFoundError('Mailbox was not found.');
        target.sendEnabled = value;
      });
      const sync = async () => {
        const result = await callMailHelper({ operation: 'sync-mail-submission-policy' }, 'Host mail policy is unavailable.');
        if (!result.ok) throw new InputError(result.error || 'Host mail policy could not be updated.');
      };
      await setPolicy(sendEnabled);
      try { if (mode === 'host') await sync(); }
      catch (error) {
        await setPolicy(mailbox.sendEnabled);
        await sync().catch(() => {});
        throw error;
      }
      await store.update((state) => appendAudit(state, { action: 'mail.mailbox_policy', outcome: 'success', actor: 'owner',
        target: `${mailbox.localPart}@${mailbox.domain}`, detail: sendEnabled ? 'Sending allowed' : 'Read-only Webmail and SMTP submission blocked' }));
    };
    const pending = mailboxPolicyUpdate.then(update, update);
    mailboxPolicyUpdate = pending;
    await pending;
    return sendJson(response, 200, { ok: true, sendEnabled });
  }

  function queryInteger(url, name, { min, max, fallback, label }) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === '') return fallback;
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new InputError(`${label} must be a whole number from ${min} to ${max}.`);
    return Number(raw);
  }

  // Delivery state of recent mail sent from one mailbox. On a host the helper reads
  // Postfix's log and returns parsed records for this mailbox only; the sandbox derives
  // simulated records from the mailbox's Sent folder.
  async function handleMailDelivery(request, response, id, url) {
    if (!requireSession(request, response)) return;
    const mailbox = mailboxById(id);
    const limit = queryInteger(url, 'limit', { min: 1, max: DELIVERY_LIMIT_MAX, fallback: DELIVERY_LIMIT_DEFAULT, label: 'Limit' });
    const hours = queryInteger(url, 'hours', { min: 1, max: DELIVERY_HOURS_MAX, fallback: DELIVERY_HOURS_DEFAULT, label: 'Hours' });
    const address = `${mailbox.localPart}@${mailbox.domain}`;
    const generatedAt = new Date().toISOString();
    const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    let report;
    if (mode === 'host') {
      if (!store.read((state) => state.mail?.configure?.status === 'configured')) throw new InputError('Complete the mail installation step first.');
      const result = await callMailHelper({ operation: 'mail-delivery', domain: mailbox.domain, localPart: mailbox.localPart, limit, sinceHours: hours }, 'Host mail delivery status is not available. Re-run the Strckro installer.');
      if (!result.ok) {
        if (result.code === 'not_found') throw new NotFoundError(result.error || 'Mailbox was not found.');
        throw new InputError(result.error || 'The mail log could not be read.');
      }
      report = normalizeDeliveryReport(result, { limit });
    } else {
      report = { truncated: false, records: simulateDeliveryRecords({ sent: await sandboxSentMessages(mailbox, Date.parse(since)), localAddresses: sandboxAddresses(), limit }) };
    }
    return sendJson(response, 200, { mailbox: { id: mailbox.id, address }, since, generatedAt, simulated: mode !== 'host', truncated: report.truncated, records: report.records });
  }

  async function handleMailQueue(request, response) {
    if (!requireSession(request, response)) return;
    const generatedAt = new Date().toISOString();
    if (mode === 'host') {
      if (!store.read((state) => state.mail?.configure?.status === 'configured')) throw new InputError('Complete the mail installation step first.');
      const result = await callMailHelper({ operation: 'mail-queue-summary' }, 'Host mail queue status is not available. Re-run the Strckro installer.');
      if (!result.ok) throw new InputError(result.error || 'The mail queue could not be read.');
      return sendJson(response, 200, { generatedAt, simulated: false, ...normalizeQueueSummary(result) });
    }
    const mailboxes = store.read((state) => (state.mail?.mailboxes ?? []).slice(0, 20).map((item) => ({ id: item.id, domain: item.domain, localPart: item.localPart })));
    const since = Date.now() - DELIVERY_HOURS_MAX * 60 * 60 * 1000;
    const records = [];
    for (const mailbox of mailboxes) records.push(...simulateDeliveryRecords({ sent: await sandboxSentMessages(mailbox, since), localAddresses: sandboxAddresses(), limit: DELIVERY_LIMIT_MAX }));
    return sendJson(response, 200, { generatedAt, simulated: true, ...normalizeQueueSummary(simulateQueueSummary(records)) });
  }

  function sandboxAddresses() {
    return store.read((state) => (state.mail?.mailboxes ?? []).map((item) => `${item.localPart}@${item.domain}`));
  }

  async function sandboxSentMessages(mailbox, since) {
    const page = await mailStore.list(mailbox, 'Sent', { offset: 0, limit: MAIL_LIST_MAX }).catch(() => ({ messages: [] }));
    return (page.messages ?? []).flatMap((item) => {
      const time = Number(item.time) || 0;
      if (time < since) return [];
      let summary;
      try { summary = summarizeMessage(Buffer.from(String(item.headers ?? ''), 'base64'), Buffer.from(String(item.body ?? ''), 'base64')); } catch { return []; }
      const recipients = [...new Set([...(summary.to ?? []), ...(summary.cc ?? [])].map((entry) => String(entry?.address ?? '').toLowerCase()).filter(Boolean))];
      return recipients.length ? [{ messageId: summary.messageId || null, time, recipients }] : [];
    });
  }

  // ── Project SMTP credentials ──────────────────────────────────────────────
  // A SASL login that may submit mail only as one From address on a managed domain.
  // It has no mailbox. Its settings go into the project's encrypted environment.
  const SMTP_ENVIRONMENT_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];

  function publicSmtpCredential(item) {
    return { id: item.id, projectSlug: item.projectSlug, login: item.login, from: item.from, createdAt: item.createdAt, simulated: Boolean(item.simulated) };
  }

  function smtpCredentialBlocker(mail) {
    if (mail?.configure?.status !== 'configured') return 'Complete the mail installation step first.';
    if (mode !== 'host') return null;
    if ((mail.configure.configVersion ?? 1) < MAIL_CONFIG_VERSION) return 'Apply the mail configuration again (Mail → Server) so the host enforces sender addresses and submission limits.';
    if (mail.configure.inbound?.submission !== true) return 'Project SMTP needs the submission port 587 open on this host. Allow 587 in the firewall, check connectivity and apply the configuration again.';
    return null;
  }

  function rewriteProjectEnvironment(project, change) {
    const content = project.environment?.encryptedContent ? vault.decrypt(project.environment.encryptedContent) : '';
    const variables = new Map(parseEnvironmentDocument(content).variables.map((item) => [item.key, item.value]));
    if (!change(variables)) return false;
    const environment = validateEnvironmentContent(updateEnvironmentDocument(content, [...variables].map(([key, value]) => ({ key, value }))));
    project.environment = { keys: environment.keys, updatedAt: new Date().toISOString(), encryptedContent: vault.encrypt(environment.content) };
    return true;
  }

  // Removes the SMTP_* keys only while they still belong to this credential, so
  // values the owner changed by hand are left alone.
  function removeSmtpEnvironment(state, credential) {
    const project = state.projects.find((item) => item.slug === credential.projectSlug);
    if (!project?.environment?.encryptedContent || !vault) return false;
    return rewriteProjectEnvironment(project, (variables) => {
      if (variables.get('SMTP_USER') !== credential.login) return false;
      for (const key of SMTP_ENVIRONMENT_KEYS) variables.delete(key);
      return true;
    });
  }

  async function handleSmtpCredentialCreate(request, response) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before creating SMTP credentials.');
    const body = onlyFields(await readJson(request), ['projectSlug', 'localPart', 'domain']);
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    const blocked = smtpCredentialBlocker(mail);
    if (blocked) throw new InputError(blocked);
    const projectSlug = typeof body.projectSlug === 'string' ? body.projectSlug : '';
    const project = snapshot.projects.find((item) => item.slug === projectSlug);
    if (!project) throw new InputError('Choose a project.');
    const domain = validateDomain({ hostname: body.domain });
    if (!(mail.domains ?? []).some((item) => item.domain === domain)) throw new InputError('Selected mail domain is not configured.');
    const localPart = validateLocalPart(body.localPart);
    if ((mail.submissionCredentials ?? []).some((item) => item.projectSlug === projectSlug)) throw new InputError('This project already has an SMTP credential. Revoke it first to issue a new one.');
    const credential = {
      id: randomUUID(), projectSlug, localPart, domain, from: `${localPart}@${domain}`, login: submissionLogin(projectSlug),
      createdAt: new Date().toISOString(), simulated: mode === 'demo'
    };
    const password = randomBytes(24).toString('base64url');
    // The helper reads the project and From address from the stored state, so the
    // credential is stored first and removed again if the host refuses it.
    await store.update((state) => {
      state.mail ??= initialMailState();
      state.mail.submissionCredentials ??= [];
      if (state.mail.submissionCredentials.some((item) => item.projectSlug === projectSlug)) throw new InputError('This project already has an SMTP credential. Revoke it first to issue a new one.');
      state.mail.submissionCredentials.push(credential);
    });
    if (mode === 'host') {
      let failure = null;
      try {
        const result = await callMailHelper({ operation: 'create-submission-credential', projectSlug, password }, 'Host mail configuration is not available. Re-run the Strckro installer.');
        if (!result.ok) failure = new InputError(result.error || 'The host refused the SMTP credential.');
      } catch (error) { failure = error instanceof InputError ? error : new InputError('The host could not create the SMTP credential. Nothing was changed.'); }
      if (failure) {
        await store.update((state) => {
          state.mail.submissionCredentials = (state.mail.submissionCredentials ?? []).filter((item) => item.id !== credential.id);
          appendAudit(state, { action: 'mail.smtp_credential_create', outcome: 'failure', actor: 'owner', target: projectSlug, detail: 'The host refused the credential; it was removed again' });
        });
        throw failure;
      }
    }
    const settings = { SMTP_HOST: mail.hostname, SMTP_PORT: '587', SMTP_USER: credential.login, SMTP_PASS: password, SMTP_FROM: credential.from };
    await store.update((state) => {
      const target = state.projects.find((item) => item.slug === projectSlug);
      if (target) rewriteProjectEnvironment(target, (variables) => { for (const [key, value] of Object.entries(settings)) variables.set(key, value); return true; });
      appendAudit(state, { action: 'mail.smtp_credential_create', outcome: 'success', actor: 'owner', target: projectSlug, detail: `Login ${credential.login} may send as ${credential.from}; ${SMTP_ENVIRONMENT_KEYS.join(', ')} saved to the project environment${mode === 'demo' ? ' (simulated)' : ''}` });
    });
    response.setHeader('Cache-Control', 'no-store');
    return sendJson(response, 201, {
      ok: true,
      credential: publicSmtpCredential(credential),
      // Shown once. It is also in the project's environment, which applies on the next deploy.
      password,
      settings: { host: settings.SMTP_HOST, port: 587, security: 'starttls', user: settings.SMTP_USER, from: settings.SMTP_FROM },
      environmentKeys: SMTP_ENVIRONMENT_KEYS
    });
  }

  async function handleSmtpCredentialDelete(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const snapshot = store.snapshot();
    const credential = (snapshot.mail?.submissionCredentials ?? []).find((item) => item.id.toLowerCase() === id.toLowerCase());
    if (!credential) throw new NotFoundError('SMTP credential was not found.');
    await revokeSmtpCredentialOnHost(credential);
    let environmentCleared = false;
    await store.update((state) => {
      state.mail.submissionCredentials = (state.mail.submissionCredentials ?? []).filter((item) => item.id !== credential.id);
      environmentCleared = removeSmtpEnvironment(state, credential);
      appendAudit(state, { action: 'mail.smtp_credential_revoke', outcome: 'success', actor: 'owner', target: credential.projectSlug, detail: `Login ${credential.login} revoked${environmentCleared ? '; SMTP_* removed from the project environment' : ''}` });
    });
    return sendJson(response, 200, { ok: true, environmentCleared });
  }

  async function revokeSmtpCredentialOnHost(credential) {
    if (mode !== 'host' || credential.simulated) return;
    const result = await callMailHelper({ operation: 'revoke-submission-credential', projectSlug: credential.projectSlug }, 'Host mail configuration is not available. Re-run the Strckro installer.');
    if (!result.ok) throw new InputError(result.error || 'The host refused to revoke the SMTP credential.');
  }

  function mailboxById(id) {
    const mailbox = store.read((state) => {
      const found = (state.mail?.mailboxes ?? []).find((item) => item.id.toLowerCase() === id.toLowerCase());
      return found ? { id: found.id, domain: found.domain, localPart: found.localPart, displayName: found.displayName ?? '', sendEnabled: found.sendEnabled !== false } : null;
    });
    if (!mailbox) throw new NotFoundError('Mailbox was not found.');
    return mailbox;
  }

  async function dispatchMailbox(request, response, url, prefix, session) {
    if (!url.pathname.startsWith(prefix)) return false;
    const match = url.pathname.slice(prefix.length).match(/^([a-f0-9-]{36})\/(folders|messages|send)(?:\/([A-Za-z0-9._,=+%_-]{1,400})(?:\/(flags|move|attachments\/\d{1,3}))?)?$/i);
    if (!match) return false;
    const [, mailboxId, section, encodedId, action] = match;
    const { method } = request;
    if (session) {
      if (session.mailbox.id !== mailboxId.toLowerCase()) throw new NotFoundError('Mailbox was not found.');
      request.webmail = true;
      if (method !== 'GET') authorizeMailboxWrite(request);
    }
    if (!encodedId && section === 'folders' && method === 'GET') await handleMailFolders(request, response, mailboxId);
    else if (!encodedId && section === 'messages' && method === 'GET') await handleMailMessageList(request, response, mailboxId, url);
    else if (!encodedId && section === 'send' && method === 'POST') await handleMailMessageSend(request, response, mailboxId);
    else if (encodedId && section === 'messages') {
      let messageId;
      try { messageId = decodeURIComponent(encodedId); } catch { throw new InputError('Message reference is invalid.'); }
      const folder = url.searchParams.get('folder') || 'INBOX';
      if (method === 'GET' && !action) await handleMailMessageRead(request, response, mailboxId, folder, messageId);
      else if (method === 'GET' && action?.startsWith('attachments/')) await handleMailAttachment(request, response, mailboxId, folder, messageId, Number(action.slice('attachments/'.length)));
      else if (method === 'POST' && action === 'flags') await handleMailMessageFlags(request, response, mailboxId, folder, messageId);
      else if (method === 'POST' && action === 'move') await handleMailMessageMove(request, response, mailboxId, folder, messageId);
      else if (method === 'DELETE' && !action) await handleMailMessageDelete(request, response, mailboxId, folder, messageId);
      else return false;
    } else return false;
    return true;
  }

  function authorizeMailboxWrite(request) {
    if (!request.webmail) return;
    const current = mailboxSession(request);
    if (!current) throw new AccessError('Sign in to your mailbox.', 401);
    if (!current.mailbox.sendEnabled) throw new AccessError('This mailbox is read-only.');
  }

  // A message another mail client already moved or deleted is a 404, not a server fault.
  async function withMailStore(work) {
    try { return await work(); }
    catch (error) {
      if (error instanceof MailStoreError) throw (error.code === 'not_found' ? new NotFoundError(error.message) : new InputError(error.message));
      throw error;
    }
  }

  function mailFlagView(flags) {
    const letters = String(flags ?? '');
    return { seen: letters.includes('S'), flagged: letters.includes('F'), answered: letters.includes('R'), draft: letters.includes('D') };
  }

  async function handleMailFolders(request, response, mailboxId) {
    const mailbox = mailboxById(mailboxId);
    const folders = await withMailStore(() => mailStore.folders(mailbox));
    return sendJson(response, 200, {
      mailbox: { id: mailbox.id, address: `${mailbox.localPart}@${mailbox.domain}`, displayName: mailbox.displayName, ...(request.webmail ? { sendEnabled: mailbox.sendEnabled } : {}) },
      folders: folders.map((folder) => ({ id: String(folder.id), standard: Boolean(folder.standard), total: Number(folder.total) || 0, unread: Number(folder.unread) || 0 }))
    });
  }

  async function handleMailMessageList(request, response, mailboxId, url) {
    const mailbox = mailboxById(mailboxId);
    const folder = url.searchParams.get('folder') || 'INBOX';
    const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
    const limit = Math.min(MAIL_LIST_MAX, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '', 10) || MAIL_LIST_LIMIT));
    const page = await withMailStore(() => mailStore.list(mailbox, folder, { offset, limit }));
    const messages = (page.messages ?? []).map((item) => {
      const receivedAt = new Date(Number(item.time) || Date.now()).toISOString();
      let summary;
      try { summary = summarizeMessage(Buffer.from(String(item.headers ?? ''), 'base64'), Buffer.from(String(item.body ?? ''), 'base64')); }
      catch { summary = { from: { name: '', address: '' }, to: [], cc: [], replyTo: [], subject: '', date: null, messageId: '', snippet: '', hasAttachments: false }; }
      return { id: String(item.id), ...mailFlagView(item.flags), size: Number(item.size) || 0, receivedAt, ...summary, date: summary.date ?? receivedAt };
    });
    return sendJson(response, 200, { folder, offset, limit, total: Number(page.total) || 0, unread: Number(page.unread) || 0, messages });
  }

  async function handleMailMessageRead(request, response, mailboxId, folder, messageId) {
    const mailbox = mailboxById(mailboxId);
    const stored = await withMailStore(() => mailStore.read(mailbox, folder, messageId));
    const message = readMessage(stored.content);
    return sendJson(response, 200, {
      message: {
        id: messageId, folder, ...mailFlagView(stored.flags), size: stored.content.length,
        from: message.from, to: message.to, cc: message.cc, replyTo: message.replyTo, subject: message.subject,
        date: message.date, messageId: message.messageId, references: message.references,
        text: message.text,
        // Untrusted markup from the sender. The interface shows it only inside a sandboxed frame.
        html: message.html,
        attachments: message.attachments.map((file, index) => ({ index, filename: file.filename, contentType: file.contentType, size: file.size }))
      }
    });
  }

  async function handleMailAttachment(request, response, mailboxId, folder, messageId, index) {
    const mailbox = mailboxById(mailboxId);
    const stored = await withMailStore(() => mailStore.read(mailbox, folder, messageId));
    const file = readMessage(stored.content).attachments[index];
    if (!file) throw new NotFoundError('Attachment was not found.');
    // Always a download and never rendered: an attachment is whatever the sender chose to send.
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.content.length,
      'Content-Disposition': `attachment; filename="${file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'same-origin'
    });
    return response.end(file.content);
  }

  async function handleMailMessageFlags(request, response, mailboxId, folder, messageId) {
    const body = await readJson(request);
    authorizeMailboxWrite(request);
    const mailbox = mailboxById(mailboxId);
    const changes = {};
    for (const key of ['seen', 'flagged']) if (typeof body[key] === 'boolean') changes[key] = body[key];
    if (!Object.keys(changes).length) throw new InputError('Choose seen or flagged to change.');
    const result = await withMailStore(() => mailStore.flag(mailbox, folder, messageId, changes));
    return sendJson(response, 200, { ok: true, id: result.id, ...mailFlagView(result.flags) });
  }

  async function handleMailMessageMove(request, response, mailboxId, folder, messageId) {
    const target = String((await readJson(request)).to ?? '');
    authorizeMailboxWrite(request);
    const mailbox = mailboxById(mailboxId);
    const result = await withMailStore(() => mailStore.move(mailbox, folder, messageId, target));
    return sendJson(response, 200, { ok: true, id: result.id, folder: result.folder });
  }

  async function handleMailMessageDelete(request, response, mailboxId, folder, messageId) {
    const mailbox = mailboxById(mailboxId);
    // Deleting moves a message to Trash first; only a message already in Trash is erased.
    if (folder === 'Trash') {
      await withMailStore(() => mailStore.remove(mailbox, folder, messageId));
      return sendJson(response, 200, { ok: true, erased: true });
    }
    await withMailStore(() => mailStore.move(mailbox, folder, messageId, 'Trash'));
    return sendJson(response, 200, { ok: true, erased: false, folder: 'Trash' });
  }

  async function handleMailMessageSend(request, response, mailboxId) {
    const body = await readJson(request, 512 * 1024);
    authorizeMailboxWrite(request);
    const mailbox = mailboxById(mailboxId);
    if (!mailbox.sendEnabled) throw new AccessError('Sending is disabled for this mailbox.');
    const mail = store.read((state) => ({
      configured: state.mail?.configure?.status === 'configured',
      hostname: state.mail?.hostname || undefined,
      mailboxes: (state.mail?.mailboxes ?? []).map((item) => ({ id: item.id, domain: item.domain, localPart: item.localPart }))
    }));
    if (!mail.configured) throw new InputError('Complete the mail installation step before sending.');
    const addresses = (value, label) => {
      const items = Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]/);
      return [...new Set(items.map((item) => String(item).trim()).filter(Boolean).map((item) => validateEmail(item.replace(/^[\s\S]*<([^<>]+)>\s*$/, '$1'), label)))];
    };
    const to = addresses(body.to, 'Recipient');
    const cc = addresses(body.cc, 'Cc recipient');
    const bcc = addresses(body.bcc, 'Bcc recipient');
    const recipients = [...new Set([...to, ...cc, ...bcc])];
    if (!recipients.length) throw new InputError('Add at least one recipient.');
    if (recipients.length > 50) throw new InputError('A message can have at most 50 recipients.');
    const subject = typeof body.subject === 'string' ? body.subject.replace(/[\0\r\n]+/g, ' ').trim().slice(0, 500) : '';
    const text = typeof body.text === 'string' ? body.text.replace(/\0/g, '') : '';
    if (text.length > 400_000) throw new InputError('Message text is too long.');
    if (!subject && !text.trim()) throw new InputError('Write a subject or a message before sending.');
    const reference = (value) => (typeof value === 'string' && /^<[^<>\s]{1,250}>$/.test(value.trim()) ? value.trim() : null);
    const from = `${mailbox.localPart}@${mailbox.domain}`;
    const composed = composeMessage({
      from: { name: mailbox.displayName, address: from }, to, cc, subject, text,
      inReplyTo: reference(body.inReplyTo),
      references: (Array.isArray(body.references) ? body.references : []).map(reference).filter(Boolean).slice(-20)
    });
    let delivery;
    if (mode === 'host') {
      // The host's own Postfix signs with DKIM, queues, and delivers or relays.
      try {
        const result = await mailDeliver({ host: '127.0.0.1', port: 25, tlsServername: mail.hostname, from, recipients, message: composed.raw });
        delivery = { status: 'queued', detail: result.reply };
      } catch (error) {
        const detail = String(error?.message ?? 'The mail server did not accept the message.').slice(0, 240);
        await store.update((state) => appendAudit(state, { action: 'mail.message_send', outcome: 'failure', actor: request.webmail ? from : 'owner', target: from, detail }));
        throw new InputError(detail);
      }
    } else {
      // The sandbox never opens an SMTP connection: mailboxes of this sandbox receive their copy directly.
      const local = mail.mailboxes.filter((item) => recipients.includes(`${item.localPart}@${item.domain}`));
      for (const target of local) await mailStore.append(target, 'INBOX', composed.raw);
      delivery = { status: 'simulated', detail: `Sandbox: nothing left this machine. ${local.length} local mailbox(es) received the message.` };
    }
    let savedToSent = true;
    try { await mailStore.append(mailbox, 'Sent', composed.raw, 'S'); } catch { savedToSent = false; }
    const answered = body.answered && typeof body.answered === 'object' ? body.answered : null;
    if (answered) await mailStore.flag(mailbox, String(answered.folder ?? ''), String(answered.id ?? ''), { answered: true }).catch(() => {});
    await store.update((state) => appendAudit(state, {
      action: 'mail.message_send', outcome: 'success', actor: request.webmail ? from : 'owner', target: from,
      detail: `${recipients.length} recipient(s), ${delivery.status}${savedToSent ? '' : '; the Sent copy could not be stored'}`
    }));
    return sendJson(response, 200, { ok: true, ...delivery, savedToSent, messageId: composed.messageId });
  }

  async function handleMailTestSend(request, response) {
    if (!requireSession(request, response, true)) return;
    requireMailOptIn();
    const body = await readJson(request);
    const snapshot = store.snapshot();
    const mail = snapshot.mail ?? initialMailState();
    if (mail.configure?.status !== 'configured') throw new InputError('Complete the mail installation step before sending a test email.');
    const mailbox = (mail.mailboxes ?? []).find((item) => item.id === body.mailboxId);
    if (!mailbox) throw new InputError('Select a mailbox to send from.');
    if (mailbox.sendEnabled === false) throw new AccessError('Sending is disabled for this mailbox.');
    const to = validateEmail(body.to, 'Test recipient');
    const from = `${mailbox.localPart}@${mailbox.domain}`;
    const message = {
      from,
      to,
      subject: 'Mail delivery check from Strckro',
      body: [
        'Hello,',
        `This message was sent from ${from} using Strckro. It helps verify that mail from this mailbox can reach the selected recipient.`,
        'Please check which folder this message arrived in and whether the sender address looks right. You can also review the authentication results in the message headers when checking your mail setup.',
        'This was a one-time test. No reply is needed.',
        'Strckro'
      ].join('\n\n')
    };
    let outcome;
    if (mail.outboundMode !== 'direct' && mail.relay?.encryptedSecret && vault) {
      try {
        const result = await mailSend({
          host: mail.relay.host,
          port: mail.relay.port,
          username: mail.relay.username,
          password: vault.decrypt(mail.relay.encryptedSecret),
          ...message
        });
        outcome = { status: 'passed', detail: result.reply };
      } catch (error) {
        outcome = { status: 'failed', detail: String(error?.message ?? 'SMTP submission failed.').slice(0, 240) };
      }
    } else if (mode === 'host') {
      try {
        const result = await mailSend({
          host: '127.0.0.1', port: 25, tlsServername: mail.hostname || undefined,
          username: null, password: null, ...message
        });
        outcome = { status: 'passed', detail: result.reply };
      } catch (error) {
        outcome = { status: 'failed', detail: String(error?.message ?? 'SMTP submission failed.').slice(0, 240) };
      }
    } else {
      outcome = { status: 'simulated', detail: 'Simulated: direct MX delivery only runs on a real host. Configure a relay to test real sending from the sandbox.' };
    }
    const failed = outcome.status === 'failed';
    const test = { at: new Date().toISOString(), from, to, ...outcome };
    await store.update((state) => {
      state.mail.lastTest = test;
      appendAudit(state, { action: 'mail.test_send', outcome: failed ? 'failure' : 'success', actor: 'owner', target: from, detail: `${outcome.status}: ${outcome.detail}`.slice(0, 240) });
    });
    return sendJson(response, failed ? 422 : 200, {
      ok: !failed,
      ...(failed ? { error: outcome.detail || 'SMTP submission failed.' } : {}),
      test
    });
  }

  async function request(request, response, url) {
    if (request.method === 'POST' && url.pathname === '/api/mail/opt-in') {
      if ((await readJson(request)).confirm !== true) throw new InputError('Explicit Mail Beta opt-in is required.');
      await store.update((state) => {
        state.mail ??= initialMailState();
        if (mailEnabled(state.mail)) return;
        state.mail.betaOptInAt = new Date().toISOString();
        appendAudit(state, { action: 'mail.opt_in', outcome: 'success', actor: 'owner', target: 'mail', detail: 'Owner enabled Mail Beta.' });
      });
      return sendJson(response, 200, mailSettingsView());
    }
    if (request.method === 'POST' && url.pathname === '/api/mail/outbound-check') return await handleMailOutboundCheck(request, response);
    if (request.method === 'POST' && url.pathname === '/api/mail/readiness-check') return await handleMailReadinessCheck(request, response);
    if (request.method === 'GET' && url.pathname === '/api/mail') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, mailSettingsView());
    }
    if (request.method === 'POST' && url.pathname === '/api/mail/hostname') return await handleMailHostname(request, response);
    if (request.method === 'POST' && url.pathname === '/api/mail/domains') return await handleMailDomainAdd(request, response);
    const mailDomainMatch = url.pathname.match(/^\/api\/mail\/domains\/([a-z0-9.-]{1,253})$/);
    if (request.method === 'DELETE' && mailDomainMatch) return await handleMailDomainDelete(request, response, mailDomainMatch[1], url);
    const mailDnsMatch = url.pathname.match(/^\/api\/mail\/domains\/([a-z0-9.-]{1,253})\/dns-check$/);
    if (request.method === 'POST' && mailDnsMatch) return await handleMailDnsCheck(request, response, mailDnsMatch[1]);
    if (request.method === 'POST' && url.pathname === '/api/mail/ptr-check') return await handleMailPtrCheck(request, response);
    if (request.method === 'POST' && url.pathname === '/api/mail/outbound-mode') return await handleMailOutboundMode(request, response);
    if (request.method === 'POST' && url.pathname === '/api/mail/configure') return await handleMailConfigure(request, response);
    if (request.method === 'GET' && url.pathname === '/api/mail/mailboxes') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, { mailboxes: (store.snapshot().mail?.mailboxes ?? []) });
    }
    if (request.method === 'POST' && url.pathname === '/api/mail/mailboxes') return await handleMailboxCreate(request, response);
    const mailboxMatch = url.pathname.match(/^\/api\/mail\/mailboxes\/([a-f0-9-]{36})$/i);
    if (request.method === 'DELETE' && mailboxMatch) return await handleMailboxDelete(request, response, mailboxMatch[1]);
    const mailboxAccountMatch = url.pathname.match(/^\/api\/mail\/mailboxes\/([a-f0-9-]{36})\/(password|delivery)$/i);
    if (request.method === 'POST' && mailboxAccountMatch?.[2] === 'password') return await handleMailboxPassword(request, response, mailboxAccountMatch[1]);
    if (request.method === 'PATCH' && mailboxMatch) return await handleMailboxPolicy(request, response, mailboxMatch[1]);
    if (request.method === 'GET' && mailboxAccountMatch?.[2] === 'delivery') return await handleMailDelivery(request, response, mailboxAccountMatch[1], url);
    if (request.method === 'GET' && url.pathname === '/api/mail/queue') return await handleMailQueue(request, response);
    if (request.method === 'POST' && url.pathname === '/api/mail/smtp-credentials') return await handleSmtpCredentialCreate(request, response);
    const smtpCredentialMatch = url.pathname.match(/^\/api\/mail\/smtp-credentials\/([a-f0-9-]{36})$/i);
    if (request.method === 'DELETE' && smtpCredentialMatch) return await handleSmtpCredentialDelete(request, response, smtpCredentialMatch[1]);
    if (await dispatchMailbox(request, response, url, '/api/mail/mailboxes/')) return;
    if (request.method === 'POST' && url.pathname === '/api/mail/test/send') return await handleMailTestSend(request, response);
    return false;
  }

  return { request, handleWebmail, mailStore, requireMailOptIn, revokeSmtpCredentialOnHost };
}

async function checkMailInboundReadiness(mode, socketPath) {
  if (mode !== 'host') return demoInboundMailReadiness();
  if (!socketPath) return {
    scope: 'local-firewall',
    checkedAt: new Date().toISOString(),
    externalReachability: 'unverified',
    ports: [25, 587, 993].map((port) => ({ port, status: 'unknown', source: 'helper-unavailable', detail: 'Re-run the Strckro installer to enable the mail readiness helper.' }))
  };
  try {
    const result = await callHostHelper(socketPath, { operation: 'mail-port-readiness' });
    if (result.ok && Array.isArray(result.ports)) return {
      scope: result.scope === 'local-firewall' ? 'local-firewall' : 'unknown',
      checkedAt: typeof result.checkedAt === 'string' ? result.checkedAt : new Date().toISOString(),
      externalReachability: 'unverified',
      ports: [25, 587, 993].map((port) => {
        const item = result.ports.find((candidate) => Number(candidate?.port) === port);
        return {
          port,
          status: ['allowed', 'blocked', 'unknown'].includes(item?.status) ? item.status : 'unknown',
          source: typeof item?.source === 'string' ? item.source.slice(0, 64) : 'host',
          detail: typeof item?.detail === 'string' ? item.detail.slice(0, 240) : null
        };
      })
    };
  } catch { /* The wizard keeps operating but will fail closed during host configure. */ }
  return {
    scope: 'local-firewall',
    checkedAt: new Date().toISOString(),
    externalReachability: 'unverified',
    ports: [25, 587, 993].map((port) => ({ port, status: 'unknown', source: 'check-failed', detail: 'Could not inspect the host firewall.' }))
  };
}

function assertHostMailReadiness(mail) {
  if (mail.hostnameCheck?.status !== 'ok') throw new InputError('Mail hostname DNS must resolve directly to this host before host configuration.');
  // A domain's MX, SPF, DKIM and DMARC records are reported as its health. They
  // are not a condition for configuring the host (ADR 0033).
  if (mail.outboundMode === 'direct' && mail.ptr?.status !== 'verified') throw new InputError('Direct MX delivery requires a PTR record matching the mail hostname.');
  try { return buildMailPortPlan({ outboundMode: mail.outboundMode, outbound: mail.readiness?.outbound, inbound: mail.readiness?.inbound }); }
  catch (error) { throw new InputError(String(error?.message ?? 'Run the mail readiness check before host configuration.')); }
}
