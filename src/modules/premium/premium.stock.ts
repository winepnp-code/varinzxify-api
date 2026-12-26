/**
 * แปลงฟอร์มสต๊อก → หน่วยขายรายจอ (ใช้ทั้งบันทึก/ดูสรุปก่อนบันทึก/แก้ชุด) — ไม่แตะฐานข้อมูล ทดสอบง่าย
 *   1 ฟอร์ม + ติ๊กจอ 2,3,4,5 → 4 หน่วย (จอ 2,3,4,5) · ไม่ติ๊กจอ = "ไม่มีหมายเลขจอ" 1 หน่วย
 *   ช่องบังคับที่ว่าง → หน่วยนั้นเป็น "ร่าง" (ยังไม่ขาย) พร้อมรายชื่อช่องที่ขาด
 * เรียกจาก premium.service.ts (saveStock, updateSet)
 */
import { FIELD_KINDS, USAGE_RULE_KEY, type PremiumUnitPayload, type TemplateField } from './dtos/premium.dto';

export type StockForm = {
  values: Record<string, string>;
  slots: number[];
  pins: Record<string, string>;
  /** หมายเหตุ/กฎการใช้งานของฟอร์มนี้ */
  note?: string;
};

/** "2026-12-31T23:59" (เวลาไทยจากช่อง datetime-local) หรือ ISO → Date · ไม่ถูกต้อง = null */
export function parseThaiDateTime(v: string | undefined | null): Date | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
    ? s
    : `${s.length === 10 ? `${s}T23:59` : s}+07:00`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** แสดงวันเวลาไทย เช่น "31 ธ.ค. 2569 23:59 น." */
export function thaiDateTime(d: Date) {
  return `${d.toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok',
    dateStyle: 'medium',
    timeStyle: 'short',
  })} น.`;
}

export function buildUnits(
  fields: TemplateField[],
  form: StockForm,
  customerNote?: string | null,
) {
  const stock = fields.filter((f) => f.audience === 'stock');
  const hasSlot = stock.some((f) => f.kind === 'slot');
  const slots: (number | null)[] =
    hasSlot && form.slots.length ? [...form.slots].sort((a, b) => a - b) : [null];
  const expiresField = stock.find((f) => f.kind === 'expires_at');
  const expiresAt = expiresField
    ? parseThaiDateTime(form.values[expiresField.key])
    : null;
  // วันหมดอายุลิงก์ (แยกจากวันหมดอายุบัญชี) เก็บเป็น ISO เหมือนกัน
  const linkField = stock.find((f) => f.kind === 'link_expires_at');
  const linkExpires = linkField ? parseThaiDateTime(form.values[linkField.key]) : null;
  const problems: string[] = [];
  for (const [f, d] of [[expiresField, expiresAt], [linkField, linkExpires]] as const)
    if (f && form.values[f.key]?.trim() && !d) problems.push(`${f.label} รูปแบบไม่ถูกต้อง`);

  const units = slots.map((slot) => {
    const missing: string[] = [];
    const out: PremiumUnitPayload['fields'] = [];
    for (const f of stock) {
      let value = '';
      if (f.kind === 'slot') value = slot ? `จอ ${slot}` : '';
      else if (f.kind === 'expires_at') value = expiresAt ? expiresAt.toISOString() : '';
      else if (f.kind === 'link_expires_at') value = linkExpires ? linkExpires.toISOString() : '';
      else if (f.kind === 'pin' && f.per_slot && slot)
        value = (form.pins[String(slot)] ?? '').trim();
      else value = (form.values[f.key] ?? '').trim();
      // จอ: ไม่ติ๊ก = "ไม่มีหมายเลขจอ" (ตั้งใจ) ไม่นับว่าขาด
      if (f.required && !value && f.kind !== 'slot')
        missing.push(f.kind === 'pin' && f.per_slot && slot ? `${f.label} จอ ${slot}` : f.label);
      if (f.deliver && value) out.push({ key: f.key, kind: f.kind, label: f.label, value });
    }
    if (form.note?.trim())
      out.push({ key: USAGE_RULE_KEY, kind: 'note', label: 'กฎการใช้งาน', value: form.note.trim() });
    if (customerNote?.trim())
      out.push({ key: 'receipt_note', kind: 'note', label: 'ข้อความจากร้าน', value: customerNote.trim() });
    const payload: PremiumUnitPayload = {
      version: 1,
      slot,
      fields: out,
      // ข้อความรวม (ระบบเปิดดูเดิมใช้ช่องนี้) — วันเวลาแสดงเป็นเวลาไทย
      text:
        out
          .map((x) => `${x.label}: ${isDateKind(x.kind) ? thaiDateTime(new Date(x.value)) : x.value}`)
          .join('\n') || '-',
    };
    return { slot, payload, missing, ready: missing.length === 0 && problems.length === 0 };
  });
  return { expiresAt, units, problems };
}

/** ช่องวันเวลา (เก็บ ISO แสดงเวลาไทย) */
export const isDateKind = (k?: string) => k === 'expires_at' || k === 'link_expires_at';

/**
 * กุญแจตรวจรายการซ้ำของ 1 ฟอร์ม = ค่าช่องตัวตนตัวแรก (อีเมล → โค้ด → ลิงก์เชิญ) ตัวพิมพ์เล็ก
 * ไม่มีช่องตัวตน = null (ตรวจซ้ำไม่ได้) · ใช้ใน saveStock (นำเข้า CSV + ฟอร์มปกติ)
 */
export function identityOf(fields: TemplateField[], values: Record<string, string>) {
  for (const kind of ['email', 'code', 'invite_link'] as const) {
    const f = fields.find((x) => x.audience === 'stock' && x.kind === kind && values[x.key]?.trim());
    if (f) return { label: f.label, kind: f.kind, value: values[f.key]!.trim().toLowerCase() };
  }
  return null;
}

/** ชื่อชนิดช่อง (ใช้ในข้อความแจ้ง) */
export const kindLabel = (k: string) =>
  FIELD_KINDS[k as keyof typeof FIELD_KINDS]?.label ?? k;
