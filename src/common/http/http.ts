import { z } from 'zod';

import { logger } from '../logger/logger';

/**
 * มาตรฐานเดียวกันทุก API (สเปกข้อ 16):
 * - สำเร็จ:   { "data": ..., "meta"?: { page, pageSize, total, totalPages } }
 * - ผิดพลาด: { "error": { "code": "snake_case", "message": "ภาษาคน", "details"?: ... } }
 * - Status: 200 อ่าน/แก้, 201 สร้าง, 400 รูปแบบผิด, 401 ไม่ได้ล็อกอิน, 403 ไม่มีสิทธิ์,
 *           404 ไม่พบ, 409 ขัดแย้ง (เช่นของหมด), 422 ผ่านรูปแบบแต่ผิดเงื่อนไข, 429 เรียกถี่เกิน, 500 ระบบ
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  badRequest: (message = 'ข้อมูลไม่ถูกต้อง', details?: unknown) =>
    new AppError(400, 'bad_request', message, details),
  unauthorized: () => new AppError(401, 'unauthorized', 'กรุณาเข้าสู่ระบบ'),
  forbidden: () => new AppError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้'),
  featureOff: () =>
    new AppError(403, 'feature_disabled', 'ระบบนี้ปิดใช้งานอยู่ในขณะนี้'),
  banned: () => new AppError(403, 'banned', 'บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อร้าน'),
  notFound: (what = 'รายการ') => new AppError(404, 'not_found', `ไม่พบ${what}`),
  conflict: (code: string, message: string) => new AppError(409, code, message),
  unprocessable: (code: string, message: string) =>
    new AppError(422, code, message),
  tooMany: (retryAfter: number) =>
    new AppError(429, 'rate_limited', 'เรียกใช้งานถี่เกินไป กรุณาลองใหม่', {
      retryAfter,
    }),
};

/** แปลง error จากฐานข้อมูล (raise exception '<code>:...') เป็นข้อความที่ลูกค้าอ่านเข้าใจ — ไม่เปิดเผยรายละเอียดระบบ */
const DB_ERRORS: Record<string, [number, string]> = {
  out_of_stock: [409, 'สินค้าบางรายการหมดแล้ว กรุณาปรับตะกร้า'],
  variant_unavailable: [409, 'มีแพ็กเกจที่ปิดขายแล้วในตะกร้า'],
  player_uid_required: [422, 'กรุณากรอก UID ผู้เล่น'],
  player_server_required: [422, 'กรุณากรอกเซิร์ฟเวอร์ผู้เล่น'],
  delivery_login_required: [401, 'กรุณาเข้าสู่ระบบก่อนซื้อแพ็กเกจนี้'],
  provider_unavailable: [
    422,
    'ช่องทางเติมเกมยังไม่พร้อมใช้งาน ระบบทดสอบใช้ชำระด้วยกระเป๋าเงินในเครื่องเท่านั้น',
  ],
  provider_quantity: [422, 'รายการเติมเกมสั่งได้ 1 หน่วยต่อ UID และเซิร์ฟเวอร์'],
  delivery_mode_in_use: [
    409,
    'ยังมีคำสั่งซื้อรอส่งมอบ กรุณาจัดการให้เสร็จก่อนเปลี่ยนวิธีส่งมอบ',
  ],
  quantity_invalid: [422, 'จำนวนไม่ถูกต้อง'],
  cart_invalid: [422, 'ตะกร้าว่างหรือมีสินค้ามากเกินไป'],
  amount_too_low: [422, 'ยอดชำระขั้นต่ำ 20 บาท'],
  renewal_invalid: [422, 'ไม่สามารถต่ออายุแพ็กเกจนี้ได้'],
  // อัปเกรดสิทธิ์ฟอนต์ (font_upgrade_price ใน migration 20270110000000_font_license_upgrade.sql)
  font_upgrade_invalid: [422, 'อัปเกรดใบอนุญาตนี้ไม่ได้ (ใบต้องเป็นของคุณ ยังใช้งานได้ และเป็นฟอนต์เดียวกัน)'],
  font_upgrade_lower: [422, 'เลือกได้เฉพาะประเภทสิทธิ์ที่สูงกว่าเดิม'],
  coupon_invalid: [422, 'ไม่พบคูปองนี้'],
  // มีแต่สินค้า wePAY (migration 20270121000000_coupon_skip_wepay.sql)
  coupon_not_applicable: [422, 'คูปองใช้กับเติมเกม เติมเงินมือถือ บัตร และจ่ายบิลไม่ได้'],
  coupon_expired: [422, 'คูปองหมดอายุแล้ว'],
  coupon_min_spend: [422, 'ยอดซื้อยังไม่ถึงขั้นต่ำของคูปอง'],
  coupon_used_up: [422, 'คูปองถูกใช้ครบแล้ว'],
  coupon_already_used: [422, 'คุณใช้คูปองนี้ไปแล้ว'],
  coupon_vip_only: [422, 'คูปองนี้สำหรับสมาชิก VIP'],
  coupon_login_required: [422, 'กรุณาเข้าสู่ระบบเพื่อใช้คูปองนี้'],
  plan_invalid: [422, 'ไม่พบแพ็กเกจสมาชิกนี้'],
  reward_not_found: [404, 'ไม่พบของรางวัล'],
  amount_mismatch: [409, 'ยอดชำระไม่ตรงกับคำสั่งซื้อ'],
  insufficient_credit: [409, 'เครดิตร้านค้าไม่พอ'],
  insufficient_balance: [409, 'ยอดเงินในกระเป๋าไม่พอ กรุณาเติมเงิน'],
  topup_not_found: [404, 'ไม่พบรายการเติมเงิน'],
  user_not_found: [404, 'ไม่พบสมาชิก'],
  // ตั้งยอดเงินใหม่จากหลังบ้าน (migrations/20261231000000_wallet_set.sql → wallet_set)
  balance_changed: [
    409,
    'ยอดเงินของลูกค้าเปลี่ยนไประหว่างแก้ไข กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง',
  ],
  no_change: [422, 'ยอดเงินใหม่เท่ากับยอดเดิม ไม่มีอะไรเปลี่ยน'],
  negative_balance: [422, 'ยอดเงินติดลบไม่ได้'],
  bad_reason: [422, 'คืนเครดิตใช้ได้เฉพาะตอนเพิ่มยอดเงิน'],
  forbidden: [403, 'ไม่มีสิทธิ์ทำรายการนี้'],
  order_not_found: [404, 'ไม่พบคำสั่งซื้อ'],
  line_sticker_unavailable: [409, 'สติกเกอร์นี้ยังซื้อไม่ได้ กรุณาตรวจสอบรายการและราคาอีกครั้ง'],
  line_sticker_price_changed: [409, 'ราคาสติกเกอร์เปลี่ยน กรุณาตรวจราคาก่อนยืนยันอีกครั้ง'],
  invoice_not_paid: [422, 'ขอใบกำกับภาษีได้หลังชำระเงินสำเร็จ'],
  invoice_disabled: [422, 'ร้านยังไม่เปิดให้ขอใบกำกับภาษีออนไลน์ กรุณาติดต่อร้าน'],
  invoice_window_closed: [422, 'เลยระยะเวลาขอใบกำกับภาษีแล้ว กรุณาติดต่อร้าน'],
  invoice_tax_id_invalid: [422, 'เลขประจำตัวผู้เสียภาษีไม่ถูกต้อง'],
  invoice_seller_incomplete: [422, 'ร้านยังตั้งค่าข้อมูลผู้ขายไม่ครบ กรุณาติดต่อร้าน'],
  invoice_seller_tax_id_invalid: [422, 'ข้อมูลเลขประจำตัวผู้เสียภาษีของร้านไม่ถูกต้อง กรุณาติดต่อร้าน'],
  // ขอใบกำกับจากการเติมเงิน (migrations/20261215000000_tax_requests.sql → approve_tax_request)
  tax_request_not_found: [404, 'ไม่พบคำขอใบกำกับภาษี'],
  tax_request_not_pending: [409, 'คำขอนี้ถูกตรวจไปแล้ว'],
  tax_topup_invalid: [422, 'รายการเติมเงินนี้ยังไม่ผ่านการอนุมัติ'],
  tax_amount_too_low: [422, 'ยอดเติมเงินต่ำกว่าขั้นต่ำที่ขอใบกำกับภาษีได้'],
  // ยกเลิกใบกำกับที่ออกแล้ว (migrations/20261224000100_tax_invoice_void.sql → void_tax_invoice)
  tax_request_not_voidable: [
    409,
    'คำขอนี้ไม่มีใบกำกับที่ยกเลิกได้ (ยังไม่อนุมัติ หรือยกเลิกไปแล้ว)',
  ],
  tax_void_reason_required: [422, 'กรุณาระบุเหตุผลการยกเลิก (อย่างน้อย 3 ตัวอักษร)'],
  // ล็อกการเชื่อมต่อผู้ให้บริการ (migrations/20261217000000_provider_credentials.sql → provider_credentials_guard)
  provider_locked: [409, 'การเชื่อมต่อถูกล็อกอยู่ ต้องปลดล็อกก่อนแก้ไข'],
  // กล่องอีเมลรับรหัส (migrations/20261218000000_mail_codes.sql → mail_inbox_guard)
  mail_inbox_locked: [409, 'กล่องอีเมลถูกล็อกอยู่ ต้องปลดล็อกก่อนแก้ไข'],
  // ซื้อทันที แอปพรีเมียม (migrations/20261220000100_premium_stock.sql → buy_now)
  not_instant: [422, 'แพ็กเกจนี้ไม่ได้ขายแบบซื้อทันที'],
  idempotency_required: [400, 'คำขอไม่สมบูรณ์ กรุณากดซื้อใหม่'],
  login_required: [401, 'กรุณาเข้าสู่ระบบก่อนซื้อ'],
  payment_failed: [409, 'ชำระเงินไม่สำเร็จ ยังไม่มีการหักเงิน'],
  delivery_failed: [409, 'ส่งมอบสินค้าไม่สำเร็จ ยังไม่มีการหักเงิน'],
  receipt_mismatch: [409, 'รอบรับเข้านี้เป็นของแพ็กเกจอื่น'],
  // แจ้งเคลมแอปพรีเมียม (premium_claim_unit)
  unit_not_found: [404, 'ไม่พบรายการ'],
  claim_exists: [409, 'รายการนี้แจ้งเคลมไว้แล้ว รอทีมงานตรวจสอบ'],
  claim_closed: [422, 'พ้นระยะแจ้งเคลมของรายการนี้แล้ว'],
  claim_limit: [409, 'รายการนี้ได้รับชิ้นทดแทนครบตามสิทธิ์แล้ว'],
  // แอดมินตรวจเคลม (premium_replace_claim / premium_reject_claim)
  claim_not_found: [404, 'ไม่พบรายการเคลม'],
  claim_not_pending: [409, 'เคลมนี้ตรวจไปแล้ว'],
  no_replacement: [409, 'ไม่มีจอว่างสำหรับเปลี่ยน กรุณาเติมสต๊อกหรือเลือกจอเอง'],
  premium_buy_now_only: [422, 'แพ็กเกจนี้ซื้อได้ด้วยปุ่ม "ซื้อทันที" ที่หน้าสินค้าเท่านั้น'],
  // แอปพรีเมียม ระยะ 3 (migrations/20261223000100_premium_phase3.sql)
  renew_unavailable: [422, 'รายการนี้ต่ออายุไม่ได้ กดซื้อซ้ำแทนได้'],
  renew_set_ends: [422, 'บัญชีของจอนี้ใช้ได้ไม่ถึงวันใหม่ กรุณากดซื้อซ้ำแทน'],
  payment_method_invalid: [422, 'ช่องทางชำระเงินไม่รองรับ'],
  item_not_found: [404, 'ไม่พบรายการ'],
  refund_not_allowed: [409, 'คืนเงินได้เฉพาะรายการที่ยังไม่ได้ส่งของ'],
  refund_needs_account: [422, 'คำสั่งซื้อนี้ไม่มีบัญชีสมาชิก คืนเป็นยอดเงินไม่ได้'],
  provider_incomplete: [502, 'ผู้ให้บริการส่งข้อมูลมาไม่ครบ'],
  // หมวดหมู่แบบต้นไม้ (migrations/20270106000000_category_tree.sql)
  category_not_found: [404, 'ไม่พบหมวดหมู่'],
  category_cycle: [422, 'ย้ายหมวดเข้าไปอยู่ใต้หมวดย่อยของตัวเองไม่ได้'],
  category_too_deep: [422, 'หมวดหมู่ซ้อนกันได้ไม่เกิน 3 ชั้น'],
  category_parent_has_products: [
    409,
    'หมวดปลายทางมีสินค้าอยู่ ย้ายสินค้าออกก่อน แล้วจึงใส่หมวดย่อยได้',
  ],
  category_has_children: [
    422,
    'หมวดนี้มีหมวดย่อย ให้เลือกหมวดย่อยที่อยู่ด้านในแทน',
  ],
  category_mixed_groups: [422, 'จัดลำดับได้ทีละกลุ่ม (หมวดแม่เดียวกัน)'],
};

