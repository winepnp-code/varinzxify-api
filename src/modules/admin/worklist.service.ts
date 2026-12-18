import { type Actor, requireActor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import type { SaleType } from '../../database';
import { db } from '../../database/supabase.service';
import type { Permission } from '../../shared/validators/access';
import { clearanceRows, stockPushSettings } from '../products/clearance';
import { readStorageUsage, STORAGE_WARN_PERCENT, storageLimitBytes } from './storage.service';

/**
 * รายการงานค้างใน Dashboard — คำนวณสดจากข้อมูลจริงทุกครั้ง จัดการเสร็จแล้วหายเอง (ไม่มีสถานะ "ทำแล้ว" ให้ค้าง)
 * แต่ละหมวดแสดงเฉพาะพนักงานที่มีสิทธิ์จัดการหมวดนั้น
 */
export type WorkTone = 'danger' | 'warning' | 'info' | 'success' | 'neutral';
export interface WorkItem {
  id: string;
  title: string;
  detail: string | null;
  href: string;
  status: string;
  tone: WorkTone;
  at: string | null;
}
export interface WorkSection {
  key: WorkSectionKey;
  title: string;
  hint: string;
  icon: string;
  href: string;
  total: number;
  items: WorkItem[];
}
export type WorkSectionKey =
  | 'approvals'
  | 'to_deliver'
  | 'made_to_order'
  | 'preorder'
  | 'low_stock'
  | 'stuck_stock'
  | 'best_sellers'
  | 'storage';

/** ตรวจสิทธิ์เข้า Dashboard ก่อนกรองข้อมูลตามสิทธิ์รายเมนู */
function requireStaff(actor: Actor | null) {
  const a = requireActor(actor);
  if (
    a.mfaRequired ||
    !a.roles.some(
      (role) =>
        role === 'super_admin' || role === 'admin' || role === 'secretary',
    )
  )
    throw errors.forbidden();
  return a;
}

const LIMIT = 8;
const DAY = 86_400_000;
const PAID = ['paid', 'processing', 'delivered'];

export interface WorkCounts {
  slips: number;
  topups: number;
  reviews: number;
  redemptions: number;
  tickets: number;
  claims: number;
  to_deliver: number;
  made_to_order: number;
  preorder: number;
  low_stock: number;
  /** แพ็กเกจที่ค้างสต๊อก (เติมแล้วขายไม่หมดภายในเที่ยงคืน ← clearance_list ในฐานข้อมูล) */
  stuck_stock: number;
  /** คำขอใบกำกับภาษีรอตรวจ (tax_requests.status = pending ← modules/invoices/tax.service.ts) */
  tax_requests: number;
  /** งานเติมเกมที่ต้องให้ทีมงานตรวจ (game_delivery_jobs.status = review ← modules/game-topup) */
  game_review: number;
  /** แอปพรีเมียม: เคลมรอตรวจ + งานคิวล้มเหลว + จ่ายแล้วรอส่ง (← modules/premium worklist) */
  premium: number;
}

/** ป้ายตัวเลขแต่ละคิว → สิทธิ์ที่ต้องมีจึงเห็น */
const COUNT_PERMISSION: Record<
  keyof WorkCounts,
  Permission | readonly Permission[]
> = {
  slips: 'payments.manage',
  topups: ['payments.manage', 'wallet.manage'],
  reviews: 'reviews.moderate',
  redemptions: 'rewards.manage',
  tickets: 'support.manage',
  claims: 'support.manage',
  to_deliver: 'orders.manage',
  made_to_order: 'orders.manage',
  preorder: 'orders.manage',
  low_stock: 'inventory.manage',
  stuck_stock: 'inventory.manage',
  tax_requests: 'payments.manage',
  game_review: 'orders.manage',
  premium: 'inventory.manage',
};

const fmtDate = (d: Date) =>
  d.toLocaleDateString('th-TH', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Bangkok',
  });
const leadText = (min: number | null, max: number | null) =>
  min != null && max != null && max !== min
    ? `${min}–${max} วัน`
    : max != null || min != null
      ? `${max ?? min} วัน`
      : null;

