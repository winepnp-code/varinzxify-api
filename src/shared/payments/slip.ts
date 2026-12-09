/**
 * ตรวจสลิปโอนเงินอัตโนมัติ (Thai bank transfer slip verification)
 *
 * ผู้ให้บริการตรวจกับธนาคารต้นทางแล้วคืนข้อมูลรายการโอน — การ "รับยอด" เป็นหน้าที่ของเรา:
 * ยอดต้องตรง, บัญชีปลายทางต้องเป็นของร้าน, เวลาโอนต้องสมเหตุสมผล, transRef ต้องไม่เคยใช้ (unique ในฐานข้อมูล)
 * ข้อมูลไม่ครบหรือไม่แน่ใจ = ไม่อนุมัติอัตโนมัติ ส่งให้แอดมินตรวจ
 */

export interface NormalizedSlip {
  transRef: string;
  amountSatang: number;
  transferredAt: Date | null;
  sendingBank: string | null;
  receiver: {
    name: string | null;
    account: string | null;
    proxy: string | null;
  };
  raw: unknown;
}

export type SlipVerifyResult =
  | { status: 'verified'; slip: NormalizedSlip }
  /** QR อ่านไม่ได้ / ไม่ใช่สลิป / ไม่พบรายการ */
  | { status: 'invalid'; reason: string }
  /** ธนาคารยังไม่พร้อม (เช่น ธนาคารที่ส่งผลช้า) — ให้ลองตรวจใหม่ภายหลัง */
  | { status: 'retry_later'; reason: string; retryAfterMinutes: number }
  /** บริการตรวจใช้ไม่ได้ (โควต้าหมด, คีย์ผิด) — ส่งให้แอดมินตรวจเอง */
  | { status: 'unavailable'; reason: string };

export interface SlipVerifier {
  readonly name: string;
  verify(input: { image: Blob; filename: string }): Promise<SlipVerifyResult>;
}

const toSatang = (baht: unknown) =>
  typeof baht === 'number' && Number.isFinite(baht)
    ? Math.round(baht * 100)
    : NaN;

/* ------------------------------------------------------------------ SlipOK
 * POST https://api.slipok.com/api/line/apikey/<BRANCH_ID>  (header x-authorization)
 * body multipart: files=<image>  — ไม่ส่ง log=true เพราะเรากันสลิปซ้ำเองด้วย unique(trans_ref)
 */
