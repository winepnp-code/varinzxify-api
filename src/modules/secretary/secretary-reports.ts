import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { db } from '../../database/supabase.service';
import { bangkokDay } from '../admin/dashboard-math';
import { opsService } from '../admin/operations.service';
import { worklistService } from '../admin/worklist.service';

export const salesPeriod = z.enum(['today', 'yesterday', 'week', 'month']);
type Period = z.infer<typeof salesPeriod>;
type Request = {
  sales?: Period;
  orders?: boolean;
  stock?: boolean;
  orderNo?: string;
};

// จับคำถามประจำในระบบร้านก่อนเสมอ เลขออเดอร์ไม่ต้องออกไปที่โมเดล
export function storeRequest(message: string): Request | null {
  const text = message.toLowerCase().replace(/\s+/g, '');
  const orderNo = text.match(/vzx\d{6}[a-f0-9]{6}/i)?.[0].toUpperCase();
  const all = /สรุปร้าน|สรุปภาพรวม|ภาพรวมร้าน/.test(text);
  const sales =
    all || /ยอดขาย|ยอดวันนี้|รายได้|ขายได้|ขายไป|กำไร|ยอดรวม|sales/.test(text);
  const orders =
    all ||
    !!orderNo ||
    /ออ(?:ร์)?เดอ|ออเด้อร์|คำสั่งซื้อ|รอส่ง|รอจัดส่ง|ค้างส่ง|orders?/.test(text);
  const stock =
    all ||
    /สต[็๊]?อ[กค]|คลังสินค้า|ของหมด|ของเหลือ|ใกล้หมด|ต้องเติมของ|stock/.test(text);
  if (!sales && !orders && !stock) return null;
  const period = /เมื่อวาน/.test(text)
    ? 'yesterday'
    : /7วัน|๗วัน|เจ็ดวัน/.test(text)
      ? 'week'
      : /เดือนนี้/.test(text)
        ? 'month'
        : 'today';
  return { sales: sales ? period : undefined, orders, stock, orderNo };
}

// โมเดลเลือกได้แค่ชื่อรายงาน ผลลัพธ์ไม่ใช่คำสั่ง SQL, URL หรือหลักฐานยืนยันการเปิดยอดเงิน
export const reportInstruction =
  ' หากผู้ดูแลต้องการดูข้อมูลจริง ให้ตอบเพียงรหัสเดียวตามงาน REPORT:today (ยอดขายวันนี้), REPORT:yesterday (เมื่อวาน), REPORT:week (ย้อนหลัง 7 วัน), REPORT:month (เดือนนี้), REPORT:orders (งานส่งมอบ), REPORT:stock (เช็กของ), REPORT:all (สรุปร้าน) ห้ามสมมติตัวเลขหรือสถานะร้านเอง';

export function modelRequest(answer: string): Request | null {
  if (answer === 'REPORT:all')
    return { sales: 'today', orders: true, stock: true };
  if (answer === 'REPORT:orders') return { orders: true };
  if (answer === 'REPORT:stock') return { stock: true };
  if (!answer.startsWith('REPORT:')) return null;
  const period = salesPeriod.safeParse(answer.slice(7));
  return period.success ? { sales: period.data } : null;
}

// ใช้รายงานเดียวกับ /admin/reports นับเฉพาะยอดขายจริง ไม่รวมยอดเติมเงิน
export async function salesSummary(
  actor: Actor,
  period: Period,
  now = Date.now(),
) {
  requirePermission(actor, 'reports.financial');
  const day = (back: number) => bangkokDay(new Date(now - back * 86_400_000));
  const to = day(period === 'yesterday' ? 1 : 0);
  const from =
    period === 'month'
      ? `${to.slice(0, 7)}-01`
      : period === 'week'
        ? day(6)
        : to;
  const { daily } = await opsService.salesReport(actor, { from, to });
  const sales = daily.reduce((sum, row) => sum + Number(row.sales_satang), 0);
  const cost = daily.reduce((sum, row) => sum + Number(row.cost_satang), 0);
  return {
    from,
    to,
    sales,
    profit: daily.some((row) => row.cost_satang == null) ? null : sales - cost,
    orders: daily.reduce((sum, row) => sum + Number(row.orders), 0),
  };
}

