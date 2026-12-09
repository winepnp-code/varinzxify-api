// ส่งออก "ชนิดข้อมูล" (types) ของ API ไปให้ฝั่งหน้าเว็บ → ../varinzxify-client/api-types/
//
// ทำไมต้องมี: หน้าเว็บ (repo varinzxify-web) ใช้ชนิดข้อมูลจาก API แบบ `import type ... from "@api/..."`
//   - ตอนพัฒนาในเครื่อง (2 โฟลเดอร์อยู่ข้างกัน) → อ่านจากโค้ด API ตรงๆ
//   - ตอนโคลน repo หน้าเว็บอย่างเดียว (GitHub/CI) → ใช้สำเนา .d.ts ในโฟลเดอร์ api-types แทน
//     (ตั้งไว้ใน varinzxify-client/tsconfig.json → paths "@api/*")
// รันเองอัตโนมัติทุกครั้งที่ `npm run typecheck` ของ API (ไม่มีโฟลเดอร์หน้าเว็บข้างๆ = ข้ามไป)
import { execSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  cpSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(apiDir, '..', 'varinzxify-client');
if (!existsSync(join(clientDir, 'package.json'))) {
  console.log('types:export ข้าม — ไม่พบโฟลเดอร์ varinzxify-client ข้างๆ');
  process.exit(0);
}

// สร้าง .d.ts ลงโฟลเดอร์ชั่วคราวก่อน แล้วค่อยแทนที่ของเดิมทั้งโฟลเดอร์ (ไฟล์ที่ลบไปจะไม่ค้าง)
const tmp = mkdtempSync(join(tmpdir(), 'vzx-types-'));
const config = join(apiDir, 'tsconfig.types-export.json');
writeFileSync(
  config,
  JSON.stringify({
    extends: './tsconfig.json',
    compilerOptions: {
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      incremental: false,
      outDir: tmp.replaceAll('\\', '/'),
      rootDir: 'src',
    },
    include: ['src/**/*.ts'],
    exclude: ['node_modules', 'src/**/*.spec.ts'],
  }),
);
try {
  execSync('npx tsc -p tsconfig.types-export.json', {
    stdio: 'inherit',
    cwd: apiDir,
  });
} finally {
  rmSync(config, { force: true });
}

const out = join(clientDir, 'api-types');
rmSync(out, { recursive: true, force: true });
cpSync(tmp, out, { recursive: true });
rmSync(tmp, { recursive: true, force: true });
writeFileSync(
  join(out, 'README.md'),
  '# api-types (สร้างอัตโนมัติ ห้ามแก้เอง)\n\n' +
    'สำเนาชนิดข้อมูล (.d.ts) ของ varinzxify-api ให้ repo หน้าเว็บ typecheck/build ได้โดยไม่ต้องมีโค้ด API\n\n' +
    'สร้างใหม่: ใน varinzxify-api รัน `npm run types:export` (รันเองทุกครั้งที่ `npm run typecheck`)\n',
);
console.log('types:export ok → varinzxify-client/api-types');
