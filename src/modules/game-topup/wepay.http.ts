/**
 * ช่องทางออกเน็ตของการเรียก wePAY — ให้ wePAY เห็น IP คงที่ IP เดียว
 *
 * ปัญหา: API รันบน Vercel → IP ขาออกสุ่มเปลี่ยนทุกครั้ง → wePAY ปฏิเสธ (รหัส 20005 IP ไม่ได้ลงทะเบียน)
 * แก้: ตั้ง env WEPAY_PROXY_URL = proxy ที่มี IP คงที่ (เช่น QuotaGuard Static / Fixie / VPS ของร้าน)
 *      รูปแบบ https://user:pass@host:443 → แจ้ง IP คงที่ของ proxy ให้ wePAY
 *   - ไม่ตั้ง = เรียกตรงแบบเดิม (ไม่พัง)
 *   - ผ่าน proxy เฉพาะการเรียก wePAY + การเช็ก IP ในหลังบ้าน (ส่วนอื่นของเว็บออกตรงเหมือนเดิม)
 * ใช้ที่: wepay.client.ts (ยอดเงิน/สั่งเติม/ถามผล/รายชื่อ), game-topup.connection.ts (serverOutboundIp)
 */
import { isIP } from 'node:net';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

let agent: { url: string; dispatcher: ProxyAgent } | undefined;

/** URL ของ proxy (ไม่ตั้ง = null) — ห้ามส่งค่านี้ไปหน้าเว็บ (มีรหัสผ่าน proxy) */
export function wepayProxyUrl() {
  return process.env.WEPAY_PROXY_URL?.trim() || null;
}

/** เรียกออกไปหา wePAY (หรือบริการเช็ก IP) ผ่าน proxy IP คงที่ถ้าตั้งไว้ */
export async function wepayFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const proxy = wepayProxyUrl();
  if (!proxy) return fetch(url, init);
  try {
    if (agent?.url !== proxy) {
      const endpoint = new URL(proxy);
      if (endpoint.protocol !== 'https:') throw new Error();
      const dispatcher = new ProxyAgent(endpoint.href);
      void agent?.dispatcher.close().catch(() => undefined);
      agent = { url: proxy, dispatcher };
    }
    // undici ไม่รู้จัก option cache ของ Next และไม่ควรตาม redirect ไปปลายทางอื่น
    const { cache: _cache, ...rest } = init;
    void _cache;
    return (await undiciFetch(url, {
      ...(rest as Parameters<typeof undiciFetch>[1]),
      redirect: 'error',
      dispatcher: agent.dispatcher,
    })) as unknown as Response;
  } catch {
    // ไม่ออกตรงเมื่อ proxy เสีย และไม่ส่ง error จาก URL ที่อาจมีรหัสผ่านไปหลังบ้านหรือ log
    throw new Error('เชื่อมต่อผ่าน HTTPS Proxy ของ wePAY ไม่สำเร็จ');
  }
}

/** วัดเส้นทางจริงทุกครั้ง ใช้ร่วมกันที่ /admin/game-topup และ /admin/system */
export async function probeOutboundIp() {
  const start = performance.now();
  let ip: string | null = null;
  try {
    const res = await wepayFetch(
      process.env.SERVER_IP_ECHO_URL || 'https://api.ipify.org?format=json',
      { signal: AbortSignal.timeout(5_000), cache: 'no-store', redirect: 'error' },
    );
    if (res.ok) {
      const body = (await res.json()) as { ip?: unknown };
      if (typeof body.ip === 'string' && isIP(body.ip)) ip = body.ip;
    } else {
      await res.body?.cancel();
    }
  } catch {
    // บริการเช็ก IP หรือ proxy อาจไม่ตอบ จึงยืนยัน IP ขาออกไม่ได้
  }
  return {
    current_ip: ip,
    ms: Math.round(performance.now() - start),
    checked_at: new Date().toISOString(),
  };
}
