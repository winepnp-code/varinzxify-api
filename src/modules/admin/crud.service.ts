import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import {
  errors,
  fromDbError,
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';
import { removeOwnedFiles } from '../../shared/storage/files';

import { toCsv } from './csv';
import { getResource, type ResourceConfig } from './resources';

export { toCsv };

function resource(key: string): ResourceConfig {
  const r = getResource(key);
  if (!r) throw errors.notFound('เมนู');
  return r;
}

/** ค่าค้นหาใช้ใน PostgREST or-filter: ตัดอักขระพิเศษกัน filter injection */
const safeTerm = (q: string) =>
  q
    .replace(/[%,()*\\:."']/g, ' ')
    .trim()
    .slice(0, 60);

/**
 * slug จากชื่อ (ตัด a-z 0-9 ออกมา) · สั้นเกิน (เช่น ชื่อไทยล้วน) = <prefix>-สุ่ม · ซ้ำ = ต่อท้ายสุ่ม
 * ← save() เมื่อ resource ตั้ง autoSlug (เช่น หมวดหมู่/เครือฟอนต์) · แบบเดียวกับ fonts/font.admin.ts uniqueSlug
 */
async function autoSlug(table: string, name: string, prefix: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  const rand = () => crypto.randomUUID().slice(0, 6);
  let slug = base.length >= 2 ? base : `${prefix}-${rand()}`;
  for (let i = 0; i < 5; i++) {
    const { data, error } = await db().from(table).select('id').eq('slug', slug).limit(1);
    if (error) throw error;
    if (!data?.length) return slug;
    slug = `${base.length >= 2 ? base : prefix}-${rand()}`;
  }
  return slug;
}

/** แถวนอก scope (เช่น หมวดที่ไม่ใช่ฟอนต์ในหน้าเครือฟอนต์) = ไม่พบ */
function inScope<Q extends { eq: (column: string, value: string) => Q }>(r: ResourceConfig, q: Q): Q {
  return r.scope ? q.eq(r.scope.column, r.scope.value) : q;
}

export const crudService = {
  async list(
    actor: Actor | null,
    key: string,
    params: Record<string, unknown>,
  ) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    const page = paginationSchema.parse({ pageSize: 25, ...params });
    let q = db()
      .from(r.table)
      .select('*', { count: 'exact' })
      .order(r.order.column, {
        ascending: r.order.ascending,
        nullsFirst: false,
      })
      .range(...rangeOf(page));
    if (r.scope) q = q.eq(r.scope.column, r.scope.value);
    const term = typeof params.q === 'string' ? safeTerm(params.q) : '';
    if (term && r.search.length)
      q = q.or(r.search.map((c) => `${c}.ilike.%${term}%`).join(','));
    const { data, error, count } = await q;
    if (error) throw error;
    return {
      items: (data ?? []) as Record<string, unknown>[],
      meta: pageMeta(page, count ?? 0),
    };
  },

  async get(actor: Actor | null, key: string, id: string) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    return unwrap(
      await inScope(r, db().from(r.table).select('*').eq('id', id)).single(),
      r.label,
    ) as Record<string, unknown>;
  },

  async save(actor: Actor | null, key: string, input: unknown, id?: string) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    const data = r.schema.parse(input);
    if (r.scope) data[r.scope.column] = r.scope.value;
    if (r.autoSlug && !data.slug) {
      // แก้แถวเดิม = ไม่แตะ slug เดิม · สร้างใหม่ = สร้างจากชื่อ (ไม่ซ้ำ)
      if (id) delete data.slug;
      else data.slug = await autoSlug(r.table, String(data[r.autoSlug.from] ?? ''), r.autoSlug.prefix);
    }
    const before =
      id && r.files?.length
        ? ((
            await db()
              .from(r.table)
              .select(r.files.join(', '))
              .eq('id', id)
              .maybeSingle()
          ).data as Record<string, unknown> | null)
        : null;
    const res = id
      ? await inScope(r, db().from(r.table).update(data).eq('id', id)).select('id').single()
      : await db().from(r.table).insert(data).select('id').single();
    if (res.error?.code === '23505')
      throw errors.conflict(
        'duplicate',
        'ข้อมูลซ้ำกับรายการที่มีอยู่ (เช่น โค้ดหรือ slug)',
      );
    const saved = unwrap(res, r.label) as { id: string };
    if (before)
      await removeOwnedFiles(
        (r.files ?? [])
          .map((c) => before[c])
          .filter((v, i) => v !== data[r.files![i]!]),
      );
    await invalidate(r.invalidate);
    await r.afterSave?.();
    return saved;
  },

  /** สวิตช์ในตาราง: เปลี่ยนค่า boolean ช่องเดียว (เฉพาะฟิลด์ที่ตั้ง toggle ไว้) */
  async toggle(actor: Actor | null, key: string, id: string, input: unknown) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    const body = (input ?? {}) as { field?: unknown; value?: unknown };
    const field = r.fields.find(
      (f) => f.name === body.field && f.type === 'boolean' && f.toggle,
    );
    if (!field || typeof body.value !== 'boolean') throw errors.badRequest();
    const saved = unwrap(
      await db()
        .from(r.table)
        .update({ [field.name]: body.value })
        .eq('id', id)
        .eq(r.scope?.column ?? 'id', r.scope?.value ?? id)
        .select('id')
        .single(),
      r.label,
    ) as { id: string };
    await invalidate(r.invalidate);
    await r.afterSave?.();
    return { ...saved, [field.name]: body.value };
  },

  async remove(actor: Actor | null, key: string, id: string) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    const files =
      !r.softDeleteColumn && r.files?.length
        ? ((
            await db()
              .from(r.table)
              .select(r.files.join(', '))
              .eq('id', id)
              .maybeSingle()
          ).data as Record<string, unknown> | null)
        : null;
    const res = r.softDeleteColumn
      ? await db()
          .from(r.table)
          .update({ [r.softDeleteColumn]: false })
          .eq('id', id)
          .eq(r.scope?.column ?? 'id', r.scope?.value ?? id)
      : await db().from(r.table).delete().eq('id', id).eq(r.scope?.column ?? 'id', r.scope?.value ?? id);
    if (res.error) {
      if (res.error.code === '23503')
        throw errors.conflict(
          'in_use',
          'ลบไม่ได้เพราะมีข้อมูลอื่นใช้อยู่ ให้ปิดการใช้งานแทน',
        );
      throw fromDbError(res.error) ?? res.error;
    }
    if (files) await removeOwnedFiles(Object.values(files));
    await invalidate(r.invalidate);
  },

  async exportCsv(
    actor: Actor | null,
    key: string,
    params: Record<string, unknown>,
  ) {
    const r = resource(key);
    requirePermission(actor, r.permission);
    const rows: Record<string, unknown>[] = [];
    for (let page = 1; page <= 100; page++) {
      const { items, meta } = await this.list(actor, key, {
        ...params,
        page,
        pageSize: 100,
      });
      rows.push(...items);
      if (page >= meta.totalPages) break;
    }
    return toCsv(rows, [{ name: 'id', label: 'id' }, ...r.fields]);
  },
};
