import { z } from 'zod';

/**
 * ชนิดช่องของแม่แบบฟอร์มแอปพรีเมียม (หน้าเว็บมีชื่อไทย/ไอคอนของตัวเองใน lib/premium.ts — ต้องตรงกัน)
 *   secret = ค่าความลับ แสดงเฉพาะเจ้าของออเดอร์/แอดมิน และไม่คัดลอกเมื่อ "คัดลอกฟอร์ม"
 */
export const FIELD_KINDS = {
  email: { label: 'อีเมล', secret: false, buyer: true },
  password: { label: 'รหัสผ่าน', secret: true, buyer: false },
  slot: { label: 'จอ/ที่', secret: false, buyer: false },
  pin: { label: 'PIN', secret: true, buyer: false },
  expires_at: { label: 'วันและเวลาหมดอายุ', secret: false, buyer: false },
  invite_link: { label: 'ลิงก์เชิญ', secret: true, buyer: false },
  link_expires_at: { label: 'วันหมดอายุลิงก์', secret: false, buyer: false },
  code: { label: 'โค้ดเปิดใช้งาน', secret: true, buyer: false },
  note: { label: 'หมายเหตุสำหรับลูกค้า', secret: false, buyer: true },
  text: { label: 'ข้อความ', secret: false, buyer: true },
} as const;
export type FieldKind = keyof typeof FIELD_KINDS;
export const FIELD_KIND_KEYS = Object.keys(FIELD_KINDS) as [
  FieldKind,
  ...FieldKind[],
];
export const isSecretKind = (k: string) =>
  FIELD_KINDS[k as FieldKind]?.secret ?? false;

/**
 * 1 ช่องของแม่แบบ
 *   audience: stock = แอดมินกรอกตอนเพิ่มสต๊อก · buyer = ลูกค้ากรอกก่อนซื้อ (เช่น อีเมลลูกค้าสำหรับเปิดสิทธิ์)
 *   deliver : ช่อง stock ที่ส่งให้ลูกค้าหลังซื้อ (ปิด = ใช้ในหลังบ้านเท่านั้น)
 *   per_slot: PIN แยกตามจอ
 */
export const templateField = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, 'คีย์ใช้ a-z 0-9 _'),
  kind: z.enum(FIELD_KIND_KEYS),
  label: z.string().trim().min(1).max(60),
  required: z.boolean().default(false),
  audience: z.enum(['stock', 'buyer']).default('stock'),
  deliver: z.boolean().default(true),
  per_slot: z.boolean().default(false),
});
export type TemplateField = z.infer<typeof templateField>;

export const formTemplateInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    fields: z.array(templateField).min(1).max(20),
  })
  .superRefine(({ fields }, ctx) => {
    const keys = new Set(fields.map((f) => f.key));
    if (keys.size !== fields.length)
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'คีย์ช่องซ้ำกัน' });
    for (const kind of ['slot', 'expires_at', 'link_expires_at'] as const)
      if (fields.filter((f) => f.kind === kind).length > 1)
        ctx.addIssue({
          code: 'custom',
          path: ['fields'],
          message: `มีช่อง "${FIELD_KINDS[kind].label}" ได้ช่องเดียว`,
        });
    fields.forEach((f, i) => {
      if (f.audience === 'buyer' && !FIELD_KINDS[f.kind].buyer)
        ctx.addIssue({
          code: 'custom',
          path: ['fields', i, 'audience'],
          message: `ช่อง "${f.label}" ให้ลูกค้ากรอกไม่ได้`,
        });
      if (f.per_slot && f.kind !== 'pin')
        ctx.addIssue({
          code: 'custom',
          path: ['fields', i, 'per_slot'],
          message: 'แยกตามจอได้เฉพาะช่อง PIN',
        });
    });
  });
export type FormTemplateInput = z.input<typeof formTemplateInput>;

