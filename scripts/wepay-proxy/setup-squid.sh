#!/usr/bin/env bash
# สำหรับเครื่อง Ubuntu 24.04 ที่สร้างจาก lightsail.json โดยเฉพาะ
# sudo bash setup-squid.sh proxy.vizmi.xyz admin@example.com [--rotate]
set -euo pipefail
set +x

fail() { printf '%s\n' "$*" >&2; exit 1; }

domain=${1:-}
email=${2:-}
[[ $# -ge 2 && $# -le 3 && ( -z ${3:-} || ${3:-} == --rotate ) ]] ||
  fail "Usage: sudo bash setup-squid.sh <domain> <email> [--rotate]"
[[ $domain =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ && ${#domain} -le 253 ]] ||
  fail "Invalid DNS name"
[[ $email =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || fail "Invalid email"
[[ $EUID == 0 ]] || fail "Run as root on the dedicated VPS"
state=/etc/wepay-proxy
if [[ ! -e $state/domain && ( -e /etc/haproxy/haproxy.cfg || -e /etc/squid/squid.conf ) ]]; then
  fail "Existing Squid or HAProxy detected. Use a fresh dedicated VPS."
fi
if [[ -f $state/domain && $(cat "$state/domain") != "$domain" ]]; then
  fail "This VPS is already configured for another hostname"
fi

# ตรวจ DNS และ IP ขาออกก่อนขอใบรับรอง ห้ามใช้ Cloudflare Proxied
ip=$(curl -q -4fsS --max-time 10 --noproxy '*' https://api.ipify.org)
[[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "No public IPv4"
addresses=$(getent ahostsv4 "$domain" | awk '{print $1}' | sort -u) || fail "No DNS A record for $domain"
[[ $addresses == "$ip" ]] || fail "Point the DNS A record to $ip first"
[[ -z $(ip -6 route show default) ]] || fail "Use an IPv4-only uplink for wePAY"

install -d -m 700 "$state"
printf '%s\n' "$domain" > "$state/domain"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q squid haproxy certbot apache2-utils openssl
[[ -x /usr/lib/squid/basic_ncsa_auth ]] || fail "Missing Squid NCSA helper"
certbot certonly --standalone --preferred-challenges http --non-interactive \
  --agree-tos --email "$email" --keep-until-expiring --cert-name "$domain" -d "$domain"

# เก็บ URL ไว้สำหรับเจ้าของเครื่องเท่านั้น ไม่ส่งรหัสผ่านเข้า command line หรือ log
umask 077
if [[ ! -s $state/password || ${3:-} == --rotate ]]; then
  openssl rand -hex 24 > "$state/password.new"
  mv "$state/password.new" "$state/password"
fi
password=$(<"$state/password")
[[ $password =~ ^[a-f0-9]{48}$ ]] || fail "Invalid local credential"
printf 'https://wepay:%s@%s:443\n' "$password" "$domain" > "$state/url"
printf '%s\n' "$password" | htpasswd -niB -C 10 wepay > "$state/passwd"
install -o root -g proxy -m 640 "$state/passwd" /etc/squid/wepay.passwd
printf 'wepay %s\n' "$password" | /usr/lib/squid/basic_ncsa_auth /etc/squid/wepay.passwd |
  grep -q '^OK' || fail "Squid authentication check failed"

# เข้าถึง Squid ผ่าน HAProxy เท่านั้น ส่งต่อเฉพาะ CONNECT ไปสองชื่อโฮสต์นี้
cat > "$state/squid.conf" <<'SQUID'
http_port 127.0.0.1:3128
auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/wepay.passwd
auth_param basic realm wepay-proxy
auth_param basic credentialsttl 2 hours
acl authenticated proxy_auth REQUIRED
acl allowed_sites dstdomain -n www.wepay.in.th api.ipify.org
acl https_port port 443
acl tunnel method CONNECT
acl private_dst dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 ::1/128 fc00::/7 fe80::/10
http_access deny !tunnel
http_access deny !https_port
http_access deny !allowed_sites
http_access deny private_dst
http_access allow authenticated
http_access deny all
cache deny all
forwarded_for delete
httpd_suppress_version_string on
access_log none
SQUID
install -o root -g proxy -m 640 "$state/squid.conf" /etc/squid/squid.conf
squid -k parse

# Certbot เรียกหลังต่ออายุสำเร็จ สลับไฟล์ PEM ก่อน reload เพื่อไม่ตัด tunnel ที่ใช้งานอยู่
hook=/etc/letsencrypt/renewal-hooks/deploy/wepay-haproxy
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > "$hook" <<'RENEW'
#!/usr/bin/env bash
set -euo pipefail
umask 077
state=/etc/wepay-proxy
lineage=/etc/letsencrypt/live/$(cat "$state/domain")
[[ ${RENEWED_LINEAGE:-} == "$lineage" ]] || exit 0
cat "$lineage/fullchain.pem" "$lineage/privkey.pem" > "$state/tls.pem.new"
mv "$state/tls.pem.new" "$state/tls.pem"
haproxy -c -f /etc/haproxy/haproxy.cfg
if systemctl is-active --quiet haproxy; then systemctl reload haproxy; fi
RENEW
chmod 700 "$hook"

cat > /etc/haproxy/haproxy.cfg <<'HAPROXY'
global
    user haproxy
    group haproxy
    maxconn 256

defaults
    mode tcp
    timeout connect 5s
    timeout client 60s
    timeout server 60s

frontend wepay_tls
    bind 0.0.0.0:443 ssl crt /etc/wepay-proxy/tls.pem ssl-min-ver TLSv1.2 alpn http/1.1
    default_backend local_squid

backend local_squid
    server squid 127.0.0.1:3128 check
HAPROXY
RENEWED_LINEAGE="/etc/letsencrypt/live/$domain" "$hook"
systemctl enable squid haproxy certbot.timer
systemctl restart squid haproxy
systemctl start certbot.timer

# curl ตรวจใบรับรองตาม DNS จริง แต่ต่อเข้าเครื่องเองเพื่อไม่ต้องอาศัย NAT loopback
via_proxy() {
  printf 'proxy-user = "wepay:%s"\n' "$password" |
    curl -q --config - --noproxy '' --max-time 15 --resolve "$domain:443:127.0.0.1" \
      --proxy "https://$domain:443" --proxy-basic "$@"
}
proxied=$(via_proxy -fsS --retry 3 --retry-all-errors https://api.ipify.org)
[[ $proxied == "$ip" ]] || fail "Unexpected egress IP"
blocked=$(via_proxy -s -o /dev/null -w '%{http_connect}' https://example.com || true)
[[ $blocked == 403 ]] || fail "Unexpected destination check: $blocked"
noauth=$(curl -q -s --noproxy '' --max-time 15 --resolve "$domain:443:127.0.0.1" \
  --proxy "https://$domain:443" -o /dev/null -w '%{http_connect}' https://api.ipify.org || true)
[[ $noauth == 407 ]] || fail "Unexpected authentication check: $noauth"
printf 'HTTPS proxy verified. Static IPv4: %s\nRead WEPAY_PROXY_URL privately with sudo cat %s/url\n' "$ip" "$state"