const orderStatuses: Record<string, string> = {
  pending: 'รอชำระเงิน',
  paid: 'ชำระเงินแล้ว',
  processing: 'กำลังดำเนินการ',
  delivered: 'ส่งมอบแล้ว',
  failed: 'ไม่สำเร็จ',
  expired: 'หมดอายุ',
  cancelled: 'ยกเลิกแล้ว',
  refunded: 'คืนเงินแล้ว',
};

async function orderSummary(actor: Actor, orderNo?: string) {
  requirePermission(actor, 'orders.manage');
  // เลือกเฉพาะเลขและสถานะ ไม่อ่านอีเมล ข้อมูลชำระเงิน หรือรหัสสินค้าที่ส่งให้ลูกค้า
  if (orderNo) {
    const { data, error } = await db()
      .from('orders')
      .select('status')
      .eq('is_test', false)
      .eq('order_no', orderNo)
      .maybeSingle();
    if (error) throw error;
    return data
      ? `${orderNo} · ${orderStatuses[data.status] ?? data.status}`
      : `ไม่พบคำสั่งซื้อ ${orderNo}`;
  }
  const [pending, processing] = await Promise.all([
    db()
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('is_test', false)
      .eq('status', 'pending'),
    db()
      .from('orders')
      .select('order_no', { count: 'exact' })
      .eq('is_test', false)
      .eq('status', 'processing')
      .order('paid_at')
      .limit(3),
  ]);
  if (pending.error) throw pending.error;
  if (processing.error) throw processing.error;
  const oldest = processing.data?.map((row) => row.order_no).join(', ');
  return [
    `ออเดอร์ตอนนี้ · รอชำระเงิน ${pending.count ?? 0} ออเดอร์ · กำลังดำเนินการ ${processing.count ?? 0} ออเดอร์`,
    ...(oldest ? [`คิวที่รอนานสุดตามเวลาชำระเงิน · ${oldest}`] : []),
  ].join('\n');
}

async function stockSummary(actor: Actor) {
  const [counts, examples] = await Promise.all([
    worklistService.counts(actor),
    worklistService.lowStockExamples(actor),
  ]);
  return [
    `สต็อกตอนนี้ · หมดหรือใกล้หมด ${counts.low_stock} แพ็กเกจ · ค้างสต็อก ${counts.stuck_stock} แพ็กเกจ`,
    ...examples
      .slice(0, counts.low_stock)
      .map(
        (row) =>
          `• ${row.name} · ${row.available > 0 ? `เหลือ ${row.available}` : 'หมด'}${row.preorder ? ' (พรีออเดอร์)' : ''}`,
      ),
  ].join('\n');
}

// ตอบแยกตามสิทธิ์รายเมนู ไม่แทนข้อมูลที่ห้ามอ่านด้วยเลขศูนย์
export async function storeReply(actor: Actor, request: Request) {
  const sources: string[] = [];
  const links: ('orders' | 'stock')[] = [];
  const sections: (string | Promise<string>)[] = [];
  let financial: Period | undefined;
  if (request.orders) {
    if (actor.permissions.has('orders.manage')) {
      sections.push(orderSummary(actor, request.orderNo));
      sources.push('คำสั่งซื้อ');
      links.push('orders');
    } else sections.push('บัญชีนี้ไม่มีสิทธิ์ดูคำสั่งซื้อ');
  }
  if (request.stock) {
    if (actor.permissions.has('inventory.manage')) {
      sections.push(stockSummary(actor));
      sources.push('คลังสินค้า');
      links.push('stock');
    } else sections.push('บัญชีนี้ไม่มีสิทธิ์ดูสต็อก');
  }
  if (request.sales) {
    if (
      actor.permissions.has('reports.read') &&
      actor.permissions.has('reports.financial')
    ) {
      financial = request.sales;
      sections.push('กดยืนยันเพื่อดูยอดขาย กำไรขั้นต้น และจำนวนออเดอร์ที่ชำระแล้ว');
    } else sections.push('บัญชีนี้ไม่มีสิทธิ์ดูรายงานการเงิน');
  }
  return {
    mode: 'work' as const,
    answer: (await Promise.all(sections)).join('\n\n'),
    sources,
    links,
    financial,
  };
}
