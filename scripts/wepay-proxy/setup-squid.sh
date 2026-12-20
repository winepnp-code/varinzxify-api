#!/usr/bin/env bash
# ติดตั้ง proxy IP คงที่สำหรับเรียก wePAY (ฟรี บนเครื่อง Oracle Cloud Always Free / VPS Ubuntu ใดก็ได้)
#   เว็บ (Vercel) → proxy นี้ → wePAY  ⇒ wePAY เห็น IP ของเครื่องนี้เสมอ
#   ผลลัพธ์: URL แบบ http://user:pass@IP:พอร์ต → ใส่ env WEPAY_PROXY_URL ในโปรเจกต์ Vercel varinzxify-api
#   ฝั่งเว็บที่ใช้: varinzxify-api/src/modules/game-topup/wepay.http.ts
#
# ความปลอดภัย:
#   - ต้องมีรหัสผ่านถึงใช้ได้ (สุ่มให้ใหม่ทุกครั้งที่ติดตั้ง)
#   - ผ่านได้เฉพาะ wePAY (*.wepay.in.th) + เว็บเช็ก IP (api.ipify.org) เท่านั้น ที่อื่นโดนปฏิเสธ
#   - ไม่เก็บ cache · ไม่ส่ง IP ต้นทางต่อ
#
# วิธีใช้ (บนเครื่อง Ubuntu):  sudo bash setup-squid.sh [พอร์ต]
#   ไม่ใส่พอร์ต = สุ่มพอร์ต 20000-60000 · รันซ้ำได้ (ได้รหัสผ่านใหม่ ต้องอัปเดต Vercel ตาม)
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "ต้องรันด้วย sudo: sudo bash $0"; exit 1; fi

PORT="${1:-$(shuf -i 20000-60000 -n 1)}"
USER_NAME="wepay"
PASS="$(openssl rand -hex 16)"   # ตัวอักษร 0-9a-f ล้วน ใส่ใน URL ได้ไม่ต้องแปลง

echo "▶ ติดตั้ง squid ..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y -q >/dev/null
apt-get install -y -q squid curl openssl >/dev/null

echo "▶ ตั้งรหัสผ่าน ..."
printf '%s:%s\n' "$USER_NAME" "$(openssl passwd -apr1 "$PASS")" > /etc/squid/passwd
chown proxy:proxy /etc/squid/passwd 2>/dev/null || true
chmod 640 /etc/squid/passwd

# หา helper ตรวจรหัสผ่าน (ตำแหน่งต่างกันตามรุ่น)
AUTH_HELPER=""
for p in /usr/lib/squid/basic_ncsa_auth /usr/lib/squid3/basic_ncsa_auth /usr/lib64/squid/basic_ncsa_auth; do
  [ -x "$p" ] && AUTH_HELPER="$p" && break
done
if [ -z "$AUTH_HELPER" ]; then echo "หา basic_ncsa_auth ไม่เจอ"; exit 1; fi

echo "▶ เขียนค่าตั้ง squid (พอร์ต $PORT) ..."
[ -f /etc/squid/squid.conf.orig ] || cp /etc/squid/squid.conf /etc/squid/squid.conf.orig
cat > /etc/squid/squid.conf <<EOF
# สร้างโดย varinzxify-api/scripts/wepay-proxy/setup-squid.sh — proxy เฉพาะ wePAY
http_port $PORT

auth_param basic program $AUTH_HELPER /etc/squid/passwd
auth_param basic realm wepay-proxy
auth_param basic credentialsttl 2 hours
acl authed proxy_auth REQUIRED

# ปลายทางที่อนุญาต: wePAY + เว็บเช็ก IP ขาออก (การ์ดหลังบ้าน)
acl allowed_sites dstdomain .wepay.in.th api.ipify.org
acl SSL_ports port 443
acl Safe_ports port 80 443
acl CONNECT method CONNECT

http_access deny !Safe_ports
http_access deny CONNECT !SSL_ports
http_access deny !allowed_sites
http_access allow authed
http_access deny all

# ไม่ cache · ไม่บอก IP ต้นทาง · ไม่เปิดเผยรุ่น
cache deny all
forwarded_for delete
via off
httpd_suppress_version_string on
access_log daemon:/var/log/squid/access.log
EOF

echo "▶ เปิดพอร์ตในไฟร์วอลล์ของเครื่อง ..."
# อิมเมจ Ubuntu ของ Oracle มี iptables ปิดทุกพอร์ตยกเว้น 22 → เปิดพอร์ตนี้ + บันทึกถาวร
if command -v iptables >/dev/null; then
  iptables -C INPUT -p tcp --dport "$PORT" -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport "$PORT" -j ACCEPT
  if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1 || true; fi
fi
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null; fi

echo "▶ เริ่ม squid ..."
squid -k parse >/dev/null 2>&1 || { echo "ค่าตั้ง squid ผิด:"; squid -k parse; exit 1; }
systemctl enable squid >/dev/null 2>&1 || true
systemctl restart squid
sleep 2

echo "▶ ทดสอบผ่าน proxy ในเครื่อง ..."
IP="$(curl -s --max-time 15 -x "http://$USER_NAME:$PASS@127.0.0.1:$PORT" https://api.ipify.org || true)"
BLOCKED="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -x "http://$USER_NAME:$PASS@127.0.0.1:$PORT" https://example.com || true)"
NOAUTH="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -x "http://127.0.0.1:$PORT" https://api.ipify.org || true)"

if [ -z "$IP" ]; then
  echo "✗ ทดสอบไม่ผ่าน: ออกผ่าน proxy ไม่ได้ ดู log: journalctl -u squid -n 50"; exit 1
fi
echo "  ผ่าน proxy ได้ IP: $IP"
echo "  เว็บอื่น (example.com) โดนปฏิเสธ: $([ "$BLOCKED" != "200" ] && echo ใช่ || echo "ไม่! ($BLOCKED)")"
echo "  ไม่ใส่รหัสผ่าน โดนปฏิเสธ: $([ "$NOAUTH" = "407" ] && echo ใช่ || echo "ไม่! ($NOAUTH)")"

cat <<EOF

==================== เสร็จแล้ว ====================
1) Oracle Cloud: เปิดพอร์ต $PORT (TCP, ต้นทาง 0.0.0.0/0) ใน Security List ของ subnet
2) Vercel โปรเจกต์ varinzxify-api → Settings → Environment Variables
   WEPAY_PROXY_URL = http://$USER_NAME:$PASS@$IP:$PORT
   (ติ๊ก Sensitive · Production) → Save → Redeploy
3) แจ้ง wePAY ให้อนุญาต IP: $IP
   (IP นี้ต้องเป็น Reserved public IP ใน Oracle ไม่งั้นสร้างเครื่องใหม่แล้วเลขเปลี่ยน)
รหัสผ่านนี้แสดงครั้งเดียว ไม่ต้องส่งให้ใคร ใส่ใน Vercel อย่างเดียว
===================================================
EOF
