# Architecture Decision Records

คู่มือภาษาไทยเรียบเรียงตามหัวข้อ ดูรายละเอียดต้นฉบับและตัวอย่างเพิ่มเติมใน [English](../../../en/knowledge/adr/README.md)


บันทึกการตัดสินใจที่มีผลกับ code, operations และ product scope ตั้งชื่อ `NNNN-short-title.md` ตรวจเลขสูงสุดก่อนเพิ่ม (มี collision 0022 ในประวัติ จึงคงชื่อเดิมเพื่อไม่ทำลาย references) สถานะ Proposed/Accepted/Superseded/Deprecated Accepted คือนโยบายที่ยอมรับ ณ วันที่บันทึก แต่ต้องอ่านหมายเหตุ supersession และบันทึกใหม่กว่าด้วย

อย่าแก้ประวัติให้ดูเหมือนตัดสินใจใหม่ ให้เพิ่ม ADR พร้อมเหตุผล/impact และ link บันทึกก่อนหน้า ฉบับภาษาอื่นต้องรักษา status/date/filename

[ADR 0036](0036-mailbox-sessions-and-sending-policy.md) แยกเซสชัน Webmail รายกล่องและบังคับนโยบายส่งทั้งใน Webmail และ SMTP submission

Current references: [0025 mail](0025-port-aware-mail-host-provisioning.md), [0026 ENV](0026-owner-can-read-and-edit-project-environment.md), [0027 access](0027-members-and-organization-permissions.md), [0028 credentials](0028-organization-repository-credentials.md), [0029 runtimes](0029-selectable-node-runtimes-and-sqlite-adapter.md), [0030 bootstrap](0030-public-bootstrap-and-bilingual-documentation.md), [0031 maintenance/recovery](0031-maintenance-exclusion-and-install-recovery.md), [0032 storage](0032-project-storage-is-a-linked-directory-outside-releases.md), [0033 mail domains/mailbox reader](0033-mail-domains-apply-at-once-and-the-portal-reads-mailboxes.md), [0034 submission limits/project SMTP/delivery status](0034-mail-submission-limits-project-smtp-and-delivery-status.md), [0035 project off/on](0035-owner-can-turn-a-project-off-and-on.md)

[ADR 0037](0037-cloudflare-tunnel-is-a-second-way-in.md) เพิ่ม Cloudflare Tunnel เป็นทางเข้าที่สอง จัดการด้วย API token ผ่าน Unix socket ที่เข้าได้เฉพาะ connector