type VariantRow = {
  id: string;
  name: string;
  sale_type: SaleType;
  delivery_mode: 'inventory' | 'manual' | 'provider';
  stock_counter: number | null;
  low_stock_threshold: number;
  lead_days_min: number | null;
  lead_days_max: number | null;
  product: { id: string; name: string; status: string };
};

type WaitingRow = {
  id: string;
  quantity: number;
  delivery_note: string | null;
  order_id: string;
  variant_id: string;
};

export const worklistService = {
  // เลขาหลังบ้านใช้เกณฑ์เดียวกับ Dashboard โดยไม่ต้องโหลดคิวอนุมัติและรายการขาย
  async lowStockExamples(actor: Actor) {
    requirePermission(actor, 'inventory.manage');
    const variants = await stockVariants();
    return lowStockRows(variants)
      .slice(0, 5)
      .map(({ v, n }) => ({
        name: `${v.product.name} · ${v.name}`,
        available: n,
        preorder: v.sale_type === 'preorder',
      }));
  },

  /** จำนวนงานค้าง (ป้ายตัวเลขบนเมนู) — คิวที่ไม่มีสิทธิ์เป็น 0 */
  async counts(actor: Actor | null): Promise<WorkCounts> {
    const a = requireStaff(actor);
    const [{ data, error }, tax, game, claims, failed, waiting] = await Promise.all([
      db().rpc('admin_worklist_counts'),
      db()
        .from('tax_requests')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending'),
      db()
        .from('game_delivery_jobs')
        .select('order_item_id', { count: 'exact', head: true })
        .eq('status', 'review'),
      db().from('premium_claims').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
      db().from('outbox').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
      // จ่ายแล้วแต่รอของ / รอผู้ให้บริการ (ระยะ 3)
      db()
        .from('order_items')
        .select('id', { count: 'exact', head: true })
        .in('delivery_note', ['paid_no_stock', 'provider_pending'])
        .is('delivered_at', null),
    ]);
    if (error) throw error;
    const row: Record<string, number | string> = {
      ...(((data ?? []) as Record<string, number | string>[])[0] ?? {}),
      tax_requests: tax.count ?? 0,
      game_review: game.count ?? 0,
      premium: (claims.count ?? 0) + (failed.count ?? 0) + (waiting.count ?? 0),
    };
    return Object.fromEntries(
      (Object.keys(COUNT_PERMISSION) as (keyof WorkCounts)[]).map((k) => [
        k,
        (typeof COUNT_PERMISSION[k] === 'string'
          ? a.permissions.has(COUNT_PERMISSION[k])
          : COUNT_PERMISSION[k].some((p) => a.permissions.has(p)))
          ? Number(row[k] ?? 0)
          : 0,
      ]),
    ) as unknown as WorkCounts;
  },

  async list(actor: Actor | null): Promise<WorkSection[]> {
    const a = requireStaff(actor);
    const can = (p: Permission) => a.permissions.has(p);
    const needStock = can('inventory.manage') || can('products.manage');
    const needSales = needStock || can('reports.read');

    const [approvals, waiting, variants, sales, stuckRows, push] =
      await Promise.all([
        approvalItems(can),
        can('orders.manage') || can('products.manage')
          ? waitingItems()
          : Promise.resolve(null),
        needStock ? stockVariants() : Promise.resolve(null),
        needSales ? recentSales(30) : Promise.resolve(null),
        can('inventory.manage') ? clearanceRows() : Promise.resolve([]),
        can('inventory.manage') ? stockPushSettings() : Promise.resolve(null),
      ]);

    const sections: WorkSection[] = [];
    // พื้นที่เว็บใกล้เต็ม (มีเพดาน SITE_STORAGE_LIMIT_MB เท่านั้น) → storage.service.ts
    if (can('settings.manage') && storageLimitBytes() !== null) {
      const u = await readStorageUsage();
      if (u.percent !== null && u.percent >= STORAGE_WARN_PERCENT) {
        const full = u.percent >= 100;
        sections.push({
          key: 'storage',
          title: full ? 'พื้นที่เก็บข้อมูลเต็ม' : 'พื้นที่เก็บข้อมูลใกล้เต็ม',
          hint: full ? 'อัปโหลดรูปใหม่ไม่ได้ · ลูกค้ายังซื้อและส่งสลิปได้' : 'ลบรูปที่ไม่ใช้ หรือขอเพิ่มพื้นที่',
          icon: 'cloud',
          href: '/admin/storage',
          total: 1,
          items: [
            {
              id: 'storage',
              title: `ใช้ไป ${u.percent}%`,
              detail: 'ดูว่าอะไรใช้พื้นที่มากที่สุด',
              href: '/admin/storage',
              status: full ? 'เต็ม' : 'ใกล้เต็ม',
              tone: full ? 'danger' : 'warning',
              at: null,
            },
          ],
        });
      }
    }
    if (approvals.allowed)
      sections.push({
        key: 'approvals',
        title: 'รออนุมัติ',
        hint: can('payments.manage')
          ? 'สลิปชำระสินค้า เติมเงิน รีวิว แลกรางวัล เคลม'
          : 'รายการเติมเงินกระเป๋ารอตรวจ',
        icon: 'shield-check',
        href: can('payments.manage') ? '/admin/payments' : '/admin/wallet',
        total: approvals.items.length,
        items: approvals.items.slice(0, LIMIT * 2),
      });

    if (waiting && can('orders.manage')) {
      const mto = waiting.items.filter((w) => w.note === 'made_to_order');
      const rest = waiting.items.filter((w) => w.note !== 'made_to_order');
      sections.push({
        key: 'to_deliver',
        title: 'รอส่งมอบ',
        hint: 'ออเดอร์ชำระแล้วที่ยังส่งไม่ครบ',
        icon: 'package',
        href: '/admin/orders?status=processing',
        total: rest.length,
        items: rest.slice(0, LIMIT).map((w) => w.item),
      });
      sections.push({
        key: 'made_to_order',
        title: 'สินค้าสั่งทำ',
        hint: 'เรียงตามกำหนดส่ง · แดง = เลยกำหนด',
        icon: 'wrench',
        href: '/admin/orders?status=processing',
        total: mto.length,
        items: mto
          .sort((x, y) => x.due - y.due)
          .slice(0, LIMIT)
          .map((w) => w.item),
      });
    }

    if (variants) {
      const productHref = (v: VariantRow) => `/admin/products/${v.product.id}`;
      const { sellable, avail } = variants;

      if (can('products.manage') || can('orders.manage')) {
        const queue = new Map<string, number>();
        for (const w of waiting?.raw ?? [])
          if (w.delivery_note === 'preorder')
            queue.set(
              w.variant_id,
              (queue.get(w.variant_id) ?? 0) + w.quantity,
            );
        const pre = sellable
          .filter(
            (v) => v.sale_type === 'preorder' && (queue.get(v.id) ?? 0) > 0,
          )
          .sort((x, y) => (queue.get(y.id) ?? 0) - (queue.get(x.id) ?? 0));
        sections.push({
          key: 'preorder',
          title: 'สินค้าพรีออเดอร์',
          hint: 'ลูกค้ารอคิว · เติมสต๊อกแล้วระบบส่งให้ตามลำดับเอง',
          icon: 'history',
          href: '/admin/inventory',
          total: pre.length,
          items: pre.slice(0, LIMIT).map((v) => {
            const need = queue.get(v.id) ?? 0;
            const have = avail(v) ?? 0;
            return {
              id: v.id,
              title: `${v.product.name} · ${v.name}`,
              detail: `ของในสต๊อก ${have} · ${leadText(v.lead_days_min, v.lead_days_max) ? `แจ้งลูกค้า ${leadText(v.lead_days_min, v.lead_days_max)}` : 'ยังไม่ได้ตั้งระยะเวลา'}`,
              href: productHref(v),
              status: `รอคิว ${need} ชิ้น · ต้องเติม ${Math.max(need - have, 0)}`,
              tone: have >= need ? 'info' : 'warning',
              at: null,
            };
          }),
        });
      }

      if (can('inventory.manage')) {
        const low = lowStockRows(variants);
        sections.push({
          key: 'low_stock',
          title: 'สต๊อกใกล้หมด / หมด',
          hint: 'เติมสต๊อกแล้วหายจากรายการเอง',
          icon: 'boxes',
          href: '/admin/inventory',
          total: low.length,
          items: low.slice(0, LIMIT).map(({ v, n }) => ({
            id: v.id,
            title: `${v.product.name} · ${v.name}`,
            detail: `แจ้งเตือนเมื่อเหลือ ≤ ${v.low_stock_threshold}${v.sale_type === 'preorder' ? ' · พรีออเดอร์ (ยังขายได้)' : ''}`,
            href: productHref(v),
            status: n <= 0 ? 'หมด · เติมด่วน' : `ใกล้หมด เหลือ ${n} · ควรเติม`,
            tone: n <= 0 && v.sale_type !== 'preorder' ? 'danger' : 'warning',
            at: null,
          })),
        });

        // ค้างสต๊อก = เติมแล้วขายไม่หมดภายในเที่ยงคืนวันนั้น (← clearance_list ในฐานข้อมูล ผ่าน products/clearance.ts)
        // ระบบดันหน้าร้าน + ลดราคาให้อัตโนมัติตามค่าตั้ง /admin/settings/stock_push
        const byId = new Map(variants.rows.map((v) => [v.id, v]));
        const stuck = stuckRows
          .filter((r) => byId.has(r.variant_id))
          .sort((x, y) => y.stuck_units - x.stuck_units);
        const pushing = push?.enabled
          ? `หน้าร้านดันขายให้แล้ว${push.discount_percent > 0 ? ` · ลด ${push.discount_percent}%` : ''}`
          : 'ระบบดันหน้าร้านปิดอยู่';
        sections.push({
          key: 'stuck_stock',
          title: 'สินค้าค้างสต๊อก',
          hint: `เติมแล้วขายไม่หมดภายในเที่ยงคืน · ${pushing}`,
          icon: 'tag',
          href: '/admin/settings/stock_push',
          total: stuck.length,
          items: stuck.slice(0, LIMIT).map((r) => {
            const v = byId.get(r.variant_id)!;
            return {
              id: v.id,
              title: `${v.product.name} · ${v.name}`,
              detail: `เหลือในสต๊อก ${r.available} ชิ้น${r.live && r.percent > 0 ? ` · ลดเหลือ ฿${(r.price_satang / 100).toLocaleString('th-TH')}` : ''}`,
              href: productHref(v),
              status: `ค้าง ${r.stuck_units} ชิ้น`,
              tone: 'warning',
              at: null,
            };
          }),
        });
      }
    }

    if (sales && can('reports.read')) {
      const now = Date.now();
      const byProduct = new Map<
        string,
        { name: string; id: string; week: number; prev: number }
      >();
      for (const s of sales) {
        if (!s.product) continue;
        const r = byProduct.get(s.product.id) ?? {
          name: s.product.name,
          id: s.product.id,
          week: 0,
          prev: 0,
        };
        const age = now - new Date(s.paid_at).getTime();
        if (age <= 7 * DAY) r.week += s.quantity;
        else if (age <= 14 * DAY) r.prev += s.quantity;
        byProduct.set(s.product.id, r);
      }
      const top = [...byProduct.values()]
        .filter((r) => r.week > 0)
        .sort((x, y) => y.week - x.week)
        .slice(0, 5);
      sections.push({
        key: 'best_sellers',
        title: 'สินค้าขายดี 7 วัน',
        hint: 'เทียบกับ 7 วันก่อนหน้า · ระวังสต๊อกตัวขายดี',
        icon: 'flame',
        href: '/admin/reports',
        total: top.length,
        items: top.map((r, i) => {
          const pct = r.prev
            ? Math.round(((r.week - r.prev) / r.prev) * 100)
            : null;
          return {
            id: r.id,
            title: `${i + 1}. ${r.name}`,
            detail: `7 วันก่อนหน้า ${r.prev} ชิ้น`,
            href: `/admin/products/${r.id}`,
            status: `ขาย ${r.week} ชิ้น${pct === null ? ' · ใหม่' : ` · ${pct >= 0 ? '↑' : '↓'}${Math.abs(pct)}%`}`,
            tone: pct === null || pct >= 0 ? 'success' : 'neutral',
            at: null,
          };
        }),
      });
    }
    return sections;
  },
};

