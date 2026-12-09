/**
 * POST /api/webhooks/wepay?key=<รหัสลับ webhook> (สุ่มตอนตั้งค่าในหลังบ้าน หรือ env WEPAY_CALLBACK_SECRET)  (src/app/api/webhooks/wepay/route.ts)
 *
 * wePAY ส่งผลเติมเกมมาแบบ form (dest_ref, transaction_id, status 2/4, sms, operator_trxnsid)
 * และต้องได้คำตอบที่มีคำว่า SUCCEED หรือ ERROR (ไม่งั้น wePAY ส่งซ้ำ)
 *
 * ความปลอดภัย (wePAY ไม่มีลายเซ็น):
 *   1) รหัสลับใน URL ต้องตรง (เทียบแบบเวลาคงที่)
 *   2) dest_ref ต้องเป็นงานของเราจริง
 *   3) ไม่เชื่อข้อมูลที่ส่งมา: ถามผลซ้ำจาก wePAY (get_output) ด้วย transaction_id แล้วต้องตรงกัน
 *   4) settle_game_delivery ทำซ้ำได้ งานที่จบแล้วไม่ถูกเปลี่ยน → ไม่คืนเงิน/ส่งมอบซ้ำ
 */
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { safeEqual } from '../../shared/security/services/crypto.service';

import { parseResult, wepay } from './wepay.client';
import { wepayCredentials } from './wepay.credentials';

const text = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });

async function log(destRef: string | null, payload: unknown, result: string) {
  await db()
    .from('provider_callbacks')
    .insert({ provider: 'wepay', dest_ref: destRef, payload, result })
    .then(
      () => undefined,
      () => undefined,
    );
}

export async function handleWepayCallback(request: Request): Promise<Response> {
  const secret = (await wepayCredentials().catch(() => null))?.callbackSecret ?? '';
  const given = new URL(request.url).searchParams.get('key') ?? '';
  if (secret.length < 16 || !safeEqual(given, secret)) {
    logger.warn('wepay.callback_bad_key');
    return text('ERROR|ACCESS_DENIED', 403);
  }

  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return text('ERROR|BAD_BODY', 400);
  }
  const sent = parseResult(form);
  const payload = Object.fromEntries(form.entries());
  try {
    const { data } = await db()
      .from('game_delivery_jobs')
      .select('order_item_id, status, provider_reference')
      .eq('dest_ref', sent.destRef)
      .maybeSingle();
    const job = data as {
      order_item_id: string;
      status: string;
      provider_reference: string | null;
    } | null;
    if (!job) {
      await log(sent.destRef || null, payload, 'unknown');
      return text('SUCCEED|UNKNOWN_REF'); // ไม่ใช่รายการของเรา ส่งซ้ำก็ไม่มีประโยชน์
    }
    if (job.status === 'succeeded' || job.status === 'refunded') {
      await log(sent.destRef, payload, 'already');
      return text(`SUCCEED|ALREADY=${sent.destRef}`);
    }

    // ยืนยันกับ wePAY โดยตรง (กันผลปลอม) — ต้องเป็นรายการเดียวกันและผลตรงกัน
    const confirmed = sent.transactionId
      ? await wepay.output(sent.transactionId).catch(() => null)
      : null;
    if (
      !confirmed ||
      confirmed.destRef !== sent.destRef ||
      !confirmed.status ||
      (job.provider_reference && job.provider_reference !== sent.transactionId)
    ) {
      await log(sent.destRef, payload, 'unconfirmed');
      return text('ERROR|UNCONFIRMED'); // wePAY จะส่งซ้ำ / คิวจะถามผลเองอีกรอบ
    }

    const ok = (await db().rpc('settle_game_delivery', {
      p_item: job.order_item_id,
      p_token: null,
      p_status: confirmed.status === 'succeeded' ? 'succeeded' : 'refunded',
      p_reference: sent.transactionId,
      p_note:
        confirmed.status === 'succeeded'
          ? confirmed.sms || null
          : `wePAY แจ้งเติมไม่สำเร็จ${confirmed.sms ? `: ${confirmed.sms}` : ''}`,
      p_retry_seconds: 10,
    })) as { data: boolean | null; error: unknown };
    if (ok.error) throw ok.error;
    await log(sent.destRef, payload, confirmed.status);
    return text(`SUCCEED|REF=${sent.destRef}`);
  } catch (err) {
    logger.error('wepay.callback_failed', { dest: sent.destRef, err });
    await log(sent.destRef || null, payload, 'error');
    return text('ERROR|INTERNAL', 500);
  }
}
