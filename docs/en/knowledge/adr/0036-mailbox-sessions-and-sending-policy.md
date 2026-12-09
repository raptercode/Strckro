# ADR 0036: Mailbox sessions and sending policy

[ภาษาไทย](../../../th/knowledge/adr/0036-mailbox-sessions-and-sending-policy.md)

- Status: Accepted
- Date: 2026-12-09

Webmail authenticates people against their existing Dovecot mailbox credentials through the privileged helper. A separate cookie and API namespace scope that session to one mailbox while preserving the Master workspace session. Resetting the mailbox password invalidates its Webmail sessions.

The Master controls whether a mailbox can send. The Portal enforces the decision for Webmail and Postfix enforces it for authenticated SMTP submission using the SASL login, which keeps separately issued project SMTP logins distinct. Existing mailboxes retain sending access until a Master changes it. Existing hosts must reapply the mail configuration to activate the submission check. See [ADR 0033](0033-mail-domains-apply-at-once-and-the-portal-reads-mailboxes.md) and [ADR 0034](0034-mail-submission-limits-project-smtp-and-delivery-status.md).
