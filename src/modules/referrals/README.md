# referrals (งานรอบถัดไป)

ตาราง `referrals` + `profiles.referral_code` พร้อมแล้ว

- ลงทะเบียนผ่านลิงก์ `/register?ref=CODE` → insert referrals
- เมื่อผู้ถูกแนะนำชำระคำสั่งซื้อแรก → `stars_apply(referrer, star_rules.referral_stars, 'referral', referral.id)` (unique กันให้ซ้ำ)
