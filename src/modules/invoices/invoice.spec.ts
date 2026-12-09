import { describe, expect, it } from 'vitest';

import { isValidThaiTaxId } from '../../shared/validators/forms';

import { taxRequestInput } from './dtos/invoice.dto';

describe('isValidThaiTaxId', () => {
  it('ผ่านเมื่อ checksum ถูก', () => {
    expect(isValidThaiTaxId('1234567890121')).toBe(true);
  });
  it('ไม่ผ่านเมื่อหลักสุดท้ายผิด หรือความยาวไม่ครบ', () => {
    expect(isValidThaiTaxId('1234567890123')).toBe(false);
    expect(isValidThaiTaxId('123456789012')).toBe(false);
  });
  const base = {
    topup_id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    buyer_type: 'company',
    buyer_name: 'บริษัท ทดสอบ จำกัด',
    buyer_tax_id: '1-2345-67890-12-1',
    buyer_address: '99/1 ถนนทดสอบ กรุงเทพฯ 10110',
    email: 'a@b.co',
  };
  it('รับรูปแบบที่มีขีดหรือเว้นวรรค และเบอร์โทรมีขีด', () => {
    const r = taxRequestInput.safeParse({ ...base, phone: '082-287-1698' });
    expect(r.success).toBe(true);
    expect(r.data?.buyer_tax_id).toBe('1234567890121');
    expect(r.data?.phone).toBe('0822871698');
    expect(r.data?.branch_type).toBe('head');
  });
  it('สาขาต้องมีเลขสาขา 5 หลัก', () => {
    expect(
      taxRequestInput.safeParse({ ...base, branch_type: 'branch' }).success,
    ).toBe(false);
    expect(
      taxRequestInput.safeParse({
        ...base,
        branch_type: 'branch',
        branch_no: '00001',
      }).success,
    ).toBe(true);
  });
});