/* ---------------------------------------------------------------- queries */

async function approvalItems(can: (p: Permission) => boolean) {
  const items: WorkItem[] = [];
  const jobs: PromiseLike<void>[] = [];
  if (can('payments.manage')) {
    jobs.push(
      db()
        .from('payment_slips')
        .select(
          'id, declared_amount_satang, created_at, payment:payments(order:orders(order_no, email))',
        )
        .eq('status', 'pending')
        .order('created_at')
        .limit(LIMIT)
        .then((r) => {
          for (const s of (unwrap(r) ?? []) as unknown as {
            id: string;
            declared_amount_satang: number | null;
            created_at: string;
            payment: {
              order: { order_no: string; email: string } | null;
            } | null;
          }[])
            items.push({
              id: `slip-${s.id}`,
              title: `สลิปชำระเงิน ${s.payment?.order?.order_no ?? ''}`,
              detail: s.payment?.order?.email ?? null,
              href: '/admin/payments',
              status: 'ตรวจสลิป',
              tone: 'warning',
              at: s.created_at,
            });
        }),
    );
  }
  if (can('payments.manage') || can('wallet.manage')) {
    jobs.push(
      db()
        .from('wallet_topups')
        .select(
          'id, amount_satang, created_at, profile:profiles!wallet_topups_user_id_fkey(customer_code, display_name)',
        )
        .eq('status', 'pending')
        .order('created_at')
        .limit(LIMIT)
        .then((r) => {
          for (const t of (unwrap(r) ?? []) as unknown as {
            id: string;
            amount_satang: number;
            created_at: string;
            profile: {
              customer_code: string;
              display_name: string | null;
            } | null;
          }[])
            items.push({
              id: `topup-${t.id}`,
              title: `เติมเงิน ฿${(t.amount_satang / 100).toLocaleString('th-TH')}`,
              detail: [t.profile?.display_name, t.profile?.customer_code]
                .filter(Boolean)
                .join(' · '),
              href: '/admin/wallet',
              status: 'อนุมัติเติมเงิน',
              tone: 'warning',
              at: t.created_at,
            });
        }),
    );
  }
  if (can('reviews.moderate'))
    jobs.push(
      db()
        .from('reviews')
        .select('id, rating, created_at, product:products(name)')
        .eq('status', 'pending')
        .order('created_at')
        .limit(LIMIT)
        .then((r) => {
          for (const v of (unwrap(r) ?? []) as unknown as {
            id: string;
            rating: number;
            created_at: string;
            product: { name: string } | null;
          }[])
            items.push({
              id: `review-${v.id}`,
              title: `รีวิว ${'★'.repeat(v.rating)} ${v.product?.name ?? ''}`,
              detail: null,
              href: '/admin/reviews',
              status: 'ตรวจรีวิว',
              tone: 'info',
              at: v.created_at,
            });
        }),
    );
  if (can('rewards.manage'))
    jobs.push(
      db()
        .from('redemptions')
        .select(
          'id, stars_spent, created_at, reward:rewards(name), customer:profiles(customer_code)',
        )
        .eq('status', 'pending')
        .order('created_at')
        .limit(LIMIT)
        .then((r) => {
          for (const d of (unwrap(r) ?? []) as unknown as {
            id: string;
            stars_spent: number;
            created_at: string;
            reward: { name: string } | null;
            customer: { customer_code: string } | null;
          }[])
            items.push({
              id: `redeem-${d.id}`,
              title: `แลกรางวัล ${d.reward?.name ?? ''}`,
              detail: `${d.customer?.customer_code ?? ''} · ${d.stars_spent} ดาว`,
              href: '/admin/redemption',
              status: 'ส่งของรางวัล',
              tone: 'info',
              at: d.created_at,
            });
        }),
    );
  if (can('support.manage'))
    jobs.push(
      db()
        .from('support_tickets')
        .select(
          'id, ticket_no, subject, status, created_at, claim:warranty_claims(id, status)',
        )
        .in('status', ['open', 'in_progress'])
        .order('created_at')
        .limit(50)
        .then((r) => {
          for (const t of (unwrap(r) ?? []) as unknown as {
            id: string;
            ticket_no: string;
            subject: string;
            status: string;
            created_at: string;
            claim:
              | { id: string; status: string }
              | { id: string; status: string }[]
              | null;
          }[]) {
            const claim = Array.isArray(t.claim) ? t.claim[0] : t.claim;
            const claimOpen =
              claim && ['submitted', 'reviewing'].includes(claim.status);
            if (!claimOpen && t.status !== 'open') continue;
            items.push({
              id: `ticket-${t.id}`,
              title: `${claimOpen ? 'เคลมสินค้า' : 'แจ้งปัญหา'} ${t.ticket_no}`,
              detail: t.subject,
              href: `/admin/support/${t.id}`,
              status: claimOpen ? 'พิจารณาเคลม' : 'ตอบลูกค้า',
              tone: claimOpen ? 'danger' : 'warning',
              at: t.created_at,
            });
          }
        }),
    );
  await Promise.all(jobs);
  items.sort((x, y) => (x.at ?? '').localeCompare(y.at ?? ''));
  return { allowed: jobs.length > 0, items };
}

