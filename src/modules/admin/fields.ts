/** ชนิดฟิลด์ของฟอร์มหลังบ้าน (ใช้ได้ทั้งฝั่ง client และ server) */
export type FieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'money'
  | 'boolean'
  | 'select'
  | 'datetime'
  | 'tags'
  | 'date'
  | 'image'
  | 'icon';

export interface ResourceField {
  name: string;
  label: string;
  type: FieldType;
  options?: { value: string; label: string }[];
  required?: boolean;
  help?: string;
  /** แสดงในตาราง */
  list?: boolean;
  /** ชนิด image: ใช้ตัวอัปโหลดที่ย่อ/แปลงเป็น WebP ให้ตามขนาดนี้ */
  image?: { kind: UploadKind; width: number; height: number };
  /** ชนิด boolean ที่ list: แสดงเป็นสวิตช์ในตาราง กดเปิด/ปิดได้ทันที [ข้อความตอนเปิด, ตอนปิด] */
  toggle?: [string, string];
}

/** โฟลเดอร์ใน bucket product-images ที่หลังบ้านอัปโหลดรูปได้ (ไม่รวมรูปสินค้า ซึ่งแยกตาม product id) */
export type UploadKind = 'branding' | 'banner' | 'library';
