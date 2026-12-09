import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

import {
  parseInventoryCsv,
  parseStructuredInventoryCsv,
} from './dtos/inventory.dto';

describe('encryptSecret', () => {
  const key = randomBytes(32).toString('base64');

  it('เข้ารหัสแล้วถอดกลับได้ และ ciphertext ไม่ซ้ำกันแม้ข้อความเดิม', () => {
    const a = encryptSecret('user@example.com / pass123', key);
    const b = encryptSecret('user@example.com / pass123', key);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, key)).toBe('user@example.com / pass123');
  });

  it('ถอดไม่ได้ถ้าข้อมูลถูกแก้ (GCM auth tag)', () => {
    const enc = encryptSecret('secret', key);
    const parts = enc.split(':');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => decryptSecret(parts.join(':'), key)).toThrow();
  });

  it('ถอดไม่ได้ด้วยคีย์อื่น', () => {
    const enc = encryptSecret('secret', key);
    expect(() =>
      decryptSecret(enc, randomBytes(32).toString('base64')),
    ).toThrow();
  });
});

describe('parseInventoryCsv', () => {
  it('อ่านโค้ดแบบมีเลขศูนย์นำหน้าและตรวจหัว CSV ตามแม่แบบ', () => {
    const template = {
      fields: [{ key: 'code', label: 'โค้ด', required: true }],
      text: '{{code}}',
    };
    expect(
      parseStructuredInventoryCsv(
        'code,account_expires_at\n"000,123",2027-01-02',
        template,
      ),
    ).toEqual([
      { fields: { code: '000,123' }, account_expires_at: '2027-01-02' },
    ]);
    expect(() =>
      parseStructuredInventoryCsv('password\n123', template),
    ).toThrow('หัวคอลัมน์');
  });
  it('อ่านคอลัมน์และค่าที่มีจุลภาค/เครื่องหมายคำพูด', () => {
    const csv =
      'secret,account_expires_at\r\n"a@x.com, pass ""1""",2027-01-31\nb@x.com:pw,\n\n';
    const { rows, errors } = parseInventoryCsv(csv);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { secret: 'a@x.com, pass "1"', account_expires_at: '2027-01-31' },
      { secret: 'b@x.com:pw', account_expires_at: undefined },
    ]);
  });

  it('แจ้งบรรทัดที่ผิด', () => {
    const { errors } = parseInventoryCsv(
      'secret,account_expires_at\nok,2027-13-40\n',
    );
    expect(errors[0]?.line).toBe(2);
  });

  it('ต้องมีคอลัมน์ secret', () => {
    expect(parseInventoryCsv('email\nx').errors[0]?.message).toContain(
      'secret',
    );
  });
});
