/**
 * ซิงก์ราคาส่งจาก wePAY (เว็บแม่) อัตโนมัติ — cron /api/cron/wepay-sync ทุก 10 นาที (vercel.json)
 * และปุ่ม "ซิงก์ตอนนี้" ที่หลังบ้าน (POST /admin/game-topup/sync)
 *
 *   1) ส่วนลดของค่ายที่นำเข้าแล้ว: ถาม wePAY (payee_info) รอบละไม่เกิน 10 ค่าย (เก่าสุดก่อน) → wepay_rates
 *   2) รายการแพ็กเกจ (comp_export) + ส่วนลด + กฎกำไร → คำนวณราคาขาย/ทุนใหม่ของทุกแพ็กเกจที่นำเข้าแล้ว
 *      เปลี่ยน → อัปเดตสินค้า · wePAY ปิด/เลิกขาย → ปิดแพ็กเกจ · ที่ระบบปิดเองแล้ว wePAY เปิดกลับ → เปิดคืน
 *   ทุกการเปลี่ยนบันทึกใน price_sync_log
 *
 * แพ็กเกจที่แอดมินปิดเองจะไม่ถูกเปิดคืน (เปิดคืนเฉพาะที่ซิงก์ปิดไว้) · ราคาที่แก้มือจะถูกทับด้วยกฎกำไร
 * → ตั้งราคาที่ "กฎกำไร" ในหลังบ้านแทนการแก้ราคาทีละแพ็กเกจ
 */
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

import { billPackagePrice, parseWepaySku } from './game-topup.rules';
import {
  agentPrice,
  discountFor,
  learnRate,
  pricingRules,
  ruleFor,
  salePrice,
  type WepayType,
  wepayRates,
} from './topup-pricing';
import {
  type CatalogType,
  clearWepayCatalogCache,
  wepay,
  wepayConfigured,
} from './wepay.client';

type ImportedRow = {
  type: WepayType;
  company_id: string;
  product_id: string | null;
};
type VariantRow = {
  wepay_synced_satang: number|null;
  id: string;
  code: string;
  provider_sku: string | null;
  sale_price_satang: number;
  cost_price_satang: number | null;
  reseller_price_satang: number | null;
  active: boolean;
};

