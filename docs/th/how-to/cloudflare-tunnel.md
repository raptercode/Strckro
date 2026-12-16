# Cloudflare Tunnel

[English](../../en/how-to/cloudflare-tunnel.md)

เผยแพร่ Portal และเว็บแอปผ่าน Cloudflare โดยไม่ต้องมี public IP หรือเปิดพอร์ตเว็บ Mail ใช้ Tunnel ไม่ได้ และ Worker ไม่มี HTTP

## API token

ใน Cloudflare ไปที่ **My Profile → API Tokens → Create Token → Custom token**:

- Account › Cloudflare Tunnel › Edit
- Zone › DNS › Edit
- Zone › Zone › Read

จำกัด token เฉพาะบัญชีและ zone ที่จะให้ Strckro จัดการ ระบบเก็บแบบเข้ารหัสและไม่แสดงซ้ำ

## เชื่อมต่อและเผยแพร่

1. เปิด **โครงสร้างพื้นฐาน → Cloudflare Tunnel** (เฉพาะเจ้าของระบบ) วาง token แล้วกด **เชื่อมต่อ Cloudflare** ใส่ Account ID เฉพาะเมื่อ token เข้าถึงได้มากกว่าหนึ่งบัญชี Strckro จะสร้าง Tunnel ติดตั้ง `cloudflared` จาก package repository ของ Cloudflare และเปิด `strckro-tunnel.service`
2. กรอก hostname สาธารณะ เลือก Portal หรือโปรเจคเว็บ แล้วกด **เผยแพร่ hostname** ระบบเพิ่ม route ใน Nginx, ingress rule ของ Tunnel และ CNAME แบบ proxied
3. ถ้า hostname มี A, AAAA หรือ CNAME อยู่แล้ว ระบบจะแสดงให้ดูและแทนที่เมื่อคุณยืนยันเท่านั้น

hostname ต้องอยู่ใน zone ของบัญชีเดียวกัน certificate ฟรีของ Cloudflare ครอบคลุม subdomain ชั้นเดียว (`app.example.com` ได้ แต่ `a.b.example.com` ไม่ได้) เครื่องไม่ต้องออก certificate และไม่เกี่ยวกับหน้า **จัดการ domain** ของโปรเจค ซึ่งยังเป็นทางตรงผ่านพอร์ต 80 และ 443

**ลบ** จะลบ route และ DNS record ที่ยังชี้มาที่ Tunnel นี้ **ยกเลิกการเชื่อมต่อ** ทำแบบเดียวกันกับทุก hostname แล้วลบ connector และ Tunnel ส่วน **ตั้งค่าซ้ำ** เขียนค่าบนเครื่องและ Cloudflare ใหม่จากรายการที่บันทึกไว้

## ติดตั้งบนเครื่องที่ไม่มี public IP

```bash
sudo ./strckro.sh --tunnel --domain=portal.example.com --email=admin@example.com
```

`--tunnel` จะไม่สร้าง site ของ Portal บนพอร์ต 80/443 และไม่ขอ certificate การอัปเดตจะจำค่านี้ไว้ ครั้งแรกให้เข้า Portal ผ่าน SSH แล้วค่อยเผยแพร่ hostname ของ Portal:

```bash
ssh -L 3100:127.0.0.1:3100 user@host
```

เปิด `http://localhost:3100` โดย `--tunnel` ต้องใส่ flag ตามตัวอย่าง Setup UI และ `install.sh` ยังไม่มีตัวเลือกนี้

## การทำงานภายใน

`cloudflared` คุยกับ Nginx ผ่าน `/run/strckro-tunnel/nginx.sock` ซึ่งเข้าได้เฉพาะ root และกลุ่ม `strckro-tunnel` Nginx เชื่อ IP ผู้เยี่ยมชมจาก `CF-Connecting-IP` เฉพาะบน socket นี้ การจำกัดการล็อกอินและ `X-Real-IP` จึงยังถูกต้อง และโปรเจคที่ deploy ปลอมค่าไม่ได้ route อยู่ที่ `/etc/nginx/sites-available/strckro-tunnel.conf` ส่วน token ของ connector อยู่ที่ `/etc/hostmgr/tunnel/token.env` (อ่านได้เฉพาะ root)

## แก้ปัญหา

- `systemctl status strckro-tunnel` และ `journalctl -u strckro-tunnel`
- ขึ้น *Connector ทำงานอยู่* แต่สถานะ Cloudflare ไม่เป็น *healthy*: เครื่องต้องต่อออกไป Cloudflare ได้ (พอร์ต 7844 ทั้ง TCP และ UDP)
- token ถูกเพิกถอน: กด **ยกเลิกการเชื่อมต่อ** แล้วยืนยันอีกครั้ง จากนั้นลบ Tunnel และ DNS record ใน Cloudflare เอง
