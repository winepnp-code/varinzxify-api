import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requirePermission, type Actor } from '../../common/guards/actor.guard';
import { errors, paginationSchema, rangeOf, pageMeta, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { readStorageUsage } from './storage.service';
import { assertUploadedFile } from '../../shared/security/upload-check';

const fields = 'path,label,folder,bytes,sha256';
type Media = { path:string;label:string;folder:string;bytes:number;sha256:string };
const folder = z.string().trim().min(1).max(60).regex(/^[\p{L}\p{M}0-9 _-]+$/u);
export const mediaService = {
  async list(actor:Actor|null, params:Record<string,unknown>) {
    requirePermission(actor,'products.manage');
    const page=paginationSchema.parse(params);
    const search=z.string().max(80).default('').parse(params.q).replace(/[%_,()*:."\\]/g,'').trim();
    let req=db().from('shop_media').select(fields,{count:'exact'}).order('created_at',{ascending:false}).range(...rangeOf(page));
    if(search) req=req.or(`label.ilike.%${search}%,folder.ilike.%${search}%`);
    const [{data,error,count},usage]=await Promise.all([req,readStorageUsage()]);
    if(error)throw error;
    return {items:(data??[]) as Media[],meta:pageMeta(page,count??0),remaining:usage.remaining_bytes};
  },
  async save(actor:Actor|null,input:unknown) {
    const a=requirePermission(actor,'products.manage');
    const row=z.object({path:z.string().max(180),folder,label:z.string().trim().min(1).max(120)}).parse(input);
    const bucket=db().storage.from('product-images');
    if (!row.path.startsWith('library/'+a.userId+'/') || !/^library\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|jpg|png|avif)$/.test(row.path)) throw errors.forbidden();
    await assertUploadedFile('product-images', row.path, { userId: a.userId }); // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    const blob=unwrap(await bucket.download(row.path),'ไฟล์รูปภาพ');
    if(!blob.size || blob.size>2097152) throw errors.badRequest('ไฟล์ต้องไม่เกิน 2 MB');
    const bytes=Buffer.from(await blob.arrayBuffer());
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const {error}=await db().from('shop_media').insert({...row,sha256,bytes:blob.size});
    if(error && error.code!=='23505')throw error;
    const saved=unwrap(await db().from('shop_media').select(fields).eq('sha256',sha256).single(),'รูปภาพ') as Media;
    if(saved.path!==row.path) await bucket.remove([row.path]);
    return saved;
  },
  async organize(actor:Actor|null,input:unknown){
    requirePermission(actor,'products.manage');
    const change=z.object({path:z.string().max(180),folder}).parse(input);
    return unwrap(await db().from('shop_media').update({folder:change.folder}).eq('path',change.path).select(fields).single(),'รูปภาพ') as Media;
  },
};
