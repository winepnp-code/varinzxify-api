/**
 * ตัวเชื่อม wePAY (https://www.wepay.in.th) — ใช้ฝั่งเซิร์ฟเวอร์เท่านั้น
 *
 * เอกสาร wePAY API (POST x-www-form-urlencoded):
 *   client_api.json.php  type=balance_inquiry  → ยอดเงินคงเหลือในบัญชี wePAY ของร้าน
 *   client_api.json.php  type=gtopup|mtopup|cashcard|billpay + pay_to_* → สั่งเติมเกม/เติมมือถือ/ซื้อบัตร/จ่ายบิล
 *                        (จ่ายบิลส่ง pay_to_ref2/pay_to_ref3 เพิ่ม — ชื่อช่องเดาตามแบบ pay_to_ref1 ยังไม่มีเอกสารยืนยัน
 *                         แก้ที่ BILL_REF_FIELDS จุดเดียว · ต้องลองจ่ายจริง 1 รายการก่อนเปิดขาย)
 *                        (ตอบรับทันที + total_amount = ยอดที่ wePAY ตัดจริงหลังส่วนลด · ผลจริงตามมาทาง resp_url 1–5 นาที)
 *   client_api.json.php  type + pay_to_company + payee_info=true → ส่วนลด %, ยอดต่ำสุด/สูงสุด ของค่ายนั้น
 *   client_api.json.php  type=get_output        → ถามผลย้อนหลังด้วย transaction_id (ใช้ยืนยัน webhook)
 *   comp_export.php?json                         → รายชื่อเกม/ค่ายมือถือ/บัตร + แพ็กเกจ (สาธารณะ)
 *
 * รหัสผ่าน wePAY มาจาก wepay.credentials.ts (ตั้งในหลังบ้านแบบล็อก หรือ env) ห้ามส่งไปหน้าเว็บ
 * ผู้ใช้: game-provider.ts (คิวส่งของ), wepay.callback.ts (webhook), game-topup.service.ts (หลังบ้าน)
 */
import { logger } from '../../common/logger/logger';

import { wepayCredentials } from './wepay.credentials';
import { wepayFetch } from './wepay.http';

const TIMEOUT_MS = 20_000;

const base = () =>
  (process.env.WEPAY_API_URL || 'https://www.wepay.in.th').replace(/\/$/, '');

/** ตั้งค่าครบพอจะใช้จริงไหม (หลังบ้าน /admin/game-topup หรือ env) */
export async function wepayConfigured() {
  return (await wepayCredentials()) !== null;
}

/** URL สาธารณะของ API (wePAY ต้องเรียกเข้ามาได้ — localhost ใช้จริงไม่ได้) */
export function publicApiUrl() {
  return (
    process.env.NEXT_PUBLIC_API_URL ||
    process.env.API_URL ||
    'http://localhost:3001'
  ).replace(/\/$/, '');
}

/** URL ที่ wePAY เรียกกลับมาแจ้งผล (มีรหัสลับใน query กันคนอื่นปลอมผล) */
export function wepayCallbackUrl(secret: string) {
  return `${publicApiUrl()}/api/webhooks/wepay?key=${encodeURIComponent(secret)}`;
}

async function creds() {
  const c = await wepayCredentials();
  if (!c) throw new Error('ยังไม่ได้ตั้งค่าการเชื่อมต่อ wePAY');
  return c;
}

