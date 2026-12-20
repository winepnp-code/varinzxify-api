/**
 * ช่องทางออกเน็ตของการเรียก wePAY — ให้ wePAY เห็น IP คงที่ IP เดียว
 *
 * ปัญหา: API รันบน Vercel → IP ขาออกสุ่มเปลี่ยนทุกครั้ง → wePAY ปฏิเสธ (รหัส 20005 IP ไม่ได้ลงทะเบียน)
 * แก้: ตั้ง env WEPAY_PROXY_URL = proxy ที่มี IP คงที่ (เช่น QuotaGuard Static / Fixie / VPS ของร้าน)
 *      รูปแบบ http://user:pass@host:port → แจ้ง IP คงที่ของ proxy ให้ wePAY
 *   - ไม่ตั้ง = เรียกตรงแบบเดิม (ไม่พัง)
 *   - ผ่าน proxy เฉพาะการเรียก wePAY + การเช็ก IP ในหลังบ้าน (ส่วนอื่นของเว็บออกตรงเหมือนเดิม)
 * ใช้ที่: wepay.client.ts (ยอดเงิน/สั่งเติม/ถามผล/รายชื่อ), game-topup.connection.ts (serverOutboundIp)
 */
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
  if (agent?.url !== proxy) agent = { url: proxy, dispatcher: new ProxyAgent(proxy) };
  // undici ไม่รู้จัก option cache ของ Next → ตัดออก (ผ่าน proxy ไม่มีแคชอยู่แล้ว)
  const { cache: _cache, ...rest } = init;
  void _cache;
  return (await undiciFetch(url, {
    ...(rest as Parameters<typeof undiciFetch>[1]),
    dispatcher: agent.dispatcher,
  })) as unknown as Response;
}