export function createSlipOkVerifier(opts: {
  branchId: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): SlipVerifier {
  const doFetch = opts.fetch ?? fetch;
  return {
    name: 'slipok',
    async verify({ image, filename }) {
      const form = new FormData();
      form.append('files', image, filename);
      let res: Response;
      try {
        res = await doFetch(
          `https://api.slipok.com/api/line/apikey/${encodeURIComponent(opts.branchId)}`,
          {
            method: 'POST',
            headers: { 'x-authorization': opts.apiKey },
            body: form,
            signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
          },
        );
      } catch {
        return {
          status: 'retry_later',
          reason: 'ติดต่อบริการตรวจสลิปไม่ได้',
          retryAfterMinutes: 5,
        };
      }
      const body = (await res.json().catch(() => null)) as {
        success?: boolean;
        code?: number;
        message?: string;
        data?: Record<string, unknown>;
      } | null;
      if (!body)
        return {
          status: 'unavailable',
          reason: `ตอบกลับไม่ถูกต้อง (HTTP ${res.status})`,
        };
      if (res.ok && body.success && body.data?.success)
        return parseSlipOkData(body.data);
      return mapSlipOkError(body.code, body.message, body.data);
    },
  };
}

export function parseSlipOkData(d: Record<string, unknown>): SlipVerifyResult {
  const receiver = (d.receiver ?? {}) as {
    displayName?: string;
    name?: string;
    account?: { value?: string };
    proxy?: { value?: string };
  };
  const transRef = typeof d.transRef === 'string' ? d.transRef : '';
  const amountSatang = toSatang(d.amount);
  if (!transRef || !Number.isSafeInteger(amountSatang))
    return { status: 'invalid', reason: 'ข้อมูลสลิปไม่ครบ' };
  const ts =
    typeof d.transTimestamp === 'string' ? new Date(d.transTimestamp) : null;
  return {
    status: 'verified',
    slip: {
      transRef,
      amountSatang,
      transferredAt: ts && !Number.isNaN(ts.getTime()) ? ts : null,
      sendingBank: typeof d.sendingBank === 'string' ? d.sendingBank : null,
      receiver: {
        name: receiver.name ?? receiver.displayName ?? null,
        account: receiver.account?.value ?? null,
        proxy: receiver.proxy?.value ?? null,
      },
      raw: d,
    },
  };
}

export function mapSlipOkError(
  code: number | undefined,
  message: string | undefined,
  data?: Record<string, unknown>,
): SlipVerifyResult {
  switch (code) {
    case 1009:
      return {
        status: 'retry_later',
        reason: 'ธนาคารขัดข้องชั่วคราว',
        retryAfterMinutes: 15,
      };
    case 1010: {
      const m = /(\d+)\s*นาที/.exec(message ?? '');
      return {
        status: 'retry_later',
        reason: 'ธนาคารนี้ส่งผลล่าช้า',
        retryAfterMinutes: m ? Number(m[1]) : 10,
      };
    }
    case 1012:
      // สลิปซ้ำในระบบ SlipOK — ถือเป็นข้อมูลจริง แต่ให้ unique(trans_ref) ของเราตัดสิน
      return data
        ? parseSlipOkData(data)
        : { status: 'invalid', reason: 'สลิปนี้ถูกใช้แล้ว' };
    case 1000:
    case 1005:
    case 1006:
    case 1007:
    case 1008:
      return {
        status: 'invalid',
        reason: 'อ่าน QR บนสลิปไม่ได้ กรุณาแนบสลิปที่ชัดเจนและครบทั้งใบ',
      };
    case 1011:
      return { status: 'invalid', reason: 'ไม่พบรายการโอนนี้ หรือสลิปหมดอายุ' };
    case 1013:
    case 1014:
      return { status: 'invalid', reason: message ?? 'ข้อมูลสลิปไม่ตรง' };
    default:
      return {
        status: 'unavailable',
        reason: `บริการตรวจสลิปใช้ไม่ได้ (${code ?? '?'})`,
      };
  }
}

/* ------------------------------------------------------------------ RDCW Slip Verify
 * POST https://suba.rdcw.co.th/v2/inquiry  (Basic clientId:clientSecret) body multipart: file=<image>
 * เอกสารไม่ได้ระบุรูปแบบผลสำเร็จ: อ่านแบบป้องกัน ถ้าหาฟิลด์ไม่ครบ → ไม่อนุมัติอัตโนมัติ
 */
export function createRdcwVerifier(opts: {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): SlipVerifier {
  const doFetch = opts.fetch ?? fetch;
  const auth = `Basic ${btoa(`${opts.clientId}:${opts.clientSecret}`)}`;
  return {
    name: 'rdcw',
    async verify({ image, filename }) {
      const form = new FormData();
      form.append('file', image, filename);
      let res: Response;
      try {
        res = await doFetch('https://suba.rdcw.co.th/v2/inquiry', {
          method: 'POST',
          headers: { Authorization: auth },
          body: form,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
        });
      } catch {
        return {
          status: 'retry_later',
          reason: 'ติดต่อบริการตรวจสลิปไม่ได้',
          retryAfterMinutes: 5,
        };
      }
      const body = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body)
        return {
          status: 'unavailable',
          reason: `ตอบกลับไม่ถูกต้อง (HTTP ${res.status})`,
        };
      if (!res.ok) {
        const code = Number(body.code);
        if (code >= 1004 && code <= 1006)
          return { status: 'invalid', reason: 'อ่าน QR บนสลิปไม่ได้' };
        if (code === 2006)
          return { status: 'invalid', reason: 'ไม่พบรายการโอนนี้' };
        if (code >= 2001 && code <= 2005)
          return {
            status: 'retry_later',
            reason: 'ธนาคารขัดข้องชั่วคราว',
            retryAfterMinutes: 15,
          };
        return {
          status: 'unavailable',
          reason: `บริการตรวจสลิปใช้ไม่ได้ (${body.code ?? res.status})`,
        };
      }
      return parseLooseSlip(body);
    },
  };
}

/** อ่านผลที่ไม่มีเอกสารรูปแบบแน่นอน — ต้องพบ transRef + amount ชัดเจนเท่านั้น */
export function parseLooseSlip(
  body: Record<string, unknown>,
): SlipVerifyResult {
  const d = (
    body.data && typeof body.data === 'object' ? body.data : body
  ) as Record<string, unknown>;
  const pick = (o: unknown, ...keys: string[]): unknown =>
    keys.reduce<unknown>(
      (v, k) =>
        v && typeof v === 'object'
          ? (v as Record<string, unknown>)[k]
          : undefined,
      o,
    );
  const transRef = (pick(d, 'transRef') ?? pick(d, 'transactionRef')) as
    string | undefined;
  const amountRaw = pick(d, 'amount');
  const amount =
    typeof amountRaw === 'object' ? pick(amountRaw, 'amount') : amountRaw;
  const amountSatang = toSatang(
    typeof amount === 'string' ? Number(amount) : amount,
  );
  if (typeof transRef !== 'string' || !Number.isSafeInteger(amountSatang))
    return { status: 'invalid', reason: 'ผลตรวจไม่ครบ ต้องตรวจโดยแอดมิน' };
  const account = (pick(d, 'receiver', 'account', 'value') ??
    pick(d, 'receiver', 'account', 'bank', 'account')) as string | undefined;
  const proxy = pick(d, 'receiver', 'proxy', 'value') as string | undefined;
  const name = (pick(d, 'receiver', 'name') ??
    pick(d, 'receiver', 'displayName') ??
    pick(d, 'receiver', 'account', 'name', 'th')) as string | undefined;
  const ts = (pick(d, 'transTimestamp') ?? pick(d, 'date')) as
    string | undefined;
  const at = ts ? new Date(ts) : null;
  return {
    status: 'verified',
    slip: {
      transRef,
      amountSatang,
      transferredAt: at && !Number.isNaN(at.getTime()) ? at : null,
      sendingBank: (pick(d, 'sendingBank') as string | undefined) ?? null,
      receiver: {
        name: name ?? null,
        account: account ?? null,
        proxy: proxy ?? null,
      },
      raw: body,
    },
  };
}

/* ------------------------------------------------------------------ การรับยอด */

/** เทียบเลขบัญชี/พร้อมเพย์ที่ถูกปิดบางหลัก (เช่น xxx-x-x5678-x) กับเลขของร้าน */
export function maskedMatches(
  masked: string | null,
  expected: string,
): boolean {
  if (!masked) return false;
  const m = masked
    .replace(/[^0-9xX*]/g, '')
    .toLowerCase()
    .replace(/\*/g, 'x');
  const e = expected.replace(/\D/g, '');
  if (!e || !/\d/.test(m)) return false;
  if (m.length === e.length)
    return [...m].every((c, i) => c === 'x' || c === e[i]);
  // ความยาวไม่เท่ากัน (บางธนาคารตัดหลัก): ต้องมีกลุ่มตัวเลขที่เปิดเผยอย่างน้อย 4 หลักตรงกับท้ายหรือในเลขของร้าน
  const visible = m.split('x').filter((g) => g.length >= 4);
  return visible.length > 0 && visible.every((g) => e.includes(g));
}

export interface SlipAcceptance {
  expectedAmountSatang: number;
  /** เลขบัญชีธนาคาร/พร้อมเพย์ของร้าน (อย่างน้อย 1 ค่า) */
  receiverAccounts: string[];
  /** เวลาสร้างคำสั่งซื้อ — สลิปที่โอนก่อนหน้านี้นานเกินไปไม่รับอัตโนมัติ */
  orderCreatedAt: Date;
  maxAgeMinutes: number;
  now?: Date;
}

export function acceptSlip(
  slip: NormalizedSlip,
  rule: SlipAcceptance,
): { ok: true } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const now = rule.now ?? new Date();
  if (slip.amountSatang !== rule.expectedAmountSatang)
    reasons.push('ยอดเงินไม่ตรงกับคำสั่งซื้อ');
  const accounts = rule.receiverAccounts.filter((a) =>
    /\d{6,}/.test(a.replace(/\D/g, '')),
  );
  if (!accounts.length) reasons.push('ร้านยังไม่ได้ตั้งค่าเลขบัญชีปลายทาง');
  else if (
    !accounts.some(
      (a) =>
        maskedMatches(slip.receiver.account, a) ||
        maskedMatches(slip.receiver.proxy, a),
    )
  ) {
    reasons.push('บัญชีปลายทางไม่ใช่บัญชีของร้าน');
  }
  if (!slip.transferredAt) reasons.push('ไม่พบเวลาโอนในสลิป');
  else {
    if (
      slip.transferredAt.getTime() <
      rule.orderCreatedAt.getTime() - 10 * 60_000
    )
      reasons.push('โอนก่อนสร้างคำสั่งซื้อ');
    if (
      now.getTime() - slip.transferredAt.getTime() >
      rule.maxAgeMinutes * 60_000
    )
      reasons.push('สลิปเก่าเกินกำหนด');
    if (slip.transferredAt.getTime() > now.getTime() + 5 * 60_000)
      reasons.push('เวลาโอนผิดปกติ');
  }
  return reasons.length ? { ok: false, reasons } : { ok: true };
}
