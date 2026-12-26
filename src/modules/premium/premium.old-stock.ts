import { unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret, encryptSecret } from '../../shared/security/services/crypto.service';
import { storedDelivery } from '../inventory/dtos/delivery-template';

import type { TemplateField } from './dtos/premium.dto';
import { buildUnits } from './premium.stock';

/** ช่องของสต๊อกเดิม: ข้อความก้อนเดียวตามที่เคยลงไว้ + วันหมดอายุ (ถ้ามี) */
const OLD_FIELDS: TemplateField[] = [
  { key: 'old_text', kind: 'password', label: 'ข้อมูลบัญชี', required: true, audience: 'stock', deliver: true, per_slot: false },
  { key: 'expires_at', kind: 'expires_at', label: 'หมดอายุ', required: false, audience: 'stock', deliver: true, per_slot: false },
];

/** ISO → เวลาไทยแบบช่อง datetime-local (YYYY-MM-DDTHH:mm) */
const thaiInput = (iso: string) =>
  new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }).slice(0, 16).replace(' ', 'T');

/**
 * ย้ายสต๊อกเดิม (หน้า /admin/inventory ไม่มี set_id) เข้าระบบรายจอ ชิ้นละ 1 ชุด ไม่ระบุจอ
 *   จำเป็นเพราะ buy_now() ขายเฉพาะชิ้นที่มีชุด: ไม่ย้าย = หน้าร้านนับว่าเหลือ แต่ลูกค้ากดซื้อไม่ได้
 *   แก้แถวเดิม ไม่สร้างชิ้นใหม่ · client_key ผูกกับรหัสชิ้น → พลาดกลางทางแล้วทำซ้ำได้ ไม่เกิดของซ้ำ
 *   แตะเฉพาะชิ้นที่ว่าง (กำลังขาย/ขายแล้ว ไม่ยุ่ง)
 * เรียกจาก premium.service.ts (saveVariantSetup, saveStock)
 */
export async function adoptOldStock(variantId: string, actorId: string) {
  const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
  let moved = 0;
  for (;;) {
    // ทีละ 200 ชิ้น (form_no ของชุดมีได้ 1–200)
    const units = unwrap(
      await db()
        .from('inventory')
        .select('id, secret_ciphertext, structured_delivery, account_expires_at, created_at')
        .eq('variant_id', variantId)
        .eq('status', 'available')
        .is('set_id', null)
        .order('created_at')
        .order('id')
        .limit(200),
    ) as {
      id: string;
      secret_ciphertext: string;
      structured_delivery: boolean;
      account_expires_at: string | null;
      created_at: string;
    }[];
    if (!units.length) break;

    const receipt = unwrap(
      await db()
        .from('stock_receipts')
        .upsert(
          { variant_id: variantId, client_key: `old-stock-${units[0]!.id}`, source: 'สต๊อกเดิม', created_by: actorId },
          { onConflict: 'client_key' },
        )
        .select('id')
        .single(),
    ) as { id: string };

    let changed = 0;
    for (const [i, u] of units.entries()) {
      const raw = decryptSecret(u.secret_ciphertext, key);
      const text = u.structured_delivery ? storedDelivery.parse(JSON.parse(raw)).text : raw;
      const form = {
        values: { old_text: text, expires_at: u.account_expires_at ? thaiInput(u.account_expires_at) : '' },
        slots: [],
        pins: {},
      };
      const { units: built, expiresAt } = buildUnits(OLD_FIELDS, form);
      const set = unwrap(
        await db()
          .from('stock_sets')
          .upsert(
            {
              receipt_id: receipt.id,
              variant_id: variantId,
              client_key: `old-stock-${u.id}`,
              form_no: i + 1,
              fields: OLD_FIELDS,
              data_ciphertext: encryptSecret(JSON.stringify(form), key),
              expires_at: expiresAt?.toISOString() ?? null,
              created_by: actorId,
              // คงวันที่ลงเดิม → ขายก่อนของใหม่ที่หมดอายุวันเดียวกัน
              created_at: u.created_at,
            },
            { onConflict: 'client_key' },
          )
          .select('id')
          .single(),
      ) as { id: string };
      const done = unwrap(
        await db()
          .from('inventory')
          .update({
            set_id: set.id,
            structured_delivery: true,
            secret_ciphertext: encryptSecret(JSON.stringify(built[0]!.payload), key),
          })
          .eq('id', u.id)
          .eq('status', 'available') // เพิ่งมีคนซื้อไประหว่างย้าย = ปล่อยไว้ตามเดิม
          .is('set_id', null)
          .select('id'),
      ) as { id: string }[];
      changed += done.length;
    }
    moved += changed;
    if (!changed) break;
  }
  if (moved) logger.info('premium.old_stock_moved', { actor: actorId, variant: variantId, moved });
  return moved;
}
