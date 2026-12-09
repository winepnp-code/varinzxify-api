import { describe, expect, it } from 'vitest';

import { HOME_SECTIONS } from '../../database';

import { sectionsUpdate, settingSchemas } from './dtos/settings.dto';

describe('sectionsUpdate', () => {
  const all = HOME_SECTIONS.map((key, i) => ({
    key,
    enabled: true,
    sort: i + 1,
  }));

  it('ต้องส่งครบ 16 Section', () => {
    expect(sectionsUpdate.safeParse(all).success).toBe(true);
    expect(sectionsUpdate.safeParse(all.slice(1)).success).toBe(false);
  });

  it('ห้ามมี Section ซ้ำ', () => {
    const dup = [...all.slice(0, 15), { ...all[0]!, sort: 16 }];
    expect(sectionsUpdate.safeParse(dup).success).toBe(false);
  });
});

describe('settingSchemas', () => {
  it('สีต้องเป็น hex', () => {
    expect(
      settingSchemas.theme.safeParse({
        primary: 'pink',
        background: '#ffffff',
        mode: 'light',
      }).success,
    ).toBe(false);
  });
  it('กติกาดาวต้องสมเหตุสมผล', () => {
    expect(
      settingSchemas.star_rules.safeParse({
        satang_per_star: 1000,
        expire_days: 365,
        review_stars: 2,
        referral_stars: 10,
        card_slots: 10,
      }).success,
    ).toBe(true);
    expect(
      settingSchemas.star_rules.safeParse({
        satang_per_star: 0,
        expire_days: 365,
        review_stars: 2,
        referral_stars: 10,
        card_slots: 10,
      }).success,
    ).toBe(false);
  });
});
