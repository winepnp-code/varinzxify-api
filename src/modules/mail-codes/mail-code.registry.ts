/**
 * ทะเบียนบริการที่รับรหัสยืนยันจากอีเมลได้ + วิธีดึง "รหัส" / "ลิงก์ยืนยัน" ออกจากอีเมล
 *
 * เพิ่มบริการใหม่ = เพิ่ม 1 รายการใน MAIL_SERVICES + ช่องเปิด/ปิดใน settingSchemas.mail_codes (settings.dto.ts)
 * ใช้ที่: mail-code.service.ts (ค้นรหัส) · หน้าเว็บ /code อ่านรายการผ่าน API GET /mail-codes
 *
 * กติกาความปลอดภัย: ส่งกลับเฉพาะรหัสตัวเลข และลิงก์ที่อยู่ใน allowlist ของบริการเท่านั้น
 * ลิงก์รีเซ็ตรหัสผ่าน / เปลี่ยนอีเมล / จัดการบัญชี / ยกเลิกสมาชิก ไม่ส่งให้ลูกค้าเด็ดขาด (BLOCKED_LINK)
 */

export type MailServiceKey =
  'netflix' | 'disney_plus' | 'trueid' | 'chatgpt' | 'hbo_max' | 'prime_video';

export type MailService = {
  key: MailServiceKey;
  label: string;
  /** โดเมนผู้ส่งที่เชื่อ (เทียบท้ายโดเมนของอีเมลผู้ส่ง) */
  senders: string[];
  /** จำนวนหลักของรหัส [ต่ำสุด, สูงสุด] */
  digits: [number, number];
  /** ลิงก์ยืนยันที่ส่งให้ลูกค้าได้ (เช่น Netflix ยืนยันครัวเรือน) */
  links: RegExp[];
  /** คำแนะนำสั้นๆ ที่หน้า /code */
  hint: string;
};

export const MAIL_SERVICES: MailService[] = [
  {
    key: 'netflix',
    label: 'Netflix',
    senders: ['netflix.com'],
    digits: [4, 6],
    links: [
      /^https:\/\/(www\.)?netflix\.com\/account\/(travel\/verify|update-primary-location|set-primary-location)\b/i,
    ],
    hint: 'กด "ส่งอีเมล" / "รหัสชั่วคราว" ในแอป Netflix ก่อน แล้วค้นหาภายใน 15 นาที',
  },
  {
    key: 'disney_plus',
    label: 'Disney+',
    senders: ['disneyplus.com', 'disney.com'],
    digits: [6, 6],
    links: [],
    hint: 'กดขอรหัสผ่านครั้งเดียว (one-time passcode) ในแอป Disney+ ก่อน',
  },
  {
    key: 'trueid',
    label: 'TrueID',
    senders: ['trueid.net', 'trueid.co.th', 'true.th', 'truecorp.co.th'],
    digits: [4, 6],
    links: [],
    hint: 'กดขอรหัส OTP ทางอีเมลในแอป TrueID ก่อน',
  },
  {
    key: 'chatgpt',
    label: 'ChatGPT',
    senders: ['openai.com'],
    digits: [6, 6],
    links: [],
    hint: 'เข้าสู่ระบบ ChatGPT ด้วยอีเมล แล้วกดส่งรหัสก่อน',
  },
  {
    key: 'hbo_max',
    label: 'HBO Max',
    senders: ['hbomax.com', 'max.com', 'hbo.com'],
    digits: [6, 6],
    links: [],
    hint: 'กดขอรหัสยืนยันในแอป HBO Max ก่อน',
  },
  {
    key: 'prime_video',
    label: 'Prime Video',
    senders: ['amazon.com', 'amazon.co.jp', 'amazon.co.uk', 'primevideo.com'],
    digits: [6, 6],
    // อนุมัติการเข้าสู่ระบบของ Amazon (approve sign-in)
    links: [/^https:\/\/(www\.)?amazon\.[a-z.]+\/a\/c\/r\//i],
    hint: 'กดส่ง OTP ในแอป Prime Video ก่อน',
  },
];

export const mailService = (key: string) =>
  MAIL_SERVICES.find((s) => s.key === key);

/** ลิงก์ต้องห้าม (แม้ตรง allowlist): รีเซ็ตรหัสผ่าน เปลี่ยนอีเมล จัดการบัญชี ยกเลิก ฯลฯ */
const BLOCKED_LINK =
  /password|passwd|reset|recover|change|email|unsubscribe|cancel|delete|billing|payment|membership|manage|youraccount|settings|profile/i;

/** อีเมลผู้ส่งมาจากบริการนี้จริงไหม (เทียบโดเมนแบบตรงหรือเป็น subdomain) */
export function fromService(service: MailService, from: string) {
  const domain =
    from.toLowerCase().trim().split('@').pop()?.replace(/[>\s]/g, '') ?? '';
  return service.senders.some((s) => domain === s || domain.endsWith(`.${s}`));
}

/** แปลง HTML เป็นข้อความ (พอสำหรับหารหัส) */
export function htmlToText(html: string) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|td|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ');
}

const KEYWORD =
  /code|passcode|otp|one[- ]?time|verification|verify|sign[- ]?in|รหัส|ยืนยัน/gi;

/** หารหัสตัวเลขที่อยู่ใกล้คำว่า code / รหัส / OTP ที่สุด (หัวเรื่องก่อน แล้วค่อยเนื้อหา) */
export function extractCode(
  service: MailService,
  subject: string,
  text: string,
): string | null {
  const [min, max] = service.digits;
  const num = new RegExp(
    `(?<![\\d.,/:#-])\\d{${min},${max}}(?![\\d.,/:-]?\\d)`,
    'g',
  );
  for (const source of [subject, text]) {
    const keys = [...source.matchAll(KEYWORD)].map((m) => m.index ?? 0);
    if (!keys.length) continue;
    let best: { code: string; dist: number } | null = null;
    for (const m of source.matchAll(num)) {
      const at = m.index ?? 0;
      const before = source.slice(Math.max(0, at - 12), at);
      if (/©|copyright|\+|tel|โทร/i.test(before)) continue; // ปีลิขสิทธิ์ / เบอร์โทร
      // ระยะจากคำสำคัญที่อยู่ก่อนหน้า (ภายใน 300 ตัวอักษร)
      const dist = Math.min(
        ...keys.filter((k) => k <= at && at - k <= 300).map((k) => at - k),
      );
      if (!Number.isFinite(dist)) continue;
      if (!best || dist < best.dist) best = { code: m[0], dist };
    }
    if (best) return best.code;
  }
  return null;
}

/** หาลิงก์ยืนยันที่อยู่ใน allowlist ของบริการ (ไม่เอาลิงก์ต้องห้าม) */
export function extractLink(
  service: MailService,
  html: string,
  text: string,
): string | null {
  if (!service.links.length) return null;
  const urls = [
    ...[...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) =>
      m[1]!.replace(/&amp;/g, '&'),
    ),
    ...[...text.matchAll(/https:\/\/[^\s<>"')\]]+/g)].map((m) => m[0]),
  ];
  for (const url of urls) {
    if (!service.links.some((re) => re.test(url))) continue;
    const path = url.replace(/^https:\/\/[^/]+/i, '').split('?')[0] ?? '';
    if (BLOCKED_LINK.test(path)) continue;
    return url;
  }
  return null;
}
