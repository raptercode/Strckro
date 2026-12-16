<div align="center">
  <img src="public/ui/brand/logo.svg" width="76" height="76" alt="">
  <h1>Strckro</h1>
  <p><strong>จาก Git สู่แอปที่รันบนเซิร์ฟเวอร์ของคุณ</strong></p>
  <p>แดชบอร์ดและ CLI สำหรับ deploy แอปบน Linux ที่คุณดูแลเอง</p>
  <p>
    <a href="README.md">English</a> ·
    <a href="docs/th/how-to/production-install.md">คู่มือติดตั้ง</a> ·
    <a href="docs/th/README-index.md">เอกสาร</a> ·
    <a href="https://github.com/raptercode/Strckro/releases/latest">รุ่นล่าสุด</a> ·
    <a href="docs/th/donate.md">♥ สนับสนุน</a>
  </p>
</div>

![หน้า Applications ของ Strckro แสดงขั้นตอน deploy และสถานะของโปรเจกต์ตัวอย่างสี่ตัว](docs/assets/strckro-applications.png)

## ทำอะไรได้บ้าง

- **Deploy จาก Git** ตั้งค่า build ตรวจ health check เปิดใช้ release และ rollback ได้จากหน้าเดียว หรือสั่ง deploy ผ่าน CI
- **รันแอปและ worker** เลือก Node.js, Bun, Go, Python, PHP หรือ Docker Compose ให้โปรเจกต์ แล้วดู log ตอน build และตอนรันในแดชบอร์ด
- **เก็บไฟล์ข้าม release** ตั้งพื้นที่จัดเก็บถาวรให้โปรเจกต์แบบ native แล้วดูขนาด จำนวนรายการ และพื้นที่ดิสก์ที่เหลือในแท็บ Storage [คู่มือ Storage](docs/th/how-to/project-storage.md)
- **จัดการเซิร์ฟเวอร์** ตั้งค่าโดเมนและ HTTPS ด้วย Nginx กับ Let's Encrypt ระบบเก็บข้อมูลรับรอง Git และค่า environment แบบเข้ารหัส และกำหนดสิทธิ์เข้าถึงโปรเจกต์ตามองค์กรได้

Strckro รันโค้ดจาก repository ที่เชื่อมไว้ ให้เลือกเฉพาะ repository ที่คุณเชื่อถือ [สถาปัตยกรรมและขอบเขตความปลอดภัย](docs/th/knowledge/context/architecture.md)

## ติดตั้ง

เปิด SSH แบบ interactive บน Ubuntu 22.04, 24.04 หรือ 25.04 หรือ Debian 12 หรือ 13 (amd64 หรือ arm64) ด้วยบัญชีที่ใช้ sudo ได้ (หรือ root) ให้ DNS ของโดเมนชี้มาที่เซิร์ฟเวอร์และเปิด TCP ขาเข้า 80 กับ 443

```bash
curl -fsSL https://dashboard-portal.cloud/install.sh | bash
```

**ตรวจสอบก่อนติดตั้ง** เลือก tag ที่มีไฟล์ `install.sh.sha256` บน GitHub Release แล้วรันใน Bash เพื่อตรวจ installer ก่อนเริ่มติดตั้ง

```bash
(
  set -eu
  read -r -p 'Strckro release tag (vX.Y.Z): ' tag
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
  work=$(mktemp -d)
  cd "$work"
  curl -fLsS "https://github.com/raptercode/Strckro/releases/download/$tag/install.sh.sha256" -o install.sh.sha256
  curl -fLsS "https://raw.githubusercontent.com/raptercode/Strckro/$tag/install.sh" -o install.sh
  sha256sum --check --strict install.sh.sha256
  bash ./install.sh --version "$tag"
)
```

Fingerprint ของ release key Ed25519 (SHA-256 ของ DER SubjectPublicKeyInfo) `4535b14c2e92e2be9b132878499e35749e07a02d17a33686d7e9211d72172a1f`.

**Mail (Beta)** เจ้าของโฮสต์ต้องเลือกเปิดใช้ก่อนติดตั้งบริการ Mail ปัจจุบันจำกัดการส่งตาม IP แต่ยังไม่มีตัวกรองสแปมหรือการบังคับ SPF/DMARC ขาเข้า หากบัญชีถูกนำไปส่งสแปม ชื่อเสียง IP ของทุกบริการที่ใช้โฮสต์เดียวกันอาจเสียหาย

[คู่มือชื่อเดิมและข้อความสำหรับ AI](docs/th/how-to/naming.md)


หากไม่ระบุ `--domain`/`--email` ตัวติดตั้งจะเปิดหน้าเว็บ **Setup UI** ชั่วคราวเพื่อรับโดเมนและอีเมล TLS ที่ติดต่อได้ ติดตั้งพร้อมแสดงความคืบหน้าสด และแสดงรหัสผ่านตัวติดตั้งแบบใช้ครั้งเดียวตอนจบ หน้านี้ฟังเฉพาะ `127.0.0.1` และพิมพ์คำสั่ง `ssh -L` กับ URL ที่มีโทเค็นให้ ใช้ `--no-ui` หากต้องการให้ถามใน terminal, `--ui-public` เพื่อฟังทุก interface ผ่าน HTTP ธรรมดา และ `--ui-port=N` เพื่อเปลี่ยนพอร์ต 8787 ตัวติดตั้งจะติดตั้งรุ่น stable ล่าสุด โดยใช้ Node.js 24 เป็นค่าเริ่มต้น โมเดลความปลอดภัยของ Setup UI วิธีเลือกรุ่น สำรองข้อมูล และอัปเดตอยู่ในคู่มือ [ติดตั้งบน Ubuntu](docs/th/how-to/production-install.md)

## ทดลองบนเครื่องตัวเอง

ติดตั้ง Git และ Node.js 24 แล้วรันเดโมที่ใช้ข้อมูลชั่วคราวและโปรเจกต์ตัวอย่าง

```bash
git clone https://github.com/raptercode/Strckro.git
cd Strckro
npm ci
npm run preview:ui
```

เปิด [127.0.0.1:4343](http://127.0.0.1:4343) แล้วใช้บัญชีเดโมที่แสดงใน terminal

## Deploy จาก terminal

```bash
npm install -g strckro
skctl login --server https://portal.example.com
skctl deploy my-app --sync --wait --timeout 300
```

เปลี่ยน URL และ slug ให้ตรงกับ Portal และโปรเจกต์ของคุณ CLI ใช้ดูประวัติ deploy จัดการโดเมน และแก้ค่า environment ได้ด้วย [คู่มือ CLI](docs/th/how-to/cli.md)

## สนับสนุน

ถ้า Strckro ช่วยให้คุณจัดการแอปได้ง่ายขึ้น คุณสามารถสนับสนุนการพัฒนาหรือส่งฟีดแบ็กได้ [ช่องทางสนับสนุน](docs/th/donate.md) · [แจ้งปัญหา](https://github.com/raptercode/Strckro/issues)

[สารบัญเอกสาร](docs/th/README-index.md) · [ประวัติการเปลี่ยนแปลง](docs/th/CHANGELOG.md) · [เงื่อนไขการใช้งาน](LICENSE.md) · [เครดิตโลโก้ Runtime](public/ui/runtime-logos/SOURCES.md)
