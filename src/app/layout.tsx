import type { ReactNode } from 'react';

// แอปนี้ให้บริการเฉพาะ /api — layout ขั้นต่ำตามที่ Next.js ต้องการ
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="th">
      <body>{children}</body>
    </html>
  );
}
