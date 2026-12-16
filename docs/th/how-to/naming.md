# ชื่อที่ใช้ใน Strckro

ใช้ **Strckro** เป็นชื่อผลิตภัณฑ์ และ `strckro-<version>.tar.gz` เป็นชื่อ archive รุ่นปัจจุบัน ส่วน `dashboard-portal-*` คือ archive รุ่นเก่าของผลิตภัณฑ์เดียวกัน โดเมนตัวติดตั้งยังเป็น `dashboard-portal.cloud`

runtime ยังอ่าน `HOSTMGR_*` ตามคู่มือ ใช้ `STRCKRO_*` เฉพาะคีย์ที่รุ่นที่ติดตั้งอ่านจริง เช่น `STRCKRO_UPDATE_PRIVATE_KEY_PATH` บนเครื่องทำ release ส่วน `hostmgr_session` เป็น cookie ที่เซิร์ฟเวอร์จัดการ `dp_` เป็น prefix ของ CLI token ที่ออกไปแล้ว และ `modern-host-manager:dev` เป็น image tag ของ Compose สำหรับพัฒนา

**ข้อความสำหรับส่งให้ AI**

> ตรวจรุ่น Strckro ที่ติดตั้งและไฟล์ deploy ของฉัน ชี้ชื่อเก่าตามไฟล์และบรรทัดโดยไม่แสดงค่า secret แก้ชื่อผลิตภัณฑ์ URL ของ archive และคีย์ที่รุ่นนี้รองรับ เก็บคีย์ที่ยังใช้งานอยู่ path ของ service และ volume ไว้ รักษาค่า cookie และ token เดิม แสดง diff และตรวจ config กับการเข้าใช้ก่อนเปลี่ยนโฮสต์จริง