/** PUT /admin/premium/variants/:id/setup — ผูกแพ็กเกจกับแม่แบบ + กฎ (เรียงตามลำดับที่ส่ง) */
export const variantSetupInput = z.object({
  form_template_id: z.uuid().nullable(),
  rule_set_ids: z.array(z.uuid()).max(20).default([]),
  expiry_mode: z.enum(['none', 'fixed', 'from_paid']).default('none'),
  claim_days: z.number().int().min(0).max(365).nullable().default(null),
  claim_replacement_limit: z.number().int().min(1).max(10).nullable().optional(),
  // ระยะ 3: ราคาตัวแทน (ว่าง = ใช้ราคาปลีก) + โควตาตัวแทนต่อวัน/เดือน (ว่าง = ไม่จำกัด)
  reseller_price_satang: z.number().int().min(0).max(100_000_000).nullable().optional(),
  reseller_quota: z.number().int().min(1).max(100_000).nullable().optional(),
  reseller_quota_period: z.enum(['day', 'month']).optional(),
  // ระยะ 3: ผูกผู้ให้บริการ (ว่าง = ส่งจากสต๊อกของร้าน) → premium.provider.ts
  provider_connector_id: z.uuid().nullable().optional(),
});

/** หมายเหตุ/กฎการใช้งานของฟอร์ม (คัดลอกจากคลังกฎ แล้วแก้ได้) → ลูกค้าเห็นหลังซื้อ แทนกฎของแพ็กเกจ */
const usageNote = z.string().trim().max(5000);
/** คีย์ของช่องหมายเหตุในข้อมูลที่ส่งให้ลูกค้า (premium.stock.ts → premium.service.ts delivery) */
export const USAGE_RULE_KEY = 'usage_rule';

const slotNo = z.number().int().min(1).max(10);
const clientKey = z.string().min(8).max(100);

/** 1 ฟอร์ม = 1 ชุด · slots ว่าง = "ไม่มีหมายเลขจอ" (สร้าง 1 หน่วย) */
export const stockFormInput = z
  .object({
    client_key: clientKey,
    values: z.record(z.string(), z.string().max(2000)).default({}),
    slots: z.array(slotNo).max(10).default([]),
    pins: z.record(z.string(), z.string().max(60)).default({}),
    note: usageNote.optional(),
  })
  .refine((f) => new Set(f.slots).size === f.slots.length, {
    message: 'เลือกจอซ้ำในฟอร์มเดียวกัน',
    path: ['slots'],
  });

/** POST /admin/premium/stock — เพิ่มสต๊อกหลายฟอร์มในรอบรับเข้าเดียว (dry_run = ดูสรุปก่อนบันทึก) */
export const stockSaveInput = z.object({
  variant_id: z.uuid(),
  /** แบบฟอร์มที่กรอกมา ใช้เฉพาะแพ็กเกจที่ยังไม่เคยเลือกแม่แบบ → ตั้งให้ตอนบันทึกครั้งแรก */
  form_template_id: z.uuid().optional(),
  dry_run: z.boolean().default(false),
  receipt: z.object({
    client_key: clientKey,
    received_at: z.iso.date().optional(),
    source: z.string().trim().max(120).optional(),
    cost_satang: z.number().int().min(0).max(1_000_000_000).default(0),
    note: z.string().trim().max(1000).optional(),
    customer_note: z.string().trim().max(1000).optional(),
  }),
  forms: z.array(stockFormInput).min(1).max(50),
  /** ยืนยันบันทึกแม้ซ้ำกับสต๊อกเดิม (ค่าเริ่มต้น = ปฏิเสธ duplicate_stock) */
  allow_duplicates: z.boolean().default(false),
});
export type StockSaveInput = z.input<typeof stockSaveInput>;

/** PUT /admin/premium/sets/:id — แก้ข้อมูลชุด (หน่วยที่ยังไม่ขาย) */
export const setUpdateInput = z.object({
  values: z.record(z.string(), z.string().max(2000)).default({}),
  pins: z.record(z.string(), z.string().max(60)).default({}),
  /** ไม่ส่ง = คงของเดิม · ส่งว่าง = ลบหมายเหตุ */
  note: usageNote.optional(),
});

/** POST /admin/premium/sets/:id/pause — พักขาย/เปิดขายทั้งชุด */
export const setPauseInput = z.object({
  paused: z.boolean(),
  note: z.string().trim().max(300).optional(),
});