export async function runWepaySync(opts: { ratesLimit?: number } = {}) {
  clearWepayCatalogCache();
  const { data } = await db()
    .from('game_topup_games')
    .select('type, company_id, product_id');
  const imported = (data ?? []) as ImportedRow[];
  const result = {
    rates_checked: 0,
    updated: 0,
    disabled: 0,
    enabled: 0,
    errors: 0,
  };
  if (!imported.length) return result;

  // ---- 1) ส่วนลดจาก wePAY (ต้องตั้งการเชื่อมต่อแล้ว) ----
  if (await wepayConfigured()) {
    const known = await wepayRates();
    const age = (r: ImportedRow) =>
      new Date(
        known.find((k) => k.type === r.type && k.company_id === r.company_id)
          ?.synced_at ?? 0,
      ).getTime();
    // จ่ายบิลไม่มีส่วนลด % (มีค่าธรรมเนียมต่อรายการแทน อ่านจาก comp_export ในขั้นที่ 2)
    const due = imported
      .filter((r) => r.type !== 'billpay')
      .sort((a, b) => age(a) - age(b))
      .slice(0, opts.ratesLimit ?? 10);
    for (const r of due) {
      try {
        const info = await wepay.payeeInfo(r.type, r.company_id);
        await learnRate(r.type, r.company_id, info, 'payee_info');
        result.rates_checked++;
      } catch (err) {
        result.errors++;
        logger.warn('wepay_sync.rate_failed', {
          type: r.type,
          company: r.company_id,
          err: String(err),
        });
      }
    }
  }

  // ---- 2) ราคาแพ็กเกจ ----
  const [rules, rates] = await Promise.all([pricingRules(), wepayRates()]);
  const catalogs = new Map<
    CatalogType,
    Awaited<ReturnType<typeof wepay.catalog>>
  >();
  for (const t of new Set(imported.map((r) => r.type))) {
    try {
      catalogs.set(t, await wepay.catalog(t));
    } catch (err) {
      result.errors++;
      logger.warn('wepay_sync.catalog_failed', { type: t, err: String(err) });
    }
  }

  for (const row of imported) {
    const list = catalogs.get(row.type);
    if (!list || !row.product_id) continue; // ดึงรายการไม่ได้ → ไม่แตะ (กันปิดทั้งร้านเพราะเน็ตหลุด)
    const game = list.find((g) => g.company_id === row.company_id);
    // จ่ายบิล: อัปเดตยอดต่ำสุด/สูงสุด/ค่าธรรมเนียม/ช่องกรอก ให้ place_order ตรวจด้วยค่าล่าสุด
    if (row.type === 'billpay' && game?.bill)
      await db()
        .from('game_topup_games')
        .update({ bill: game.bill })
        .eq('type', 'billpay')
        .eq('company_id', row.company_id);
    const rule = ruleFor(rules, row.type, row.company_id);
    const discount = discountFor(rates, row.type, row.company_id);
    const { data: vs } = await db()
      .from('product_variants')
      .select(
        'id, code, provider_sku, sale_price_satang, cost_price_satang, reseller_price_satang, active, wepay_synced_satang',
      )
      .eq('product_id', row.product_id);
    for (const v of (vs ?? []) as VariantRow[]) {
      const sku = parseWepaySku(v.provider_sku);
      if (!sku) continue;
      const pkg = game?.packages.find(
        (p) => Math.abs(p.price - Number(sku.amount)) < 0.001,
      );
      const log = (entry: Record<string, unknown>) =>
        db()
          .from('price_sync_log')
          .insert({
            type: row.type,
            company_id: row.company_id,
            variant_code: v.code,
            ...entry,
          });

      if (!pkg || !pkg.available) {
        if (v.active) {
          await db()
            .from('product_variants')
            .update({ active: false })
            .eq('id', v.id);
          await log({
            active: false,
            reason: pkg ? 'wePAY ปิดแพ็กเกจชั่วคราว' : 'wePAY เลิกขายแพ็กเกจนี้',
          });
          result.disabled++;
        }
        continue;
      }
      // จ่ายบิล: ราคา = ค่าธรรมเนียม wePAY + ค่าบริการร้าน · ประเภทอื่น: หน้าบัตร − ส่วนลด + กำไร
      const price =
        row.type === 'billpay'
          ? billPackagePrice(game?.bill?.fee ?? 0, rule)
          : salePrice(pkg.price, discount, rule);
      const manual=v.wepay_synced_satang!=null && v.sale_price_satang!==v.wepay_synced_satang;
      if(manual) price.sale_satang=v.sale_price_satang;
      const patch: Record<string, unknown> = {};
      if (price.sale_satang !== v.sale_price_satang) {
        patch.sale_price_satang = price.sale_satang;
        patch.wepay_synced_satang = price.sale_satang;
      }
      if (price.cost_satang !== (v.cost_price_satang ?? -1))
        patch.cost_price_satang = price.cost_satang;
      // ราคาตัวแทนคิดจากกฎกำไรเสมอ (แก้ที่กฎ ไม่ใช่ทีละแพ็กเกจ) · จ่ายบิลไม่มีราคาตัวแทน
      const agent =
        row.type === 'billpay'
          ? null
          : agentPrice(price.sale_satang, price.cost_satang, rule);
      if (agent !== v.reseller_price_satang)
        patch.reseller_price_satang = agent;
      let reenable = false;
      if(price.sale_satang<price.cost_satang){
        if(v.active)patch.active=false;
      } else if (!v.active) {
        // เปิดคืนเฉพาะแพ็กเกจที่ซิงก์เป็นคนปิด (ล็อกล่าสุดของแพ็กเกจนี้ = ปิด)
        const { data: last } = await db()
          .from('price_sync_log')
          .select('active')
          .eq('type', row.type)
          .eq('company_id', row.company_id)
          .eq('variant_code', v.code)
          .not('active', 'is', null)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        reenable = (last as { active: boolean } | null)?.active === false;
        if (reenable) patch.active = true;
      }
      if (!Object.keys(patch).length) continue;
      await db().from('product_variants').update(patch).eq('id', v.id);
      await log({
        old_price_satang: v.sale_price_satang,
        new_price_satang: price.sale_satang,
        old_cost_satang: v.cost_price_satang,
        new_cost_satang: price.cost_satang,
        ...(reenable ? { active: true } : {}),
        reason: reenable ? 'wePAY เปิดขายอีกครั้ง' : 'ราคา/ส่วนลด/กฎกำไรเปลี่ยน',
      });
      if (reenable) result.enabled++;
      if (
        patch.sale_price_satang !== undefined ||
        patch.cost_price_satang !== undefined ||
        patch.reseller_price_satang !== undefined
      )
        result.updated++;
    }
  }
  return result;
}
