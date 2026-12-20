# proxy IP คงที่สำหรับ wePAY (ฟรี: Oracle Cloud Always Free)

wePAY รับคำสั่งจาก IP ที่ลงทะเบียนเท่านั้น (ไม่ตรง = รหัส 20005) แต่ Vercel สุ่ม IP ขาออก
→ ตั้ง proxy บนเครื่องที่ IP คงที่ แล้วให้ API ส่งคำสั่ง wePAY ผ่าน (`WEPAY_PROXY_URL` → `src/modules/game-topup/wepay.http.ts`)

## 1. สร้างเครื่องฟรีใน Oracle Cloud
1. สมัคร https://www.oracle.com/cloud/free/ · Home Region เลือก **Singapore** (ใกล้ไทย · ของฟรีใช้ได้แค่ region นี้ เปลี่ยนทีหลังไม่ได้)
2. Compute → Instances → Create instance
   - Image: **Ubuntu** 22.04 หรือ 24.04
   - Shape: **VM.Standard.E2.1.Micro** (ป้าย Always Free) หรือ Ampere A1 (Always Free)
   - Networking: สร้าง VCN ใหม่ + public subnet · Assign public IPv4 = Yes
   - SSH keys: Generate → **ดาวน์โหลด private key เก็บไว้**
3. ทำ IP ให้คงที่: Networking → IP management → **Reserved public IPs** → Reserve
   แล้วไปที่ instance → Attached VNICs → IPv4 Addresses → แถว primary → Edit
   → เลือก No public IP → Update → Edit อีกครั้ง → **Reserved public IP** → เลือกอันที่จองไว้
4. เข้าเครื่อง: ปุ่ม **Cloud Shell** มุมขวาบนของ Oracle หรือจาก PowerShell `ssh -i <ไฟล์key> ubuntu@<IP>`

## 2. ติดตั้ง proxy (คำสั่งเดียว)
```bash
curl -fsSL https://raw.githubusercontent.com/winepnp-code/varinzxify-api/main/scripts/wepay-proxy/setup-squid.sh -o setup.sh && sudo bash setup.sh
```
สคริปต์ติดตั้ง squid + รหัสผ่านสุ่ม + ให้ผ่านได้เฉพาะ wePAY/api.ipify.org + เปิดไฟร์วอลล์ในเครื่อง + ทดสอบตัวเอง
ท้ายสุดพิมพ์ **พอร์ต**, **IP** และ **WEPAY_PROXY_URL** ให้ (รหัสผ่านแสดงครั้งเดียว)

## 3. เปิดพอร์ตใน Oracle
Networking → Virtual cloud networks → VCN ของเครื่อง → Subnet → Security List (Default) → Add Ingress Rules
- Source CIDR `0.0.0.0/0` · IP Protocol TCP · Destination Port = พอร์ตที่สคริปต์บอก

(ต้นทางต้องเปิดกว้าง เพราะ IP ของ Vercel สุ่ม · กันคนอื่นด้วยรหัสผ่าน + จำกัดปลายทางแค่ wePAY)

## 4. ต่อเข้าเว็บ
1. Vercel โปรเจกต์ **varinzxify-api** → Settings → Environment Variables → `WEPAY_PROXY_URL` = URL จากสคริปต์ (Sensitive, Production) → Save → **Redeploy**
2. แจ้ง wePAY ให้อนุญาต IP ของเครื่อง
3. หลังบ้าน `/admin/game-topup` การ์ด "เชื่อมต่อ wePAY" ต้องขึ้น "ออกผ่าน proxy · IP คงที่" และเลขตรงกับเครื่อง
   → ปลดล็อก → "ใช้ IP ตอนนี้" → บันทึก → ทดสอบ (เห็นยอดเงิน = ใช้ได้)

## ดูแล
- ดู log: `sudo tail -f /var/log/squid/access.log` · สถานะ: `systemctl status squid`
- เปลี่ยนรหัสผ่าน: รันสคริปต์ซ้ำ `sudo bash setup.sh <พอร์ตเดิม>` แล้วอัปเดต `WEPAY_PROXY_URL` ใน Vercel
- เครื่องดับ = ส่งคำสั่ง wePAY ไม่ได้ชั่วคราว ออเดอร์ค้างในคิว `game_delivery_jobs` แล้วลองใหม่เอง (ไม่หาย ไม่หักซ้ำ)
- Oracle อาจเก็บคืนเครื่องฟรีที่ไม่ได้ใช้งานนานๆ (CPU ต่ำมาก) · ถ้าโดน ให้อัปเกรดบัญชีเป็น Pay As You Go (ของ Always Free ยังฟรี)
