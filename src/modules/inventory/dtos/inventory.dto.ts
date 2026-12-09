import { z } from 'zod';
import { deliveryFields, type DeliveryTemplate } from './delivery-template';

export const inventoryRow = z.object({
  secret: z.string().trim().min(1, 'ข้อมูลส่งมอบว่าง').max(2000),
  account_expires_at: z.iso.date().optional(),
});

export const inventoryImport = z.object({
  variant_id: z.uuid(),
  batch_label: z.string().trim().max(60).optional(),
  rows: z
    .array(
      z.union([
        z.object({
          fields: deliveryFields,
          account_expires_at: z.iso.date().optional(),
        }),
        inventoryRow,
      ]),
    )
    .min(1)
    .max(5000),
});
export type InventoryImportInput = z.input<typeof inventoryImport>;

export function parseStructuredInventoryCsv(
  text: string,
  template: DeliveryTemplate,
): InventoryImportInput['rows'] {
  const [header, ...body] = parseCsv(text.replace(/^\uFEFF/, ''));
  const keys = header?.map((name) => name.trim()) ?? [];
  const allowed = new Set(template.fields.map(({ key }) => key));
  if (
    keys.length === 0 ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => key !== 'account_expires_at' && !allowed.has(key)) ||
    template.fields.some(({ key, required }) => required && !keys.includes(key))
  ) {
    throw new Error('หัวคอลัมน์ CSV ต้องใช้คีย์ตามแบบฟอร์มและมีช่องบังคับครบ');
  }
  return body
    .filter((cells) => cells.some((cell) => cell.trim()))
    .map((cells, index) => {
      if (cells.length > keys.length)
        throw new Error(`แถวที่ ${index + 2} มีข้อมูลเกินจำนวนคอลัมน์`);
      return {
        fields: Object.fromEntries(
          keys.flatMap((key, i) =>
            key === 'account_expires_at' ? [] : [[key, cells[i] ?? '']],
          ),
        ),
        account_expires_at:
          cells[keys.indexOf('account_expires_at')]?.trim() || undefined,
      };
    });
}

/**
 * แปลง CSV (หัวคอลัมน์ secret[,account_expires_at]) เป็นแถว — รองรับค่าที่ครอบด้วย " และ "" ภายใน
 * ไม่ใช้ไลบรารีเพื่อลด dependency; ไฟล์ใหญ่กว่า 5,000 แถวให้แบ่งนำเข้า
 */
export function parseInventoryCsv(text: string): {
  rows: z.infer<typeof inventoryRow>[];
  errors: { line: number; message: string }[];
} {
  const lines = parseCsv(text.replace(/^﻿/, ''));
  const [header, ...body] = lines;
  if (!header) return { rows: [], errors: [{ line: 1, message: 'ไฟล์ว่าง' }] };
  const cols = header.map((h) => h.trim().toLowerCase());
  const iSecret = cols.indexOf('secret');
  const iExp = cols.indexOf('account_expires_at');
  if (iSecret === -1)
    return { rows: [], errors: [{ line: 1, message: 'ต้องมีคอลัมน์ secret' }] };

  const rows: z.infer<typeof inventoryRow>[] = [];
  const errors: { line: number; message: string }[] = [];
  body.forEach((cells, idx) => {
    if (cells.every((c) => c.trim() === '')) return;
    const parsed = inventoryRow.safeParse({
      secret: cells[iSecret] ?? '',
      account_expires_at:
        iExp >= 0 && cells[iExp]?.trim() ? cells[iExp]!.trim() : undefined,
    });
    if (parsed.success) rows.push(parsed.data);
    else
      errors.push({
        line: idx + 2,
        message: parsed.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง',
      });
  });
  return { rows, errors };
}

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    out.push(row);
  }
  return out;
}
