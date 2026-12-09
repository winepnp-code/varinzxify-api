import { errors } from '../../common/http/http';
import { productService } from '../products/product.service';
import { settingsService } from '../settings/settings.service';
import { featureOn } from '../settings/feature-gate';

import {
  CHANNELS,
  type ChannelDef,
  type ChannelKey,
  channelDef,
  isChannelKey,
} from './channel.registry';

/** ช่องทางนี้เปิดอยู่ไหม: อ่านค่าที่แอดมินตั้ง (store_settings.channels) ไม่มีค่า = ใช้ defaultOn */
function isOn(
  def: ChannelDef,
  saved: Partial<Record<string, unknown>> | undefined,
  walletOn: boolean,
) {
  // เติมเงินผูกกับระบบกระเป๋าเงิน: ปิด wallet ในหน้าเปิด/ปิดระบบ = ปิดช่องทางเติมเงินด้วย
  if (def.key === 'topup' && !walletOn) return false;
  const v = saved?.[def.key];
  return typeof v === 'boolean' ? v : def.defaultOn;
}

/**
 * ช่องทางขาย / โหมดหน้าเว็บ
 *   ใช้โดย: channel.controller.ts (GET /api/v1/channels ...)
 *   หน้าเว็บมีตัวคำนวณแบบเดียวกันใน varinzxify-client/src/lib/channels.ts (อ่านจาก settings ที่โหลดอยู่แล้ว)
 */
export const channelService = {
  /** รายการช่องทางที่เปิด + โหมดหน้าแรก (ให้แอป/เว็บอื่นรู้ว่าร้านนี้มีอะไรขาย) */
  async list() {
    const [settings, walletOn] = await Promise.all([
      settingsService.getPublic(),
      featureOn('wallet'),
    ]);
    const saved = settings.channels as
      | Partial<Record<string, unknown>>
      | undefined;
    const items = CHANNELS.filter((c) => isOn(c, saved, walletOn)).map(
      (c) => ({
        key: c.key,
        label: c.label,
        href: c.href,
        kind: c.kind ?? null,
        api: c.api,
      }),
    );
    // หน้าแรกที่ตั้งไว้ถูกปิด → กลับไปหน้าร้านปกติ
    const home = items.some((c) => c.key === saved?.home)
      ? (saved!.home as ChannelKey)
      : 'shop';
    return { home, items };
  },

  /** ปิดช่องทางนี้อยู่ → 404 (กันเรียก API ตรงของช่องทางที่ปิด) */
  async assertOn(key: string): Promise<ChannelDef> {
    if (!isChannelKey(key)) throw errors.notFound('ช่องทางขาย');
    const { items } = await this.list();
    if (!items.some((c) => c.key === key)) throw errors.featureOff();
    return channelDef(key);
  },

  /** สินค้าของช่องทางแบบแคตตาล็อก (เติมเกม/ฟอนต์) = รายการสินค้าเดิม กรองด้วย kind */
  async products(key: string, query: Record<string, unknown>) {
    const def = await this.assertOn(key);
    if (!def.kind) throw errors.notFound('สินค้าของช่องทางนี้');
    return productService.list({ ...query, kind: def.kind });
  },
};
