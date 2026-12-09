-- Supabase Storage: bucket + policy (รันบน Supabase เท่านั้น)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('product-images', 'product-images', true, 2097152, array['image/webp', 'image/avif', 'image/png', 'image/jpeg']),
  ('review-images', 'review-images', true, 2097152, array['image/webp', 'image/png', 'image/jpeg']),
  ('payment-slips', 'payment-slips', false, 5242880, array['image/png', 'image/jpeg', 'image/webp']),
  ('support-attachments', 'support-attachments', false, 5242880, array['image/png', 'image/jpeg', 'image/webp', 'application/pdf'])
on conflict (id) do nothing;

-- รูปสินค้า: อ่านสาธารณะ เขียนได้เฉพาะผู้มีสิทธิ์จัดการสินค้า
create policy "product images write" on storage.objects for all to authenticated
  using (bucket_id = 'product-images' and public.has_permission('products.manage'))
  with check (bucket_id = 'product-images' and public.has_permission('products.manage'));

-- ไฟล์ส่วนตัว: path ต้องขึ้นต้นด้วย <user_id>/ — เปิดดูผ่าน signed URL ที่ backend ออกให้เท่านั้น
create policy "own private upload" on storage.objects for insert to authenticated
  with check (bucket_id in ('payment-slips', 'support-attachments', 'review-images')
              and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own private read" on storage.objects for select to authenticated
  using (bucket_id in ('payment-slips', 'support-attachments')
         and ((storage.foldername(name))[1] = (select auth.uid())::text
              or public.has_permission('payments.manage') or public.has_permission('support.manage')));
