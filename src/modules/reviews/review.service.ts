import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { assertUploadedFile } from '../../shared/security/upload-check';

export const reviewInput = z.object({
  order_item_id: z.uuid(),
  rating: z.number().int().min(1).max(5),
  body: z.string().trim().max(1000).optional(),
  image_paths: z.array(z.string().max(200)).max(3).default([]),
});

export const reviewService = {
  /** รีวิวสาธารณะ (เผยแพร่แล้วเท่านั้น) — ทุกรีวิวมาจากการซื้อจริง (Verified Purchase) */
  async listPublished(productId?: string, limit = 12) {
    let q = db()
      .from('reviews')
      .select(
        'id, rating, body, reply, replied_at, pinned, created_at, product:products(name, slug), images:review_images(storage_path)',
      )
      .eq('status', 'published')
      .order('pinned', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(Math.min(limit, 50));
    if (productId) q = q.eq('product_id', productId);
    return unwrap(await q);
  },

  /** รีวิวของผู้ใช้ปัจจุบัน (ทุกสถานะ) */
  async listMine(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('reviews')
        .select('id, rating, body, status, created_at, product:products(name)')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false }),
    ) as unknown as {
      id: string;
      rating: number;
      body: string | null;
      status: string;
      created_at: string;
      product: { name: string } | null;
    }[];
  },

  /** ส่งรีวิว → รอตรวจ (Moderation) ดาวรีวิวให้หลังอนุมัติ ไม่ขึ้นกับคะแนนที่ให้ */
  async submit(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const data = reviewInput.parse(input);
    const { data: item } = await db()
      .from('order_items')
      .select(
        'id, order:orders(user_id, status), variant:product_variants(product_id)',
      )
      .eq('id', data.order_item_id)
      .maybeSingle();
    const it = item as {
      order: { user_id: string | null; status: string };
      variant: { product_id: string };
    } | null;
    if (!it || it.order.user_id !== a.userId)
      throw errors.notFound('รายการสั่งซื้อ');
    if (it.order.status !== 'delivered')
      throw errors.unprocessable('not_delivered', 'รีวิวได้หลังได้รับสินค้าแล้ว');
    if (data.image_paths.some((p) => !p.startsWith(`${a.userId}/`)))
      throw errors.forbidden();
    // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    for (const p of data.image_paths)
      await assertUploadedFile('review-images', p, { userId: a.userId });
    const review = unwrap(
      await db()
        .from('reviews')
        .insert({
          order_item_id: data.order_item_id,
          product_id: it.variant.product_id,
          user_id: a.userId,
          rating: data.rating,
          body: data.body ?? null,
        })
        .select('id')
        .single(),
    ) as { id: string };
    if (data.image_paths.length) {
      await db()
        .from('review_images')
        .insert(
          data.image_paths.map((storage_path, sort) => ({
            review_id: review.id,
            storage_path,
            sort,
          })),
        );
    }
    return review;
  },

  /** แสดง/ซ่อนรีวิวที่ตรวจแล้ว (ไม่ให้ดาวซ้ำ — ดาวให้ครั้งเดียวตอนอนุมัติครั้งแรก) */
  async setVisibility(
    actor: Actor | null,
    reviewId: string,
    status: 'published' | 'rejected',
  ) {
    const a = requirePermission(actor, 'reviews.moderate');
    return unwrap(
      await db()
        .from('reviews')
        .update({
          status,
          moderated_by: a.userId,
          ...(status === 'rejected' ? { pinned: false } : {}),
        })
        .eq('id', reviewId)
        .neq('status', 'pending')
        .select('id, status')
        .single(),
      'รีวิว',
    ) as { id: string; status: string };
  },

  /** ร้านตอบกลับรีวิว (ว่าง = ลบคำตอบ) */
  async reply(actor: Actor | null, reviewId: string, input: unknown) {
    requirePermission(actor, 'reviews.moderate');
    const reply = z
      .object({ reply: z.string().trim().max(1000) })
      .parse(input).reply;
    return unwrap(
      await db()
        .from('reviews')
        .update({
          reply: reply || null,
          replied_at: reply ? new Date().toISOString() : null,
        })
        .eq('id', reviewId)
        .select('id, reply, replied_at')
        .single(),
      'รีวิว',
    ) as { id: string; reply: string | null; replied_at: string | null };
  },

  /** ปักหมุดรีวิวที่เผยแพร่แล้วให้แสดงก่อน */
  async pin(actor: Actor | null, reviewId: string, pinned: boolean) {
    requirePermission(actor, 'reviews.moderate');
    return unwrap(
      await db()
        .from('reviews')
        .update({ pinned })
        .eq('id', reviewId)
        .eq('status', 'published')
        .select('id, pinned')
        .single(),
      'รีวิว',
    ) as { id: string; pinned: boolean };
  },

  async moderate(
    actor: Actor | null,
    reviewId: string,
    decision: 'published' | 'rejected',
  ) {
    const a = requirePermission(actor, 'reviews.moderate');
    const review = unwrap(
      await db()
        .from('reviews')
        .update({ status: decision, moderated_by: a.userId })
        .eq('id', reviewId)
        .eq('status', 'pending')
        .select('id, user_id, product_id')
        .single(),
      'รีวิว',
    ) as { id: string; user_id: string; product_id: string };
    if (decision === 'published') {
      const { data: rules } = await db()
        .from('store_settings')
        .select('value')
        .eq('key', 'star_rules')
        .single();
      const stars = Number(
        (rules as { value: { review_stars?: number } } | null)?.value
          .review_stars ?? 0,
      );
      if (stars > 0)
        await db().rpc('stars_apply', {
          p_user: review.user_id,
          p_delta: stars,
          p_reason: 'review',
          p_ref: review.id,
        });
      await db().rpc('refresh_product_rating', {
        p_product: review.product_id,
      });
    }
    return { ok: true };
  },
};
