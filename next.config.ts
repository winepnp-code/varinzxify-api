import type { NextConfig } from 'next';

/** API อย่างเดียว (ไม่มีหน้าเว็บ) — deploy แยกเป็น api.<โดเมน> บน Vercel */
const config: NextConfig = {
  poweredByHeader: false,
  // ฐานข้อมูลจำลอง (PGlite) โหลดไฟล์ WASM จากแพ็กเกจเอง — ห้าม bundle
  // imapflow ใช้ socket ของ Node (อ่านกล่องอีเมลรับรหัส modules/mail-codes) — ห้าม bundle เช่นกัน
  // subset-font (ย่อไฟล์ตัวอย่างฟอนต์ modules/fonts/font-subset.ts) โหลด WASM ของ harfbuzzjs/wawoff2 ด้วย require.resolve — ห้าม bundle
  serverExternalPackages: ['@electric-sql/pglite', 'imapflow', 'postal-mime', 'subset-font', 'harfbuzzjs', 'fontverter', 'wawoff2'],
  // ฟอนต์ไทยสำหรับ PDF ใบกำกับภาษี (modules/invoices/tax-pdf.ts อ่านด้วย fs) — แนบไฟล์ไปกับ function ตอน deploy
  // + WASM ของ harfbuzzjs: บน Vercel repo API อยู่เดี่ยว → node_modules อยู่ในโปรเจกต์ (ห้ามใช้ ../ ออกนอกโปรเจกต์ Turbopack จะ build ไม่ผ่าน)
  outputFileTracingIncludes: {
    '/api/**': ['./assets/fonts/**', './node_modules/harfbuzzjs/dist/*.wasm'],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          // API ตอบแค่ JSON/ไฟล์ ไม่มีหน้าเว็บ: ห้ามรันสคริปต์/ฝังใน iframe ใดๆ (ไฟล์ที่หลุดมาเปิดตรงๆ ก็รันอะไรไม่ได้)
          {
            key: 'Content-Security-Policy',
            value: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default config;
