import type { NextConfig } from 'next';

/** API อย่างเดียว (ไม่มีหน้าเว็บ) — deploy แยกเป็น api.<โดเมน> บน Vercel */
const config: NextConfig = {
  poweredByHeader: false,
  // ฐานข้อมูลจำลอง (PGlite) โหลดไฟล์ WASM จากแพ็กเกจเอง — ห้าม bundle
  serverExternalPackages: ['@electric-sql/pglite'],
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
        ],
      },
    ];
  },
};

export default config;
