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
  it('theme validates independent heading and body fonts and defaults existing themes', () => {
    const colors = { primary: '#b83e78', background: '#fffbfc', mode: 'light' };
    expect(settingSchemas.theme.parse(colors)).toMatchObject({
      heading_font: 'kanit',
      body_font: 'prompt',
    });
    expect(
      settingSchemas.theme.parse({
        ...colors,
        heading_font: 'anuphan',
        body_font: 'sarabun',
      }),
    ).toMatchObject({
      heading_font: 'anuphan',
      body_font: 'sarabun',
    });
    expect(
      settingSchemas.theme.safeParse({ ...colors, body_font: 'unlisted' })
        .success,
    ).toBe(false);
  });

  it('theme.logo_anim ได้ค่าเริ่มต้นเมื่อไม่มี และปฏิเสธค่าเกินช่วง', () => {
    const colors = { primary: '#b83e78', background: '#fffbfc', mode: 'light' };
    expect(settingSchemas.theme.parse(colors).logo_anim).toEqual({
      enabled: true,
      style: 'mask',
      loop: true,
      speed: 1,
      hold: 2.5,
      hover: true,
    });
    expect(
      settingSchemas.theme.parse({ ...colors, logo_anim: { style: 'sweep', loop: false } })
        .logo_anim,
    ).toMatchObject({ style: 'sweep', loop: false, hold: 2.5 });
    for (const bad of [{ speed: 5 }, { hold: 0 }, { style: 'spin' }]) {
      expect(
        settingSchemas.theme.safeParse({ ...colors, logo_anim: bad }).success,
      ).toBe(false);
    }
  });

  it('channels เก็บแท็บหัวเว็บ/ปุ่มลัดหน้าแรกตามลำดับ และปฏิเสธ id ซ้ำหรือรูปแบบแปลก', () => {
    const parse = (v: unknown) => settingSchemas.channels.safeParse(v);
    // ไม่ตั้ง = ไม่มีช่อง (หน้าเว็บใช้ค่าเริ่มต้น) · ข้อมูลเก่ายังผ่าน
    expect(parse({}).data?.header_tabs).toBeUndefined();
    const ok = parse({ header_tabs: ['home', 'fonts', 'line-stickers'], home_chips: [] });
    expect(ok.data?.header_tabs).toEqual(['home', 'fonts', 'line-stickers']);
    expect(ok.data?.home_chips).toEqual([]);
    expect(parse({ header_tabs: ['home', 'home'] }).success).toBe(false);
    expect(parse({ header_tabs: ['javascript:alert(1)'] }).success).toBe(false);
    expect(parse({ header_tabs: Array.from({ length: 13 }, (_, i) => `t${i}`) }).success).toBe(false);
  });

  it('home_design accepts original, presets and ordered overrides', () => {
    const schema = settingSchemas.home_design;
    const showcase = { template: 'showcase', card: 'purchase' };
    expect(schema.parse(showcase)).toEqual(showcase);
    expect(schema.parse({ template: 'original' })).toEqual({
      template: 'original',
    });
    expect(schema.parse({ template: 'mint', blocks: [] })).toEqual({
      template: 'mint',
      blocks: [],
    });
    expect(
      schema.parse({
        template: 'rose',
        primary: '#8a315d',
        blocks: ['fonts', 'apps'],
      }),
    ).toEqual({
      template: 'rose',
      primary: '#8a315d',
      blocks: ['fonts', 'apps'],
    });
  });

  it('home_design market accepts item count and signup image/text', () => {
    const schema = settingSchemas.home_design;
    for (const image of [
      '/secretary-avatars/02.webp',
      'branding/0b7c1a52-8a40-4f0e-9a51-2a8f0c3c9d11.webp',
      null,
    ]) {
      const value = {
        template: 'market',
        items: 18,
        signup_image_path: image,
        signup_title: 'สมัครสมาชิก',
        signup_text: 'รับโค้ดลดราคา',
      };
      expect(schema.parse(value)).toEqual(value);
    }
  });

  it('home_design market rejects out-of-range items and foreign image paths', () => {
    const schema = settingSchemas.home_design;
    for (const value of [
      { template: 'market', items: 3 },
      { template: 'market', items: 40 },
      { template: 'market', items: 7.5 },
      { template: 'market', signup_image_path: 'https://evil.example/a.png' },
      { template: 'market', signup_image_path: '/secretary-avatars/../x.webp' },
      { template: 'market', signup_image_path: 'products/a.webp' },
      { template: 'market', signup_title: 'ก'.repeat(61) },
    ]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });

  it('home_design market accepts an editable top bar (internal links or none)', () => {
    const schema = settingSchemas.home_design;
    const value = {
      template: 'market',
      topbar: [
        { label: 'สมัครสมาชิกฟรี', href: '/register' },
        { label: 'สินค้าใหม่', href: '/products?sort=newest' },
        { label: 'ส่งไว 24 ชม.', href: '' },
      ],
    };
    expect(schema.parse(value)).toEqual(value);
    // [] = ซ่อนแถบบนสุด
    expect(schema.parse({ template: 'market', topbar: [] })).toEqual({
      template: 'market',
      topbar: [],
    });
    // ลิงก์ด้านขวา (ช่วยเหลือ / ติดต่อเรา) แก้ได้ด้วยกฎเดียวกัน
    const right = {
      template: 'market',
      topbar_right: [
        { label: 'คู่มือ', href: '/faq#start' },
        { label: 'LINE', href: '/contact' },
      ],
    };
    expect(schema.parse(right)).toEqual(right);
  });

  it('home_design market rejects unsafe or oversized top bar entries', () => {
    const schema = settingSchemas.home_design;
    const item = (href: string, label = 'ข้อความ') => ({
      template: 'market',
      topbar: [{ label, href }],
    });
    for (const value of [
      item('javascript:alert(1)'),
      item('https://evil.example'),
      item('//evil.example'),
      item('/a b'),
      item('/ok', '   '),
      item('/ok', 'ก'.repeat(41)),
      {
        template: 'market',
        topbar: Array.from({ length: 7 }, () => ({ label: 'a', href: '' })),
      },
      { template: 'market', topbar: [{ label: 'a', href: '/', extra: 1 }] },
      {
        template: 'market',
        topbar_right: [{ label: 'ติดต่อ', href: 'https://evil.example' }],
      },
      {
        template: 'market',
        topbar_right: Array.from({ length: 5 }, () => ({
          label: 'a',
          href: '',
        })),
      },
    ]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });

  it('home_design rejects unknown templates, invalid colors, and duplicate or unknown blocks', () => {
    const schema = settingSchemas.home_design;
    for (const value of [
      { template: 'unknown' },
      { template: 'mint', primary: 'var(--primary)' },
      { template: 'mint', blocks: ['apps', 'apps'] },
      { template: 'mint', blocks: ['hero'] },
      { template: 'original', card: 'compact' },
    ]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });
  it('auth_providers: enables all social providers by default and rejects non-boolean toggles', () => {
    expect(settingSchemas.auth_providers.parse({})).toEqual({
      google: true,
      discord: true,
      facebook: true,
    });
    expect(
      settingSchemas.auth_providers.safeParse({ discord: 'yes' }).success,
    ).toBe(false);
  });

  it('home_text: แถวเก่า (มีแค่ข้อความ) ได้แบบแบนเนอร์เริ่มต้น และปฏิเสธแบบที่ไม่รู้จัก', () => {
    const old = { hero_title: 'ร้าน', hero_subtitle: 'ส่งไว' };
    expect(settingSchemas.home_text.parse(old)).toEqual({
      ...old,
      hero_style: 'fullwidth',
      hero_autoplay: true,
      hero_interval: 5,
      hero_caption: true,
    });
    expect(
      settingSchemas.home_text.safeParse({ ...old, hero_style: 'spin' })
        .success,
    ).toBe(false);
    expect(
      settingSchemas.home_text.safeParse({ ...old, hero_interval: 1 }).success,
    ).toBe(false);
  });

  it('ui: ส่งค่าว่างได้ค่าเริ่มต้นครบ และปฏิเสธค่าผิด', () => {
    expect(settingSchemas.ui.parse({})).toEqual({
      loader: 'orbit',
      toast_position: 'top',
      toast_duration: 4000,
      motion: 'full',
      button_effect: 'classic',
      check_effect: 'native',
      menu_icon: 'classic',
      menu_motion: 'slide',
      route_progress: true,
      overlay_blur: true,
      floating_desktop: true,
      floating_mobile: true,
      floating_hide: true,
      tab_bar: 'classic',
    });
    expect(settingSchemas.ui.parse({ tab_bar: 'glass' }).tab_bar).toBe(
      'glass',
    );
    expect(settingSchemas.ui.safeParse({ tab_bar: 'neon' }).success).toBe(
      false,
    );
    expect(settingSchemas.ui.safeParse({ loader: 'Bad Name!' }).success).toBe(
      false,
    );
    expect(settingSchemas.ui.safeParse({ toast_duration: 500 }).success).toBe(
      false,
    );
    expect(
      settingSchemas.ui.parse({
        loader: 'atom',
        button_effect: 'shine',
        check_effect: 'bounce',
        menu_icon: 'offset',
        menu_motion: 'fold',
      }),
    ).toMatchObject({
      loader: 'atom',
      button_effect: 'shine',
      check_effect: 'bounce',
      menu_icon: 'offset',
      menu_motion: 'fold',
    });
    expect(
      settingSchemas.ui.safeParse({ button_effect: 'custom-css' }).success,
    ).toBe(false);
  });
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
  it('payment_info: ช่องบัญชีใหม่มีค่าเริ่มต้น ข้อมูลเก่ายังผ่าน', () => {
    const old = {
      bank_name: 'กสิกรไทย',
      account_name: 'ร้านทดสอบ',
      account_no: '1234567890',
      promptpay: true,
      truemoney: false,
      bank_transfer: true,
    };
    const parsed = settingSchemas.payment_info.parse(old);
    expect(parsed.accounts).toEqual([]);
    expect(parsed.slip_note).toBe('');
    expect(parsed.slip_note_order_no).toBe(true);
  });
  it('payment_info: เลขบัญชีต้องเป็นตัวเลข และธนาคารต้องอยู่ในรายการ', () => {
    const base = {
      bank_name: '',
      account_name: '',
      account_no: '',
      promptpay: false,
      truemoney: false,
      bank_transfer: true,
    };
    const acc = {
      bank: 'kbank',
      account_name: 'ร้าน',
      account_no: '1801496241',
    };
    expect(
      settingSchemas.payment_info.safeParse({ ...base, accounts: [acc] })
        .success,
    ).toBe(true);
    expect(
      settingSchemas.payment_info.safeParse({
        ...base,
        accounts: [{ ...acc, account_no: '180-1-49624-1' }],
      }).success,
    ).toBe(false);
    expect(
      settingSchemas.payment_info.safeParse({
        ...base,
        accounts: [{ ...acc, bank: 'unknown' }],
      }).success,
    ).toBe(false);
    for (const [input, digits] of [
      [' 081-234-5678 ', '0812345678'],
      ['๐๑๒๓๔๕๖๗๘๙๐๑๒', '0123456789012'],
      ['012', '012'],
      ['012345678901234567890', '012345678901234567890'],
    ]) {
      const parsed = settingSchemas.payment_info.parse({
        ...base,
        accounts: [{ ...acc, bank: 'truemoney', account_no: input }],
      });
      expect(parsed.accounts[0]?.account_no).toBe(digits);
    }
    for (const account_no of [' ', '123abc']) {
      expect(
        settingSchemas.payment_info.safeParse({
          ...base,
          accounts: [{ ...acc, bank: 'truemoney', account_no }],
        }).success,
      ).toBe(false);
    }
  });
});

describe('settingSchemas.music (กล่องเพลงประจำร้าน)', () => {
  it('ส่งค่าว่างได้ค่าเริ่มต้นครบ (ปิดไว้ก่อน)', () => {
    expect(settingSchemas.music.parse({})).toEqual({
      enabled: false,
      source: 'youtube',
      audio_url: null,
      audio_title: '',
      instrument: 'gramophone',
      floating_notes: true,
      tint: 'theme',
      pages: 'all',
      melody: 'auto',
      panel: 'minimal',
      style: 'vinyl',
      autoplay: true,
      cover_path: null,
      cover_url: null,
      note_color: 'theme',
      disc_color: 'theme',
      position: 'bottom-left',
      default_volume: 25,
      loop: true,
      shuffle: false,
      playlist: [],
      festive: [],
    });
  });

  it('รับรหัสวิดีโอ 11 ตัว และปฏิเสธลิงก์/รหัสผิดรูป', () => {
    const ok = settingSchemas.music.safeParse({
      playlist: [{ video_id: 'dQw4w9WgXcQ', title: 'เพลงร้าน' }],
    });
    expect(ok.success).toBe(true);
    for (const video_id of [
      'https://youtu.be/dQw4w9WgXcQ',
      'short',
      'dQw4w9WgXc!',
    ]) {
      expect(
        settingSchemas.music.safeParse({ playlist: [{ video_id }] }).success,
      ).toBe(false);
    }
    expect(
      settingSchemas.music.safeParse({ default_volume: 101 }).success,
    ).toBe(false);
  });

  it('แหล่งไฟล์เสียง: รับลิงก์ https และปฏิเสธ http/สี/หน้าผิดรูป', () => {
    const ok = settingSchemas.music.safeParse({
      source: 'file',
      audio_url: 'https://example.com/song.mp3',
      instrument: 'piano',
      tint: '#aa3366',
      pages: 'shop',
    });
    expect(ok.success).toBe(true);
    for (const bad of [
      { audio_url: 'http://example.com/song.mp3' },
      { audio_url: 'not a url' },
      { tint: 'red' },
      { pages: 'cart' },
      { source: 'spotify' },
      { instrument: 'Piano!' },
    ]) {
      expect(settingSchemas.music.safeParse(bad).success).toBe(false);
    }
  });

  it('เมโลดี้ในตัว + แบบแผงเพลง: รับชื่อรูปแบบถูก และปฏิเสธชื่อผิดรูป', () => {
    const ok = settingSchemas.music.safeParse({
      source: 'melody',
      instrument: 'clef',
      melody: 'waltz',
      panel: 'polaroid',
    });
    expect(ok.success).toBe(true);
    for (const bad of [
      { panel: 'Bad!' },
      { melody: '' },
      { melody: '<script>' },
    ]) {
      expect(settingSchemas.music.safeParse(bad).success).toBe(false);
    }
  });
});
