# VPS สำหรับ wePAY

เว็บและ API ทำงานบน Vercel ตามเดิม เฉพาะการเรียก wePAY และการตรวจ IP ผ่าน HAProxy บนพอร์ต 443 ไปยัง Squid ที่ฟังบน 127.0.0.1 เท่านั้น เว็บฮุกยังเข้าที่ API เดิม บน VPS ไม่ต้องเก็บบัญชี wePAY หรือคีย์ฐานข้อมูล

**ก่อนอัปเดต API** ถ้าใช้งาน `WEPAY_PROXY_URL=http://…` อยู่ ให้เตรียมพร็อกซี HTTPS และเปลี่ยนค่าใน deployment ใหม่พร้อมกัน รุ่นนี้ปฏิเสธ HTTP และไม่สลับไปออกตรงเมื่อเชื่อมต่อพร็อกซีไม่ได้ ถ้าไม่เคยตั้งค่า พฤติกรรมการออกตรงคงเดิม

## 1. สร้างเครื่องใหม่

ใช้ [CloudFormation สำหรับ Lightsail](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-lightsail-instance.html) ใน Singapore บัญชีผู้ดูแลต้องมีสิทธิ์สร้าง stack, instance และ Static IP เตรียมคู่คีย์ SSH ของ Lightsail ใน region เดียวกัน เก็บ private key ไว้ในเครื่องผู้ดูแลเท่านั้น

