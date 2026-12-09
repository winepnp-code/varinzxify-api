import { errors } from '../../common/http/http';

import { settingsService } from './settings.service';
import type { FeatureKey } from './types/settings.type';

/** ระบบเปิดอยู่ไหม — ค่าที่ไม่ได้ตั้ง (ร้านเก่า) ถือว่าเปิด */
export async function featureOn(key: FeatureKey) {
  const s = await settingsService.getPublic();
  return (
    (s.features as Partial<Record<FeatureKey, boolean>> | undefined)?.[key] !==
    false
  );
}

/** ปิดระบบนี้จากหลังบ้าน → 403 feature_disabled (หน้าเว็บซ่อนปุ่มอยู่แล้ว กันเรียก API ตรง) */
export async function assertFeature(key: FeatureKey) {
  if (!(await featureOn(key))) throw errors.featureOff();
}

/** โหมดปิดปรับปรุง / งดรับออเดอร์ → 409 orders_paused */
export async function assertOrdersOpen() {
  const m = (await settingsService.getPublic()).maintenance;
  if (m?.enabled || m?.orders_paused)
    throw errors.conflict(
      'orders_paused',
      (m.enabled ? m.message : m.orders_message) || 'งดรับออเดอร์ชั่วคราว',
    );
}