export function fromDbError(
  err: { message?: string; code?: string } | null,
): AppError | null {
  if (!err?.message) return null;
  const key = err.message.split(':')[0]!.trim();
  if (
    key ===
      'new row for relation "profiles" violates check constraint "profiles_stars_check"' ||
    err.message.includes('profiles_stars_check')
  ) {
    return new AppError(409, 'insufficient_stars', 'ดาวสะสมไม่พอ');
  }
  if (
    err.message.includes('product_variants_stock_counter_check') ||
    err.message.includes('rewards_stock_check')
  ) {
    return new AppError(409, 'out_of_stock', 'สินค้าหมดแล้ว');
  }
  const mapped = DB_ERRORS[key];
  return mapped ? new AppError(mapped[0], key, mapped[1]) : null;
}

/** โยน AppError ที่เหมาะสมจากผลของ supabase-js */
export function unwrap<T>(
  result: { data: T | null; error: { message: string; code?: string } | null },
  what?: string,
): T {
  if (result.error) {
    // .single() แล้วไม่เจอแถว (PostgREST PGRST116) = ไม่พบ 404 ไม่ใช่ 500
    if (result.error.code === 'PGRST116') throw errors.notFound(what);
    throw (
      fromDbError(result.error) ??
      Object.assign(new Error(result.error.message), { cause: result.error })
    );
  }
  if (result.data === null) throw errors.notFound(what);
  return result.data;
}