async function post(path: string, params: Record<string, string>) {
  const c = await creds();
  // ผ่าน proxy IP คงที่ถ้าตั้ง WEPAY_PROXY_URL (wepay.http.ts)
  const res = await wepayFetch(`${base()}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: c.username,
      password: c.password,
      ...params,
    }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`wepay_http_${res.status}`);
  return text;
}

async function postJson(params: Record<string, string>) {
  const text = await post('client_api.json.php', params);
  try {
    return JSON.parse(text) as Record<string, unknown> & { code?: string };
  } catch {
    throw new Error('wepay_bad_json');
  }
}

// ---------------------------------------------------------------------
// ความหมายรหัสตอบกลับ (เอกสารหัวข้อ 10) → ระบบควรทำอะไรต่อ
// ---------------------------------------------------------------------
export type PayDecision =
  | 'accepted' // รับรายการแล้ว รอผล
  | 'duplicate' // dest_ref นี้เคยส่งแล้ว (ส่งซ้ำ) → รอผลจากรายการเดิม ไม่ตัดเงินซ้ำ
  | 'retry' // ระบบ wePAY ขัดข้องชั่วคราว → ลองใหม่
  | 'review' // ตั้งค่าร้านผิด/ยอดเงิน wePAY ไม่พอ → ทีมงานแก้แล้วกดลองใหม่
  | 'reject'; // ข้อมูลรายการผิดแน่นอน (UID/ยอด/เกม) wePAY ไม่ได้ตัดเงิน → คืนเงินลูกค้า

export const WEPAY_CODES: Record<string, string> = {
  '00000': 'รายการสำเร็จ',
  '10001': 'wePAY ขัดข้อง (ฐานข้อมูล)',
  '10002': 'wePAY ขัดข้อง (รายการไม่สมบูรณ์)',
  '10003': 'wePAY ขัดข้อง (เรียกถี่เกินไป)',
  '10004': 'wePAY ขัดข้อง (สร้างรายการไม่ได้)',
  '20001': 'ชื่อผู้ใช้หรือรหัสผ่าน wePAY ไม่ถูกต้อง',
  '20003': 'ชื่อผู้ใช้หรือรหัสผ่าน wePAY ไม่ถูกต้อง',
  '20004': 'บัญชี wePAY นี้ยังไม่เปิดใช้ API',
  '20005': 'IP ของเซิร์ฟเวอร์ยังไม่ได้รับอนุญาตใน wePAY',
  '30001': 'ไม่พบเกม/บริการที่ระบุ',
  '30002': 'Transaction ID ไม่ถูกต้อง',
  '30003': 'ไม่พบ Transaction ID',
  '30004': 'รายการกำลังดำเนินการ',
  '30005': 'Callback URL ไม่ถูกต้อง',
  '30006': 'เลขอ้างอิง (dest_ref) ไม่ถูกต้อง',
  '30007': 'ยอดเงิน/แพ็กเกจไม่ถูกต้อง',
  '30008': 'ระบุเกม/บริการไม่ถูกต้อง',
  '30009': 'UID ผู้เล่นไม่ถูกต้อง',
  '30010': 'Ref.2 ไม่ถูกต้อง',
  '30011': 'Ref.3 ไม่ถูกต้อง',
  '30012': 'Ref.4 ไม่ถูกต้อง',
  '30013': 'บาร์โค้ดไม่ถูกต้อง',
  '30016': 'เลขอ้างอิงซ้ำ (เคยส่งรายการนี้แล้ว)',
  '30017': 'เลือกบริการไม่ตรงกับข้อมูล',
  '30018': 'ยอดไม่ถูกต้อง',
  '30019': 'ยอดเงินในบัญชี wePAY ไม่พอ',
  '30020': 'ไม่อนุญาตให้ชำระให้บริการนี้',
};

export function wepayMessage(code: string | undefined) {
  return WEPAY_CODES[code ?? ''] ?? `wePAY ตอบรหัส ${code ?? '-'}`;
}

export function payDecision(code: string | undefined): PayDecision {
  if (code === '00000') return 'accepted';
  if (code === '30016') return 'duplicate';
  if (!code || code.startsWith('100')) return 'retry';
  if (
    code.startsWith('200') ||
    ['30005', '30006', '30019', '30020'].includes(code)
  )
    return 'review';
  return 'reject';
}

// ---------------------------------------------------------------------
// เรียก API
// ---------------------------------------------------------------------
export const wepay = {
  /** ยอดเงินคงเหลือในบัญชี wePAY ของร้าน (บาท) */
  async balance() {
    const r = await postJson({ type: 'balance_inquiry' });
    if (r.code !== '00000') throw new Error(wepayMessage(r.code));
    return {
      ledger: Number(r.ledger_balance ?? 0),
      available: Number(r.available_balance ?? 0),
    };
  },

  /** สั่งเติมเกม — ตอบทันทีว่ารับรายการไหม ผลจริงมาทาง webhook */
  async pay(args: {
    destRef: string;
    type: string;
    company: string;
    amount: string;
    ref1: string;
    /** จ่ายบิลเท่านั้น: เลขอ้างอิงที่ 2/3 (ว่าง = ไม่ส่ง) */
    ref2?: string | null;
    ref3?: string | null;
  }) {
    const r = await postJson({
      type: args.type,
      resp_url: wepayCallbackUrl((await creds()).callbackSecret),
      dest_ref: args.destRef,
      pay_to_amount: args.amount,
      pay_to_company: args.company,
      pay_to_ref1: args.ref1,
      ...(args.ref2 ? { [BILL_REF_FIELDS.ref2]: args.ref2 } : {}),
      ...(args.ref3 ? { [BILL_REF_FIELDS.ref3]: args.ref3 } : {}),
    });
    const total = Number(r.total_amount);
    return {
      code: r.code,
      decision: payDecision(r.code),
      transactionId:
        r.transaction_id === undefined ? null : String(r.transaction_id),
      // ยอดที่ wePAY ตัดจริง (บาท) → ใช้เรียนรู้ส่วนลด/บันทึกทุนจริง (topup-pricing.ts learnRate)
      totalAmount: Number.isFinite(total) && total > 0 ? total : null,
      message: wepayMessage(r.code),
    };
  },

  /** ข้อมูลค่าย: ส่วนลด % + ยอดต่ำสุด/สูงสุด + ยอดที่กำหนด (เอกสาร wePAY หัวข้อ 2) */
  async payeeInfo(type: string, company: string) {
    const r = await postJson({
      type,
      pay_to_company: company,
      payee_info: 'true',
    });
    if (r.code !== '00000') throw new Error(wepayMessage(r.code));
    const num = (v: unknown) =>
      v === undefined || v === null || v === '' ? null : Number(v);
    return {
      discount_percent: Number(r.discount ?? 0) || 0,
      sof_min: num(r.sof_min),
      sof_max: num(r.sof_max),
      defined_amounts: Array.isArray(r.sof_defined_amounts)
        ? (r.sof_defined_amounts as unknown[]).map(Number)
        : null,
    };
  },

  /** ถามผลรายการด้วย transaction_id → null = ยังไม่มีผล */
  async output(transactionId: string) {
    const r = await postJson({
      type: 'get_output',
      transaction_id: transactionId,
    });
    if (r.code !== '00000' || typeof r.output !== 'string') return null;
    return parseResult(new URLSearchParams(r.output));
  },

  /**
   * รายชื่อเกม/ค่ายมือถือ/บัตรของประเภทนี้ (ข้อมูลสาธารณะ) — เก็บไว้ 10 นาที (ซิงก์ราคาจะล้างแคชเอง)
   * gtopup = เติมเกม · mtopup = เติมเงินมือถือ (+ *-AOP แพ็กเสริม) · cashcard = บัตรเงินสด/บัตรเกม
   */
  async catalog(type: CatalogType = 'gtopup'): Promise<WepayGame[]> {
    if (!catalogCache || catalogCache.at <= Date.now() - 600_000) {
      const res = await wepayFetch(`${base()}/comp_export.php?json`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`wepay_http_${res.status}`);
      const json = (await res.json()) as {
        data?: Partial<Record<CatalogType, RawGame[]>>;
      };
      catalogCache = {
        at: Date.now(),
        data: {
          gtopup: (json.data?.gtopup ?? []).map((g) => toGame(g, 'gtopup')),
          mtopup: (json.data?.mtopup ?? []).map((g) => toGame(g, 'mtopup')),
          cashcard: (json.data?.cashcard ?? []).map((g) =>
            toGame(g, 'cashcard'),
          ),
          // จ่ายบิล: เฉพาะรายชื่อที่เจ้าของร้านเลือก และไม่บังคับบาร์โค้ด
          billpay: (json.data?.billpay ?? [])
            .filter((g) => BILL_ALLOWED.has(g.company_id) && !g.barcode_only)
            .map((g) => toGame(g, 'billpay')),
        },
      };
    }
    return catalogCache.data[type];
  },
};

export type CatalogType = 'gtopup' | 'mtopup' | 'cashcard' | 'billpay';

/**
 * บิลที่เปิดให้จ่าย (เจ้าของร้านเลือก 2026-12-20): ไฟฟ้า · ประปา · เน็ตบ้าน · มือถือรายเดือน · ทีวี · บัตรทางด่วน
 * ไม่เปิด: บัตรเครดิต/สินเชื่อ/ลีสซิ่ง/ประกัน/ภาษี/ตัวแทนเติมเงิน
 *   (ถ้ามีคนเติมกระเป๋าด้วยเงินโกงแล้วเอาไปจ่ายหนี้ตัวเอง ร้านรับเคราะห์)
 * ประปา (MWA/PWA) ตอนนี้ wePAY บังคับบาร์โค้ด → catalog กรองออกเอง จะโผล่เมื่อ wePAY เลิกบังคับ
 */
export const BILL_ALLOWED = new Set([
  'MEA', 'PEA', // ไฟฟ้า
  'MWA', 'PWA', // ประปา
  'TRMV', 'DTAC', 'TCG', // มือถือรายเดือน / รวมบิลกลุ่มทรู
  'TI', 'TIC', 'AISFIBRE', 'TOT', 'CAT', 'TTTI', 'CSLOXINFO', // เน็ตบ้าน/โทรศัพท์บ้าน
  'DSTV', 'GMMZ', // ทีวี
  'EXAT', 'MPASS', // บัตรทางด่วน
]);

/** ชื่อช่องเลขอ้างอิงที่ 2/3 ที่ส่งให้ wePAY (เดาตามแบบ pay_to_ref1 — ถ้า wePAY แจ้งชื่ออื่น แก้ที่นี่ที่เดียว) */
export const BILL_REF_FIELDS = { ref2: 'pay_to_ref2', ref3: 'pay_to_ref3' } as const;
let catalogCache:
  { at: number; data: Record<CatalogType, WepayGame[]> } | undefined;
/** ใช้ในเทสต์ */
export function clearWepayCatalogCache() {
  catalogCache = undefined;
}

// ---------------------------------------------------------------------
// ผลรายการ (ทั้งจาก webhook และ get_output มีรูปแบบเดียวกัน)
// status 2 = สำเร็จ · 4 = ล้มเหลว (wePAY คืนเงินเข้าบัญชีร้านแล้ว)
// ---------------------------------------------------------------------
export function parseResult(form: URLSearchParams) {
  const status = form.get('status');
  return {
    destRef: form.get('dest_ref') ?? '',
    transactionId: form.get('transaction_id') ?? '',
    status:
      status === '2'
        ? ('succeeded' as const)
        : status === '4'
          ? ('failed' as const)
          : null,
    sms: (form.get('sms') ?? '').slice(0, 500),
    operatorRef: form.get('operator_trxnsid') ?? '',
  };
}

// ---------------------------------------------------------------------
// รายชื่อเกม
// ---------------------------------------------------------------------
type RawGame = {
  company_id: string;
  company_name: string;
  minimum_amount?: number | string;
  maximum_amount?: number | string;
  denomination?: {
    price: number;
    description?: string | null;
    product_availability?: boolean;
  }[];
  gameservers?: { value: string; name: string }[];
  refs_format?: { ref1?: string };
  // จ่ายบิล
  fee?: number | string;
  barcode_only?: boolean;
  refs?: { key: string; name: string | null }[];
  additional_info?: string | null;
};

/** ข้อมูลบิล (เก็บใน game_topup_games.bill → place_order ใช้ตรวจยอด, หน้าร้านใช้สร้างช่องกรอก) */
export type BillMeta = {
  /** ช่องที่ต้องกรอก ตามลำดับ ref1, ref2, ref3 */
  refs: { key: 'ref1' | 'ref2' | 'ref3'; name: string }[];
  min: number;
  max: number;
  /** ค่าธรรมเนียมที่ wePAY เก็บต่อรายการ (บาท) */
  fee: number;
  info: string;
};

export type WepayGame = {
  type: CatalogType;
  company_id: string;
  name: string;
  /** เติมมือถือ: ยอดต่ำสุด/สูงสุดที่ค่ายรับ (บาท) */
  min_amount: number | null;
  max_amount: number | null;
  servers: { value: string; name: string }[];
  uid_pattern: string | null;
  packages: { price: number; label: string; available: boolean }[];
  /** จ่ายบิลเท่านั้น (ประเภทอื่น = null) */
  bill: BillMeta | null;
};

/** คำอธิบายแพ็กเกจจาก wePAY เป็น HTML → ตัดแท็กเหลือข้อความสั้น */
export function plainText(html: string | null | undefined) {
  return (html ?? '')
    .replace(/<\/(div|small|b)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** เบอร์มือถือไทย 10 หลัก (pay_to_ref1 ของ mtopup) */
export const PHONE_PATTERN = '/^0[0-9]{9}$/';

function toGame(g: RawGame, type: CatalogType): WepayGame {
  const n = (v: unknown) =>
    v === undefined || v === null || v === '' ? null : Number(v);
  return {
    type,
    company_id: g.company_id,
    name: g.company_name,
    min_amount: n(g.minimum_amount),
    max_amount: n(g.maximum_amount),
    servers: (g.gameservers ?? []).map((s) => ({
      value: String(s.value),
      name: String(s.name),
    })),
    // มือถือ = เบอร์ 10 หลัก · บัตร = ไม่ต้องกรอก (ส่ง 0000000000) · เกม = ตามที่ wePAY กำหนด
    uid_pattern:
      type === 'mtopup'
        ? PHONE_PATTERN
        : type === 'cashcard' || type === 'billpay'
          ? null
          : (g.refs_format?.ref1 ?? null),
    // จ่ายบิล: แพ็กเกจเดียว "ชำระตามยอดบิล" (sku ลงท้าย .0) · ราคาขายคิดจากค่าธรรมเนียม (billPackagePrice)
    packages:
      type === 'billpay'
        ? [{ price: 0, label: 'ชำระตามยอดบิล', available: true }]
        : (g.denomination ?? []).map((d) => ({
            price: Number(d.price),
            label: plainText(d.description) || `${d.price} บาท`,
            available: d.product_availability !== false,
          })),
    bill: type === 'billpay' ? billMeta(g) : null,
  };
}

/** ข้อมูลบิลจาก comp_export → ช่องกรอก + ยอดต่ำสุด/สูงสุด + ค่าธรรมเนียม */
function billMeta(g: RawGame): BillMeta {
  return {
    refs: (g.refs ?? [])
      .filter((r) => ['ref1', 'ref2', 'ref3'].includes(r.key) && r.name)
      .map((r) => ({
        key: r.key as 'ref1' | 'ref2' | 'ref3',
        name: String(r.name).trim(),
      })),
    min: Number(g.minimum_amount ?? 0) || 0,
    max: Number(g.maximum_amount ?? 0) || 0,
    fee: Number(g.fee ?? 0) || 0,
    info: plainText(g.additional_info).slice(0, 500),
  };
}

/**
 * แปลง regex แบบ PHP ของ wePAY ("/^\d{5,20}$/i") เป็น RegExp ของ JS
 * แปลงไม่ได้ = null (ไม่ตรวจที่เรา ให้ wePAY ตรวจเอง) — ไม่ทำให้ขายไม่ได้
 */
export function uidRegex(pattern: string | null | undefined): RegExp | null {
  if (!pattern) return null;
  const m = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (!m) return null;
  const flags = [...new Set(`${m[2] ?? ''}u`.replace(/[^imsu]/g, ''))].join('');
  try {
    return new RegExp(
      (m[1] ?? '').replace(
        /\\x\{([0-9A-Fa-f]+)\}/g,
        (_, h: string) => `\\u{${h}}`,
      ),
      flags,
    );
  } catch {
    logger.warn('wepay.bad_uid_pattern', { pattern: pattern.slice(0, 80) });
    return null;
  }
}

/** UID + เซิร์ฟเวอร์ → ค่า pay_to_ref1 ที่ wePAY ต้องการ ("UID เซิร์ฟเวอร์" คั่นด้วยช่องว่าง) */
export function ref1Of(uid: string, server: string | null | undefined) {
  const s = (server ?? '').trim();
  return s ? `${uid.trim()} ${s}` : uid.trim();
}

/** เกมนี้ต้องกรอกเซิร์ฟเวอร์/โซนไหม (มีรายชื่อ หรือรูปแบบ UID มีช่องว่าง) */
export function needsServer(game: Pick<WepayGame, 'servers' | 'uid_pattern'>) {
  return game.servers.length > 0 || /\s|\\s| /.test(game.uid_pattern ?? '');
}
