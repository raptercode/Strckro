# ADR 0037: Cloudflare Tunnel เป็นทางเข้าที่สอง จัดการด้วย API token

[English](../../../en/knowledge/adr/0037-cloudflare-tunnel-is-a-second-way-in.md)

- สถานะ: ยอมรับ
- วันที่: 2026-12-14

## ที่มา

ทุกโดเมนเข้าเครื่องผ่าน Nginx พอร์ต 80 และ 443 ที่เปิดสาธารณะ พร้อม certificate จาก Let's Encrypt เครื่องหลัง NAT หรือเจ้าของที่ไม่อยากเปิดพอร์ตจึงใช้ไม่ได้ เจ้าของเลือกให้ครอบคลุมทั้ง Portal และโปรเจค และให้ Portal จัดการ Cloudflare ด้วย API token

## การตัดสินใจ

- **แยกทางเข้า** Tunnel มี Nginx site และรายการ hostname ของตัวเอง ไม่แก้โดเมนโปรเจค certificate หรือ site ตรงของ Portal
- **Portal จัดการ Cloudflare ส่วน helper จัดการเครื่อง** Portal สร้าง Tunnel แบบจัดการจากระยะไกล, ingress rule และ CNAME แบบ proxied ส่วน helper ที่รันเป็น root (`tunnel-apply`, `tunnel-remove`, `tunnel-status`) ติดตั้ง `cloudflared` รันด้วยผู้ใช้แยก และเขียน site โดยอ่านพอร์ตและค่า Nginx จากฐานข้อมูล ไม่ใช่จากคำขอ
- **ใช้ Unix socket ไม่ใช้ loopback** ถ้าเชื่อ `CF-Connecting-IP` จาก 127.0.0.1 โปรเจคที่ deploy จะปลอม IP ผู้เยี่ยมชมได้ โฟลเดอร์ของ socket เข้าได้เฉพาะ root และกลุ่มของ connector
- **ความลับ** API token เข้ารหัสด้วย vault ใน state ของ Portal ส่วน token ของ connector Portal ไม่เก็บ เขียนลงไฟล์ที่อ่านได้เฉพาะ root
- **ไม่ยึด DNS เงียบ ๆ** แทนที่ record เดิมเมื่อยืนยันเท่านั้น การลบจะลบเฉพาะ record ที่ยังชี้มาที่ Tunnel และไม่ยอมรับ hostname ของเมล
- **ติดตั้งแบบ `--tunnel`** เครื่องที่ไม่มี public IP ติดตั้งได้โดยไม่มี site สาธารณะและ certificate ของ Portal

## ผลที่ตามมา

- TLS ของ hostname บน Tunnel สิ้นสุดที่ Cloudflare ซึ่งอ่านข้อมูลได้
- ปิดโปรเจคแล้วยังตอบ 502 ส่วนการลบโปรเจคจะถอด hostname ออกด้วย
- token แก้ DNS ได้ทุก zone ที่ให้สิทธิ์ไว้

## ยังไม่ได้ตรวจ

ยังไม่ได้ใช้บัญชี Cloudflare จริง, `cloudflared`, Nginx หรือ systemd เลย ในเทสต์จำลอง Cloudflare และ helper สิ่งที่ต้องตรวจบนเครื่องจริง: `nginx -t` และ reload ของ site ที่ใช้ Unix socket, ingress แบบ `unix:`, `TUNNEL_TOKEN` ใน unit, การติดตั้งจาก apt repository, socket หลัง restart Nginx และ reboot, IP ผู้เยี่ยมชมใน `X-Real-IP` และการติดตั้งแบบ `--tunnel`
