/**
 * ชื่อรายการในใบกำกับภาษี (เจ้าของร้านกำหนด 6 แบบ)
 *   รหัส (code) เก็บในฐานข้อมูล: tax_requests.item / suggested_item, categories.invoice_item
 *   ชื่อที่พิมพ์ในใบ = label (ภาษาอังกฤษ) · th = คำอธิบายไทยให้แอดมินเลือก
 * เพิ่มแบบใหม่: เพิ่มที่นี่ + เพิ่มรหัสใน check ของ categories.invoice_item (migration ใหม่)
 *   หน้าเว็บอ่านรายการนี้ผ่าน API GET /admin/tax/requests (ส่ง items กลับไปด้วย)
 */
export const TAX_ITEMS = [
  {
    code: 'entertainment',
    th: 'แอปดูหนัง ฟังเพลง',
    label: 'Digital Entertainment Services',
  },
  {
    code: 'digital_subscription',
    th: 'แอปพรีเมียมทั่วไป',
    label: 'Digital Subscription Services',
  },
  { code: 'game_topup', th: 'เติมเกม', label: 'Online Game Top-up Services' },
  {
    code: 'software_subscription',
    th: 'โปรแกรมทำงาน',
    label: 'Software Subscription Services',
  },
  { code: 'gift_card', th: 'บัตรของขวัญ', label: 'Digital Gift Card' },
  { code: 'digital_services', th: 'บริการดิจิทัลอื่น ๆ', label: 'Digital Services' },
] as const;

export type TaxItemCode = (typeof TAX_ITEMS)[number]['code'];
export const TAX_ITEM_CODES = TAX_ITEMS.map((i) => i.code) as [
  TaxItemCode,
  ...TaxItemCode[],
];

export const taxItemLabel = (code: string) =>
  TAX_ITEMS.find((i) => i.code === code)?.label ?? 'Digital Services';

/** หมวดที่ไม่ได้ตั้งชื่อรายการ → เดาจากชนิดสินค้า */
export function itemForCategory(
  invoiceItem: string | null,
  kind: string,
): TaxItemCode {
  if (invoiceItem && TAX_ITEM_CODES.includes(invoiceItem as TaxItemCode))
    return invoiceItem as TaxItemCode;
  if (kind === 'game') return 'game_topup';
  if (kind === 'app') return 'digital_subscription';
  return 'digital_services';
}
