# ADR 0036: เซสชันรายกล่องเมลและนโยบายการส่ง

[English](../../../en/knowledge/adr/0036-mailbox-sessions-and-sending-policy.md)

- Status: Accepted
- Date: 2026-12-09

Webmail ตรวจรหัสผ่านกล่องเดิมกับ Dovecot ผ่าน privileged helper และใช้คุกกี้กับ API แยกจาก Portal เพื่อจำกัดเซสชันไว้ที่กล่องเดียว เซสชันผู้ดูแลระดับ Master ใช้งานได้ตามเดิม เมื่อรีเซ็ตรหัสผ่าน เซสชัน Webmail ของกล่องนั้นจะหมดอายุ

ผู้ดูแลระดับ Master กำหนดสิทธิ์ส่งของแต่ละกล่อง Portal บังคับสิทธิ์บน Webmail ส่วน Postfix ตรวจ SASL login บน SMTP submission ทำให้บัญชี SMTP ของโปรเจกต์ยังแยกสิทธิ์จากบัญชีกล่องเมล กล่องเดิมยังส่งได้จนกว่าผู้ดูแลจะเปลี่ยนสิทธิ์ โฮสต์เดิมต้องนำการตั้งค่าเมลไปใช้อีกครั้งเพื่อเปิดการตรวจสิทธิ์บน submission ดู [ADR 0033](0033-mail-domains-apply-at-once-and-the-portal-reads-mailboxes.md) และ [ADR 0034](0034-mail-submission-limits-project-smtp-and-delivery-status.md)