/** POST /admin/premium/sets/:id/notify — แจ้งลูกค้าทุกคนที่ได้หน่วยจากชุดนี้ (แจ้งเตือนในเว็บ) */
export const setNotifyInput = z.object({
  title: z.string().trim().min(1).max(120),
  message: z.string().trim().min(1).max(1000),
});

/** POST /premium/units/:id/claim — ลูกค้าแจ้งว่าหน่วยที่ได้รับใช้งานไม่ได้ */
export const unitClaimInput = z.object({
  reason: z.string().trim().min(3, 'กรุณาบอกอาการสั้นๆ').max(1000),
});

/** POST /admin/premium/claims/:id/replace — แอดมินส่งหน่วยใหม่แทนหน่วยที่แจ้งเคลม (unit_id ว่าง = ระบบเลือกจอว่างให้) */
export const claimReplaceInput = z.object({
  unit_id: z.uuid().nullish(),
  note: z.string().trim().max(1000).optional(),
});

/** POST /admin/premium/claims/:id/reject — ไม่อนุมัติ (หน่วยเดิมกลับมาให้ลูกค้าใช้) */
export const claimRejectInput = z.object({
  note: z.string().trim().min(3, 'กรุณาบอกเหตุผล').max(1000),
});

/**
 * POST /admin/premium/units/bulk — อัปเดตสต๊อกหลายรายการ
 *   pause = ว่าง/ร่าง → พักขาย · resume = พักขาย → ว่าง (ข้อมูลไม่ครบ = ร่าง)
 *   reviewed = จอเดิมที่รอตรวจ (ไม่มีเคลมค้าง) → ว่าง ขายต่อได้ · void = ยกเลิกจอ (ไม่ขายอีก)
 *   (วันหมดอายุเป็นของทั้งชุด → แก้ที่ "แก้ข้อมูลชุด")
 */
export const BULK_ACTIONS = ['pause', 'resume', 'reviewed', 'void'] as const;
export const unitsBulkInput = z.object({
  ids: z.array(z.uuid()).min(1).max(500),
  action: z.enum(BULK_ACTIONS),
  note: z.string().trim().max(300).optional(),
});

/** POST /premium/buy — ซื้อทันทีด้วยยอดเงิน (idempotency_key ใหม่ต่อการตั้งใจซื้อ 1 ครั้ง) */
export const buyNowInput = z.object({
  variant_id: z.uuid(),
  quantity: z.number().int().min(1).max(10),
  inputs: z.record(z.string(), z.string().trim().max(300)).default({}),
  idempotency_key: z.string().min(8).max(100),
});

/** ระยะ 3: จ่ายตรง QR/บัตร (ไม่ใช้ยอดเงิน) — card_token จาก Omise.js หน้าเว็บ (ไม่มีเลขบัตรผ่าน API เรา) */
export const directBuyInput = buyNowInput.extend({
  method: z.enum(['promptpay', 'card']),
  card_token: z.string().regex(/^tokn_[\w]+$/).max(100).optional(),
});

/** ระยะ 3: ต่ออายุจอเดิมด้วยยอดเงิน */
export const renewInput = z.object({
  idempotency_key: z.string().min(8).max(100),
});

/** ระยะ 3: คืนเงินเป็นยอดเงินให้รายการที่ส่งไม่ได้ (หลังบ้าน) */
export const itemRefundInput = z.object({
  note: z.string().trim().max(300).optional(),
});

/** ค่าที่เข้ารหัสเก็บในแต่ละหน่วย (inventory.secret_ciphertext) — ใช้รูปแบบ version 1 เดิม + key/kind/slot */
export const premiumUnitPayload = z.object({
  version: z.literal(1),
  slot: z.number().nullable().optional(),
  fields: z.array(
    z.object({
      key: z.string().optional(),
      kind: z.string().optional(),
      label: z.string(),
      value: z.string(),
    }),
  ),
  text: z.string(),
});
export type PremiumUnitPayload = z.infer<typeof premiumUnitPayload>;
