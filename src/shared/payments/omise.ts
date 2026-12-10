/**
 * Omise (Opn Payments) REST client แบบบาง ๆ ด้วย fetch
 *
 * ไม่ใช้แพ็กเกจ `omise` บน npm เพราะเวอร์ชันล่าสุด (1.1.0) ดึง @types/node ^8
 * มาเป็น dependency ซึ่งชนกับ @types/node 26 ของโปรเจกต์
 *
 * เอกสาร: https://docs.omise.co/charges-api
 */

const OMISE_API = 'https://api.omise.co';
const OMISE_API_VERSION = '2019-05-29';

export type OmiseChargeStatus =
  'pending' | 'successful' | 'failed' | 'expired' | 'reversed';

export interface OmiseCharge {
  object: 'charge';
  id: string;
  livemode: boolean;
  amount: number;
  currency: string;
  status: OmiseChargeStatus;
  paid: boolean;
  authorize_uri: string | null;
  failure_code: string | null;
  failure_message: string | null;
  expires_at: string | null;
  metadata: Record<string, string>;
  source: {
    id: string;
    type: string;
    scannable_code: {
      image: { download_uri: string };
    } | null;
  } | null;
}

export class OmiseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'OmiseError';
  }
}

export interface OmiseClientOptions {
  secretKey: string;
  fetch?: typeof fetch;
}

type ChargeTarget =
  { orderId: string; topupId?: never } | { topupId: string; orderId?: never };

export function createOmiseClient({
  secretKey,
  fetch: doFetch = fetch,
}: OmiseClientOptions) {
  if (!secretKey.startsWith('skey_')) {
    throw new Error('OMISE_SECRET_KEY ต้องขึ้นต้นด้วย skey_');
  }
  const auth = `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;

  async function request<T>(
    method: 'GET' | 'POST',
    path: string,
    form?: URLSearchParams,
  ): Promise<T> {
    const res = await doFetch(`${OMISE_API}${path}`, {
      method,
      headers: {
        Authorization: auth,
        'Omise-Version': OMISE_API_VERSION,
        ...(form
          ? { 'Content-Type': 'application/x-www-form-urlencoded' }
          : {}),
      },
      body: form,
      cache: 'no-store',
    });
    const json = (await res.json()) as {
      object: string;
      code?: string;
      message?: string;
    };
    if (!res.ok || json.object === 'error') {
      throw new OmiseError(
        json.message ?? 'Omise request failed',
        res.status,
        json.code ?? 'unknown',
      );
    }
    return json as T;
  }

  function baseForm(amountSatang: number, target: ChargeTarget) {
    if (!Number.isSafeInteger(amountSatang) || amountSatang < 2000) {
      // Omise กำหนดยอดขั้นต่ำ 20 บาทสำหรับ THB
      throw new RangeError('ยอดชำระต้องเป็นจำนวนเต็มสตางค์และไม่น้อยกว่า 2000');
    }
    const form = new URLSearchParams();
    form.set('amount', String(amountSatang));
    form.set('currency', 'THB');
    if (target.topupId) form.set('metadata[wallet_topup_id]', target.topupId);
    else if (target.orderId) form.set('metadata[order_id]', target.orderId);
    return form;
  }

  return {
    /** สร้างชาร์จ PromptPay แบบ source + charge ในคำขอเดียว คืน URL รูป QR */
    async createPromptPayCharge(
      input: ChargeTarget & {
        amountSatang: number;
        expiresAt?: Date;
      },
    ) {
      const form = baseForm(input.amountSatang, input);
      form.set('source[type]', 'promptpay');
      if (input.expiresAt)
        form.set('expires_at', input.expiresAt.toISOString());
      const charge = await request<OmiseCharge>('POST', '/charges', form);
      const qrUrl = charge.source?.scannable_code?.image.download_uri;
      if (!qrUrl)
        throw new OmiseError('Omise ไม่ได้ส่ง QR กลับมา', 502, 'missing_qr');
      return { charge, qrUrl };
    },

    /** TrueMoney แบบเด้งไปแอป: ลูกค้าต้องถูกพาไปที่ authorize_uri */
    async createTrueMoneyCharge(
      input: ChargeTarget & {
        amountSatang: number;
        returnUri: string;
      },
    ) {
      const form = baseForm(input.amountSatang, input);
      form.set('source[type]', 'truemoney_jumpapp');
      form.set('return_uri', input.returnUri);
      const charge = await request<OmiseCharge>('POST', '/charges', form);
      if (!charge.authorize_uri)
        throw new OmiseError(
          'Omise ไม่ได้ส่ง authorize_uri',
          502,
          'missing_authorize_uri',
        );
      return { charge, authorizeUri: charge.authorize_uri };
    },

    /**
     * บัตรเครดิต/เดบิต: card token จาก Omise.js หน้าเว็บ (เลขบัตรไม่ผ่านเซิร์ฟเวอร์เรา)
     * บัตรที่ต้องยืนยัน 3-D Secure → มี authorize_uri ให้พาลูกค้าไป · ไม่ต้องยืนยัน = สำเร็จ/ล้มเหลวทันที
     * ใช้โดย: แอปพรีเมียมจ่ายตรง (modules/premium/premium.service.ts buyDirect)
     */
    async createCardCharge(
      input: ChargeTarget & {
        amountSatang: number;
        cardToken: string;
        returnUri: string;
      },
    ) {
      if (!/^tokn_[\w]+$/.test(input.cardToken))
        throw new OmiseError('card token ไม่ถูกต้อง', 400, 'invalid_card');
      const form = baseForm(input.amountSatang, input);
      form.set('card', input.cardToken);
      form.set('return_uri', input.returnUri);
      return request<OmiseCharge>('POST', '/charges', form);
    },

    /** คืนเงิน (ทั้งหมดหรือบางส่วน) — PromptPay บางกรณีต้องคืนนอกระบบ ให้ตรวจเงื่อนไข Omise ก่อนเปิดใช้ */
    async refund(chargeId: string, amountSatang: number) {
      if (!/^chrg_[\w]+$/.test(chargeId))
        throw new OmiseError('charge id ไม่ถูกต้อง', 400, 'invalid_charge_id');
      const form = new URLSearchParams({ amount: String(amountSatang) });
      return request<{
        object: 'refund';
        id: string;
        amount: number;
        status?: string;
      }>('POST', `/charges/${chargeId}/refunds`, form);
    },

    retrieveCharge(chargeId: string) {
      if (!/^chrg_[\w]+$/.test(chargeId))
        throw new OmiseError('charge id ไม่ถูกต้อง', 400, 'invalid_charge_id');
      return request<OmiseCharge>('GET', `/charges/${chargeId}`);
    },
  };
}

export type OmiseClient = ReturnType<typeof createOmiseClient>;