/** รายการที่ชำระแล้วแต่ยังไม่ส่งมอบ (ออเดอร์ processing) */
async function waitingItems() {
  const orders = (unwrap(
    await db()
      .from('orders')
      .select('id, order_no, paid_at')
      .eq('status', 'processing')
      .order('paid_at')
      .limit(300),
  ) ?? []) as { id: string; order_no: string; paid_at: string | null }[];
  if (!orders.length) return { items: [], raw: [] as WaitingRow[] };
  const byId = new Map(orders.map((o) => [o.id, o]));
  const rows = (unwrap(
    await db()
      .from('order_items')
      .select(
        'id, quantity, delivery_note, order_id, variant_id, variant:product_variants(name, sale_type, lead_days_min, lead_days_max, product:products(name))',
      )
      .in(
        'order_id',
        orders.map((o) => o.id),
      )
      .is('delivered_at', null),
  ) ?? []) as unknown as (WaitingRow & {
    variant: {
      name: string;
      sale_type: SaleType;
      lead_days_min: number | null;
      lead_days_max: number | null;
      product: { name: string } | null;
    } | null;
  })[];
  const now = Date.now();
  const items = rows.map((r) => {
    const o = byId.get(r.order_id)!;
    const paid = o.paid_at ? new Date(o.paid_at).getTime() : now;
    const lead = r.variant?.lead_days_max ?? r.variant?.lead_days_min ?? null;
    const due = lead != null ? paid + lead * DAY : Number.POSITIVE_INFINITY;
    const late = Math.floor((now - due) / DAY);
    let status = 'รอส่งมอบ';
    let tone: WorkTone = 'warning';
    if (r.delivery_note === 'made_to_order') {
      if (lead == null) status = 'กำลังทำ (ยังไม่ตั้งกำหนด)';
      else if (late > 0) {
        status = `เลยกำหนด ${late} วัน`;
        tone = 'danger';
      } else {
        status = `กำหนดส่ง ${fmtDate(new Date(due))}`;
        tone = 'info';
      }
    } else if (r.delivery_note === 'preorder') {
      status = 'พรีออเดอร์ · รอของเข้า';
      tone = 'info';
    } else if (r.delivery_note === 'awaiting_stock') {
      status = 'ของหมด · รอสต๊อก';
      tone = 'danger';
    } else if (r.delivery_note === 'paid_no_stock') {
      // แอปพรีเมียมจ่ายตรง QR/บัตร: เงินเข้าแล้วแต่ของไม่พอ → จัดการที่ /admin/premium งานค้าง
      status = 'จ่ายแล้ว · ของไม่พอ';
      tone = 'danger';
    } else if (r.delivery_note === 'provider_pending') {
      status = 'รอผู้ให้บริการออกสิทธิ์';
      tone = 'info';
    }
    return {
      note: r.delivery_note,
      due,
      item: {
        id: r.id,
        title: `${o.order_no} · ${r.variant?.product?.name ?? ''} ${r.variant?.name ?? ''} ×${r.quantity}`,
        detail:
          r.delivery_note === 'made_to_order' && lead != null
            ? `ระยะเวลาทำ ${leadText(r.variant?.lead_days_min ?? null, r.variant?.lead_days_max ?? null)}`
            : null,
        href: `/admin/orders/${r.order_id}`,
        status,
        tone,
        at: o.paid_at,
      } satisfies WorkItem,
    };
  });
  return { items, raw: rows as WaitingRow[] };
}

