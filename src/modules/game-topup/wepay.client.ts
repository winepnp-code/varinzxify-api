/**
 * ตัวเชื่อม wePAY (https://www.wepay.in.th) — ใช้ฝั่งเซิร์ฟเวอร์เท่านั้น
 *
 * เอกสาร wePAY API (POST x-www-form-urlencoded):
 *   client_api.json.php  type=balance_inquiry  → ยอดเงินคงเหลือในบัญชี wePAY ของร้าน
 *   client_api.json.php  type=gtopup + pay_to_* → สั่งเติมเกม (ตอบรับทันที ผลจริงตามมาทาง resp_url 1–5 นาที)
 *   client_api.json.php  type=get_output        → ถามผลย้อนหลังด้วย transaction_id (ใช้ยืนยัน webhook)
 *   comp_export.php?json                         → รายชื่อเกม/แพ็กเกจ/เซิร์ฟเวอร์/รูปแบบ UID (สาธารณะ)
 *
 * รหัสผ่าน wePAY อยู่ใน env ฝั่ง API (WEPAY_USERNAME / WEPAY_PASSWORD) ห้ามส่งไปหน้าเว็บ
 * ผู้ใช้: game-provider.ts (คิวส่งของ), wepay.callback.ts (webhook), game-topup.service.ts (หลังบ้าน)
 */
import { logger } from '../../common/logger/logger';

const TIMEOUT_MS = 20_000;

const base = () =>
  (process.env.WEPAY_API_URL || 'https://www.wepay.in.th').replace(/\/$/, '');

/** ตั้งค่าครบพอจะใช้จริงไหม (ชื่อผู้ใช้ + รหัสผ่าน + รหัสลับ webhook + URL API สาธารณะ) */
export function wepayConfigured() {
  return missingWepayEnv().length === 0;
}

/** ชื่อ env ที่ยังขาด (หน้าแอดมินแสดงให้เจ้าของร้านตั้งค่า) — ไม่คืนค่าจริง */
export function missingWepayEnv() {
  const e = process.env;
  return [
    ['WEPAY_USERNAME', e.WEPAY_USERNAME],
    ['WEPAY_PASSWORD', e.WEPAY_PASSWORD],
    ['WEPAY_CALLBACK_SECRET', (e.WEPAY_CALLBACK_SECRET ?? '').length >= 16 ? 'ok' : ''],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k as string);
}

/** URL ที่ wePAY เรียกกลับมาแจ้งผล (มีรหัสลับใน query กันคนอื่นปลอมผล) */
export function wepayCallbackUrl() {
  const api = (
    process.env.NEXT_PUBLIC_API_URL ||
    process.env.API_URL ||
    'http://localhost:3001'
  ).replace(/\/$/, '');
  return `${api}/api/webhooks/wepay?key=${encodeURIComponent(process.env.WEPAY_CALLBACK_SECRET ?? '')}`;
}

async function post(path: string, params: Record<string, string>) {
  const res = await fetch(`${base()}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: process.env.WEPAY_USERNAME ?? '',
      password: process.env.WEPAY_PASSWORD ?? '',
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
  if (code.startsWith('200') || ['30005', '30006', '30019', '30020'].includes(code))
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
  }) {
    const r = await postJson({
      type: args.type,
      resp_url: wepayCallbackUrl(),
      dest_ref: args.destRef,
      pay_to_amount: args.amount,
      pay_to_company: args.company,
      pay_to_ref1: args.ref1,
    });
    return {
      code: r.code,
      decision: payDecision(r.code),
      transactionId:
        r.transaction_id === undefined ? null : String(r.transaction_id),
      message: wepayMessage(r.code),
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

  /** รายชื่อเกมทั้งหมด (ข้อมูลสาธารณะ) — เก็บไว้ 10 นาที */
  async catalog(): Promise<WepayGame[]> {
    if (catalogCache && catalogCache.at > Date.now() - 600_000)
      return catalogCache.games;
    const res = await fetch(`${base()}/comp_export.php?json`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`wepay_http_${res.status}`);
    const json = (await res.json()) as {
      data?: { gtopup?: RawGame[] };
    };
    const games = (json.data?.gtopup ?? []).map(toGame);
    catalogCache = { at: Date.now(), games };
    return games;
  },
};

let catalogCache: { at: number; games: WepayGame[] } | undefined;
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
  denomination?: {
    price: number;
    description?: string | null;
    product_availability?: boolean;
  }[];
  gameservers?: { value: string; name: string }[];
  refs_format?: { ref1?: string };
};

export type WepayGame = {
  company_id: string;
  name: string;
  servers: { value: string; name: string }[];
  uid_pattern: string | null;
  packages: { price: number; label: string; available: boolean }[];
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

function toGame(g: RawGame): WepayGame {
  return {
    company_id: g.company_id,
    name: g.company_name,
    servers: (g.gameservers ?? []).map((s) => ({
      value: String(s.value),
      name: String(s.name),
    })),
    uid_pattern: g.refs_format?.ref1 ?? null,
    packages: (g.denomination ?? []).map((d) => ({
      price: Number(d.price),
      label: plainText(d.description) || `${d.price} บาท`,
      available: d.product_availability !== false,
    })),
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
      (m[1] ?? '').replace(/\\x\{([0-9A-Fa-f]+)\}/g, (_, h: string) => `\\u{${h}}`),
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