export function json(data: unknown, init?: ResponseInit & { meta?: unknown }) {
  const { meta, ...rest } = init ?? {};
  return Response.json(meta ? { data, meta } : { data }, rest);
}

/** รหัส error ของ Postgres กลุ่ม 22xxx ที่เกิดจากค่าที่ผู้ใช้ส่งมา (invalid_text_representation, string too long, ...) */
const BAD_INPUT_CODES = new Set(['22P02', '22001', '22003', '22007', '22008', '22021', '22023', '22P05']);
function postgresCode(err: unknown): string | null {
  for (const e of [err, (err as { cause?: unknown } | null)?.cause]) {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

export function errorResponse(err: unknown): Response {
  if (err instanceof AppError) {
    const headers = new Headers();
    if (
      err.status === 429 &&
      typeof (err.details as { retryAfter?: number })?.retryAfter === 'number'
    ) {
      headers.set(
        'Retry-After',
        String((err.details as { retryAfter: number }).retryAfter),
      );
    }
    return Response.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details && err.status !== 429
            ? { details: err.details }
            : {}),
        },
      },
      { status: err.status, headers },
    );
  }
  if (err instanceof z.ZodError) {
    return Response.json(
      {
        error: {
          code: 'validation_failed',
          message: 'ข้อมูลไม่ถูกต้อง',
          details: z.flattenError(err).fieldErrors,
        },
      },
      { status: 400 },
    );
  }
  // ข้อมูลจากผู้ใช้รูปแบบผิดที่หลุดไปถึงฐานข้อมูล (เช่น id ไม่ใช่ uuid, ข้อความมี byte แปลก, ตัวเลขเกินช่วง) = 400 ไม่ใช่ 500
  const pgCode = postgresCode(err);
  if (pgCode && BAD_INPUT_CODES.has(pgCode))
    return Response.json(
      { error: { code: 'bad_request', message: 'ข้อมูลไม่ถูกต้อง' } },
      { status: 400 },
    );
  const id = crypto.randomUUID();
  logger.error('unhandled', { id, err });
  // ไม่ส่งรายละเอียดภายในกลับไปให้ผู้ใช้
  return Response.json(
    {
      error: {
        code: 'internal_error',
        message: 'ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง',
        details: { ref: id },
      },
    },
    { status: 500 },
  );
}

/* ---------- pagination ---------- */
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
});
export type Pagination = z.infer<typeof paginationSchema>;

export function rangeOf({ page, pageSize }: Pagination): [number, number] {
  const from = (page - 1) * pageSize;
  return [from, from + pageSize - 1];
}

export function pageMeta({ page, pageSize }: Pagination, total: number) {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}
