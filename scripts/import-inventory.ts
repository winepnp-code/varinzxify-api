/**
 * นำเข้าสต๊อกจาก CSV ผ่านบรรทัดคำสั่ง (สำหรับแอดมินที่มีสิทธิ์เข้าถึงเซิร์ฟเวอร์)
 *   INVENTORY_ENCRYPTION_KEY=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   npm run inventory:import --workspace varinzxify-api -- <variant_id> <file.csv> [batch_label]
 * หน้าหลังบ้านใช้ POST /v1/admin/inventory (text/csv) ซึ่งตรวจสิทธิ์ inventory.manage
 */
import { readFileSync } from 'node:fs';

import { createClient } from '@supabase/supabase-js';

import { parseInventoryCsv } from '../src/modules/inventory/dtos/inventory.dto.ts';
import { encryptSecret } from '../src/shared/security/services/crypto.service.ts';

const [variantId, file, batch] = process.argv.slice(2);
if (!variantId || !file) {
  console.error(
    'usage: import-inventory <variant_id> <file.csv> [batch_label]',
  );
  process.exit(1);
}
const key = process.env.INVENTORY_ENCRYPTION_KEY;
const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!key || !url || !serviceKey) {
  console.error(
    'ต้องตั้งค่า INVENTORY_ENCRYPTION_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY',
  );
  process.exit(1);
}

const { rows, errors } = parseInventoryCsv(readFileSync(file, 'utf8'));
if (errors.length) {
  console.error('CSV ผิดพลาด:', errors.slice(0, 20));
  process.exit(1);
}
const supabase = createClient(url, serviceKey, {
  auth: { persistSession: false },
});
for (let i = 0; i < rows.length; i += 500) {
  const chunk = rows.slice(i, i + 500).map((r) => ({
    variant_id: variantId,
    secret_ciphertext: encryptSecret(r.secret, key),
    account_expires_at: r.account_expires_at ?? null,
    batch_label: batch ?? null,
  }));
  const { error } = await supabase.from('inventory').insert(chunk);
  if (error) {
    console.error(`ล้มเหลวที่แถว ${i + 1}:`, error.message);
    process.exit(1);
  }
}
console.log(`นำเข้าแล้ว ${rows.length} รายการ`);