ใน PowerShell จากโฟลเดอร์ `varinzxify-api/scripts/wepay-proxy` ตรวจแพ็กเกจและราคาในบัญชีก่อนสร้าง เครื่องเริ่มมีค่าใช้จ่ายเมื่อสร้างสำเร็จ ดู [ราคา Lightsail](https://aws.amazon.com/lightsail/pricing/) และ [ค่า Static IP](https://docs.aws.amazon.com/lightsail/latest/userguide/understanding-static-ip-addresses-in-amazon-lightsail.html)

```powershell
$region = "ap-southeast-1"
$stack = "varinzxify-wepay"
aws lightsail get-bundles --region $region --query "bundles[?bundleId=='small_3_0'].[bundleId,ramSizeInGb,cpuCount,diskSizeInGb,price]"
aws lightsail get-blueprints --region $region --query "blueprints[?blueprintId=='ubuntu_24_04'].[blueprintId,isActive]"
aws cloudformation validate-template --region $region --template-body file://lightsail.json
```

ตรวจว่าได้ Ubuntu 24.04 และแพ็กเกจ 2 vCPU, RAM 2 GB, SSD 60 GB ตามงบที่อนุมัติ หากไม่พบแพ็กเกจหรือราคาเปลี่ยน ให้ตรวจบัญชีก่อนดำเนินการ

```powershell
$admin = Read-Host "Public IPv4 ที่ใช้งาน SSH (ไม่ใส่ /32)"
$keyName = Read-Host "ชื่อคู่คีย์ Lightsail"
$keyFile = Read-Host "ตำแหน่งไฟล์ private key บนเครื่องนี้"
aws cloudformation deploy --region $region --stack-name $stack --template-file lightsail.json --parameter-overrides "AdminIPv4=$admin" "KeyPair=$keyName"
if ($LASTEXITCODE -ne 0) { throw "CloudFormation deploy failed" }
$ip = aws cloudformation describe-stacks --region $region --stack-name $stack --query "Stacks[0].Outputs[?OutputKey=='PublicIPv4'].OutputValue" --output text
$ip
```

- ตรวจหน้า Networking ว่า Static IPv4 ตรงกับผลลัพธ์ เปิด TCP 22 เฉพาะ IP ผู้ดูแล เปิด 80 สำหรับ Certbot และ 443 สำหรับ HTTPS ปิดพอร์ต 3128 จากภายนอก ไม่เปิดทางเข้า IPv6
- ตั้ง DNS ชนิด A ของ `proxy.vizmi.xyz` เป็น IP นี้ ใช้ **DNS only** ไม่เพิ่ม AAAA ไม่เปลี่ยนระเบียนหน้าร้าน ตรวจด้วย `Resolve-DnsName proxy.vizmi.xyz -Type A`
- ตรวจ fingerprint ของเครื่องก่อนยอมรับ SSH ครั้งแรก ถ้า IP ผู้ดูแลเปลี่ยน ให้อัปเดต `AdminIPv4` ใน stack จากบัญชี AWS

### ทางเลือก: Oracle Cloud Always Free (ไม่มีค่าเครื่อง)

ใช้แทน Lightsail ได้ สคริปต์ `setup-squid.sh` ตัวเดิมใช้ได้เลย แต่ต้องทำ 4 ข้อนี้ให้ครบก่อนรัน ข้อไหนขาด สคริปต์จะหยุดหรือขอใบรับรองไม่ผ่าน

1. **สมัครเลือก Home Region = Singapore** เลือกแล้วเปลี่ยนไม่ได้ ต้องใช้บัตรเครดิตยืนยันตัวตน แต่ไม่ถูกตัดเงินถ้าใช้เฉพาะของฟรี
2. **สร้างเครื่อง** (Compute → Instances → Create)
   - Image: **Canonical Ubuntu 24.04**
   - Shape: `VM.Standard.E2.1.Micro` หรือ `VM.Standard.A1.Flex` 1 OCPU / 6 GB ทั้งสองแบบอยู่ใน Always Free
   - Networking: เลือก public subnet และ Assign public IPv4 **ห้ามเปิด IPv6** เพราะสคริปต์จะหยุด
   - SSH keys: เลือก Save private key เก็บไฟล์ไว้ในเครื่องผู้ดูแลเท่านั้น
3. **ใช้ Reserved public IP** ไปที่ Instance → Attached VNICs → IPv4 Addresses → Edit แล้วเปลี่ยนจาก Ephemeral เป็น Reserved ถ้าใช้ IP ชั่วคราว IP จะเปลี่ยนเมื่อหยุดเครื่อง และ wePAY จะตอบ 20005
4. **เปิดพอร์ต 2 ชั้น** Oracle มีทั้งไฟร์วอลล์ระดับเครือข่ายและ iptables ในเครื่อง
   - Security List ของ VCN:
     - เพิ่ม Ingress TCP 80 และ 443 จาก `0.0.0.0/0`
     - จำกัด TCP 22 ให้เปิดเฉพาะ `IP ผู้ดูแล/32`
     - ไม่เปิด 3128
   - iptables ในเครื่อง: image Ubuntu ของ Oracle ปิดทุกพอร์ตยกเว้น 22 ให้รันหลัง SSH เข้าไปแล้วและก่อนรันสคริปต์

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

ตั้ง DNS `proxy.vizmi.xyz` ให้ชี้ไปที่ Reserved IP แบบ DNS only เหมือนหัวข้อด้านบน แล้วทำต่อที่ข้อ 2 โดยใช้ไฟล์ private key ของ Oracle แทน `$keyFile` และใช้ Reserved IP แทน `$ip` ข้ามขั้น `cloud-init status --wait` ได้ ถ้าเครื่องเปิดมาครบแล้ว

## 2. ติดตั้งและตรวจเครื่อง

ใช้เฉพาะ VPS ใหม่สำหรับงานนี้ สคริปต์จัดการค่าของ Squid และ HAProxy ทั้งชุด ตรวจ DNS และ IPv4 ก่อนขอใบรับรอง Let's Encrypt การรันสคริปต์ถือเป็นการยอมรับเงื่อนไขของ Let's Encrypt โดยผู้ติดตั้ง

```powershell
scp -i $keyFile ./setup-squid.sh "ubuntu@${ip}:setup-squid.sh"
ssh -i $keyFile "ubuntu@$ip"
```

ใน SSH ใช้อีเมลผู้ดูแลที่รับข้อความได้จริงแทนตัวอย่าง

```bash
sudo cloud-init status --wait
sudo bash setup-squid.sh proxy.vizmi.xyz admin@example.com
sudo systemctl is-active squid haproxy certbot.timer
sudo certbot renew --dry-run
```

ผลที่ต้องได้คือ `HTTPS proxy verified` พร้อม IPv4 ของ stack สคริปต์จะหยุดเมื่อ IP ไม่ตรง ปลายทางอื่นไม่ได้รับ 403 หรือการเชื่อมต่อโดยไม่มีรหัสผ่านไม่ได้รับ 407 ทดสอบรีบูตเครื่องก่อนเปิดใช้จริงแล้วรันสคริปต์ซ้ำเพื่อตรวจ IP รหัสผ่านจะคงเดิม

## 3. เชื่อม API และเปิดใช้งาน

1. หากร้านเปิดขายอยู่ ให้ตรวจคิวค้างที่ `/admin/game-delivery` และพักการขาย wePAY ใน `/admin/settings/game_topup` ช่วงสลับ IP เก็บค่า deployment เดิมและ IP ที่ได้รับอนุญาตเดิมไว้สำหรับย้อนกลับ
2. แจ้ง Static IPv4 ให้ wePAY อนุญาต รอผลยืนยัน การบันทึก IP ในร้านใช้เทียบค่าเท่านั้น
3. อ่าน URL ด้วย `sudo cat /etc/wepay-proxy/url` ใน SSH ส่วนตัว นำค่าไปเก็บเป็น Sensitive environment variable ชื่อ `WEPAY_PROXY_URL` ใน Vercel โปรเจกต์ **varinzxify-api** เฉพาะ Production แล้ว redeploy ห้ามใส่ใน Git, log, แชตหรือ `NEXT_PUBLIC_*`
4. ถ้าตั้ง `WEPAY_USERNAME` ผ่าน env ให้ตั้ง `WEPAY_SERVER_IP` พร้อมกัน มิฉะนั้นให้ super_admin บันทึก IP ในการ์ดเชื่อมต่อที่ `/admin/game-topup` คงค่า `API_URL` และรหัสเว็บฮุกเดิมไว้
5. ตรวจที่ `/admin/system` ว่าพร็อกซีออนไลน์และ IP ตรงกัน กลับไปทดสอบยอดเงินที่ `/admin/game-topup` เมื่อสำเร็จจึงเปิดขาย ตรวจคิวค้างซ้ำ การตรวจ IP เพียงอย่างเดียวยังยืนยันสิทธิ์ของบัญชี wePAY ไม่ได้

## 4. เฝ้าระวังและกู้คืน

- `GET /api/v1/admin/system/status` ต้องมีสิทธิ์ `settings.manage` และตรวจผ่านพร็อกซีใหม่ทุกครั้ง ฟิลด์ `wepay_proxy` เป็น null เมื่อไม่ได้ตั้งค่า มิฉะนั้นจะแสดง IP ขาออกและ IP ที่บันทึก ผลเปรียบเทียบ เวลา และระยะเวลาการตรวจ ลิงก์สาธารณะ `/api/v1/health/ready` ตรวจฐานข้อมูลและคิวเหมือนเดิม
- ตั้ง GitHub Actions ของ API ให้มี Variable `API_URL` และ Secret `CRON_SECRET` ที่ตรงกับ API ระบบเรียกงาน `monitor` ทุก 5 นาที เปิด Telegram ของร้านและสวิตช์ `on_system` เพื่อรับการแจ้งปัญหา แจ้งซ้ำทุกชั่วโมง และแจ้งเมื่อกลับมาปกติ
- หากตรวจ IP ไม่ได้ ให้ตรวจ DNS, ใบรับรอง, บริการ `api.ipify.org` และ `sudo journalctl -u haproxy -u squid -u certbot --since '30 minutes ago'` รหัส 20005 ให้ตรวจ IP ที่ wePAY อนุญาตด้วย ไม่ต้องเปิดพอร์ต Squid เพิ่ม
- เมื่อต้องเปลี่ยนรหัสผ่าน ใช้สคริปต์เดิมเติม `--rotate` ต่อท้าย แล้วเปลี่ยนค่าใน Vercel และ redeploy ในช่วงพักขาย ตัวต่ออายุใบรับรองจะอัปเดต PEM และ reload HAProxy เอง
- หากต้องย้อนกลับ ให้พักขาย คืน deployment กับค่าพร็อกซีและ IP เดิมที่ wePAY ยังอนุญาต ทดสอบยอดเงินก่อนเปิดขาย ตรวจรายการค้างด้วยเลขอ้างอิงเดิม ห้ามส่งคำสั่งใหม่หรือคืนเงินเองเมื่อยังไม่ทราบผล ถ้าไม่มีเส้นทางเดิมที่ใช้งานได้ ให้พักขายจนกู้คืนสำเร็จ