async function stockVariants() {
  const [rows, overview] = await Promise.all([
    db()
      .from('product_variants')
      .select(
        'id, name, sale_type, delivery_mode, stock_counter, low_stock_threshold, lead_days_min, lead_days_max, product:products!inner(id, name, status)',
      )
      .eq('active', true)
      .limit(2000),
    db().rpc('inventory_overview'),
  ]);
  if (overview.error) throw overview.error;
  const available = new Map(
    (
      (overview.data ?? []) as {
        variant_id: string;
        available: number | null;
        delivery_mode: string;
      }[]
    )
      .filter((r) => r.delivery_mode === 'inventory')
      .map((r) => [r.variant_id, Number(r.available ?? 0)]),
  );
  const all = (unwrap(rows) ?? []) as unknown as VariantRow[];
  return {
    rows: all,
    sellable: all.filter((v) => ['active', 'out_of_stock'].includes(v.product.status)),
    avail: (v: VariantRow) =>
      v.delivery_mode === 'inventory' ? (available.get(v.id) ?? 0) : v.stock_counter,
  };
}

function lowStockRows({ sellable, avail }: Awaited<ReturnType<typeof stockVariants>>) {
  return sellable
    .filter((v) => v.sale_type !== 'made_to_order')
    .map((v) => ({ v, n: avail(v) }))
    .filter(
      (x): x is { v: VariantRow; n: number } =>
        x.n !== null && x.n <= x.v.low_stock_threshold,
    )
    .sort((x, y) => x.n - y.n);
}

/** รายการขายที่ชำระแล้วในช่วง N วัน (ใช้หาตัวขายดีและสินค้าค้างสต๊อก) */
async function recentSales(days: number) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const orders = (unwrap(
    await db()
      .from('orders')
      .select('id, paid_at')
      .in('status', PAID)
      .gte('paid_at', since)
      .eq('is_test', false)
      .limit(1000),
  ) ?? []) as { id: string; paid_at: string }[];
  if (!orders.length) return [];
  const paidAt = new Map(orders.map((o) => [o.id, o.paid_at]));
  const items = (unwrap(
    await db()
      .from('order_items')
      .select(
        'order_id, variant_id, quantity, variant:product_variants(product:products(id, name))',
      )
      .in(
        'order_id',
        orders.map((o) => o.id),
      ),
  ) ?? []) as unknown as {
    order_id: string;
    variant_id: string;
    quantity: number;
    variant: { product: { id: string; name: string } | null } | null;
  }[];
  return items.map((i) => ({
    variant_id: i.variant_id,
    quantity: i.quantity,
    paid_at: paidAt.get(i.order_id)!,
    product: i.variant?.product ?? null,
  }));
}
