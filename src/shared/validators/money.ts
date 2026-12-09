/**
 * เงินทุกจำนวนในระบบเป็นจำนวนเต็มหน่วย "สตางค์" (1 บาท = 100 สตางค์)
 * เพื่อตัดปัญหาทศนิยมของ floating point
 */

export type Satang = number;

const thb = new Intl.NumberFormat('th-TH', {
  style: 'currency',
  currency: 'THB',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export function formatTHB(satang: Satang): string {
  if (!Number.isSafeInteger(satang) || satang < 0) {
    throw new RangeError(`ค่าสตางค์ไม่ถูกต้อง: ${satang}`);
  }
  return thb.format(satang / 100);
}
