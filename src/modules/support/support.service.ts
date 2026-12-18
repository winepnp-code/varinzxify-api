import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import { ticketInput } from './dtos/support.dto';
import { assertUploadedFile } from '../../shared/security/upload-check';

export const supportService = {
  /** แจ้งปัญหา / แจ้งเคลมตามเงื่อนไขรับประกัน */
  async create(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const limit = await rateLimit('claim', a.userId);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = ticketInput.parse(input);

    let orderId = data.order_id ?? null;
    if (data.order_item_id) {
      const { data: item } = await db()
        .from('order_items')
        .select(
          'id, order_id, delivered_at, order:orders(user_id, status), variant:product_variants(warranty_days)',
        )
        .eq('id', data.order_item_id)
        .maybeSingle();
      const it = item as {
        order_id: string;
        delivered_at: string | null;
        order: { user_id: string | null };
        variant: { warranty_days: number | null };
      } | null;
      if (!it || it.order.user_id !== a.userId)
        throw errors.notFound('รายการสั่งซื้อ');
      if (data.type === 'warranty') {
        const days = it.variant.warranty_days ?? 0;
        const deadline = it.delivered_at
          ? new Date(it.delivered_at).getTime() + days * 86_400_000
          : 0;
        if (!it.delivered_at || Date.now() > deadline)
          throw errors.unprocessable(
            'warranty_expired',
            'รายการนี้พ้นระยะรับประกันแล้ว',
          );
      }
      orderId = it.order_id;
    }
    if (
      data.attachment_path &&
      !data.attachment_path.startsWith(`${a.userId}/`)
    )
      throw errors.forbidden();
    // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    if (data.attachment_path)
      await assertUploadedFile('support-attachments', data.attachment_path, {
        userId: a.userId,
        allowPdf: true,
      });

    const ticket = unwrap(
      await db()
        .from('support_tickets')
        .insert({
          user_id: a.userId,
          email: a.email ?? '',
          order_id: orderId,
          subject: data.subject,
        })
        .select('id, ticket_no')
        .single(),
    ) as { id: string; ticket_no: string };
    await db()
      .from('support_messages')
      .insert({
        ticket_id: ticket.id,
        author_id: a.userId,
        body: data.body,
        attachment_path: data.attachment_path ?? null,
      });
    if (data.type === 'warranty' && data.order_item_id) {
      await db()
        .from('warranty_claims')
        .insert({ ticket_id: ticket.id, order_item_id: data.order_item_id });
    }
    return ticket;
  },

  async listMine(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('support_tickets')
        .select(
          'id, ticket_no, subject, status, created_at, updated_at, claim:warranty_claims(status)',
        )
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(50),
    );
  },

  async reply(actor: Actor | null, ticketId: string, body: string) {
    const a = requireActor(actor);
    const isStaff = a.permissions.has('support.manage');
    const { data: t } = await db()
      .from('support_tickets')
      .select('id, user_id')
      .eq('id', ticketId)
      .maybeSingle();
    const ticket = t as { id: string; user_id: string | null } | null;
    if (!ticket || (!isStaff && ticket.user_id !== a.userId))
      throw errors.notFound('รายการแจ้งปัญหา');
    const text = z.string().trim().min(1).max(4000).parse(body);
    await db().from('support_messages').insert({
      ticket_id: ticketId,
      author_id: a.userId,
      is_staff: isStaff,
      body: text,
    });
    await db()
      .from('support_tickets')
      .update({ status: isStaff ? 'waiting_customer' : 'open' })
      .eq('id', ticketId);
    if (isStaff && ticket.user_id) {
      await db().from('notifications').insert({
        user_id: ticket.user_id,
        type: 'support',
        title: 'ทีมงานตอบกลับรายการแจ้งปัญหา',
        link: `/account/claims`,
      });
    }
    return { ok: true };
  },

  async updateClaim(
    actor: Actor | null,
    claimId: string,
    status: 'reviewing' | 'approved' | 'replaced' | 'refunded' | 'rejected',
    note?: string,
  ) {
    requirePermission(actor, 'support.manage');
    unwrap(
      await db()
        .from('warranty_claims')
        .update({ status, resolution_note: note ?? null })
        .eq('id', claimId)
        .select('id')
        .single(),
      'รายการเคลม',
    );
    return { ok: true };
  },
};
