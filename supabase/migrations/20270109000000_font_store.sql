-- ร้านขายฟอนต์ + ใบอนุญาต (ใบรับรองสิทธิ์) → อ่าน src/modules/fonts/README.md
--   สินค้าฟอนต์ยังเป็น products.kind = 'font' · แพ็กเกจ (variants) แต่ละตัว = ประเภทสิทธิ์ (variant.code = font_license_tiers.code)
--   เครือ (family) = หมวด categories ที่ kind = 'font' (เพิ่มสีวงกลม)
--   จ่ายเงินแล้ว → API เรียก issue_font_licenses() (orders/order.fulfillment.ts) → ลูกค้าโหลดไฟล์ + ใบรับรอง PDF ที่ /account/fonts

-- สีวงกลมเครือบนหน้า /fonts (ชื่อ token pastel ของธีม: varinzxify-client/src/styles/globals.css)
alter table public.categories add column if not exists color text
  check (color is null or color in ('pink', 'lavender', 'mint', 'peach', 'sky'));

-- ไฟล์ฟอนต์ 3 ที่:
--   font-previews (สาธารณะ) ไฟล์ตัวอย่างสำหรับทดลองพิมพ์ ใครก็โหลดได้ → แอดมินควรอัปไฟล์ตัวอย่าง ไม่ใช่ไฟล์ขาย
--   font-files (ส่วนตัว) ไฟล์ขายจริง เปิดได้ผ่าน signed URL ที่ API ออกให้เจ้าของใบอนุญาตเท่านั้น
--   font-licenses (ส่วนตัว) ใบรับรองสิทธิ์ PDF
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('font-previews', 'font-previews', true, 10485760,
    array['font/ttf', 'font/otf', 'font/woff', 'font/woff2', 'application/octet-stream']),
  ('font-files', 'font-files', false, 52428800,
    array['font/ttf', 'font/otf', 'font/woff', 'font/woff2', 'application/zip', 'application/octet-stream']),
  ('font-licenses', 'font-licenses', false, 2097152, array['application/pdf'])
on conflict (id) do nothing;

-- ประเภทสิทธิ์กลาง (ตั้งครั้งเดียวที่ /admin/r/font_license_tiers) · rank สูง = สิทธิ์กว้างกว่า (ใช้ตอนอัปเกรด)
create table public.font_license_tiers (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z0-9_]{2,30}$'),
  name text not null check (char_length(name) between 1 and 80),
  emoji text check (emoji is null or char_length(emoji) <= 8),
  audience text check (audience is null or char_length(audience) <= 200),  -- เหมาะกับใคร
  usage text check (usage is null or char_length(usage) <= 500),           -- การใช้งาน
  conditions text check (conditions is null or char_length(conditions) <= 500), -- เงื่อนไข
  devices integer check (devices is null or devices between 1 and 999),   -- ติดตั้งได้กี่เครื่อง (ว่าง = ไม่ระบุ)
  rank integer not null default 0,
  recommended boolean not null default false,
  active boolean not null default true,
  sort integer not null default 0,
  created_at timestamptz not null default now()
);

insert into public.font_license_tiers (code, name, emoji, audience, usage, conditions, devices, rank, recommended, sort) values
  ('personal', 'Personal Use ใช้ส่วนตัว (บุคคลทั่วไป)', '👤', 'บุคคลทั่วไป / นักเรียน-นักศึกษา',
    'ใช้เรียน, จดโน้ต, ตกแต่งรูปส่วนตัว',
    'ใช้งานได้ 1 คนเท่านั้น ❌ ห้ามใช้สร้างรายได้ หรือเพิ่มยอด Engagement เชิงพาณิชย์ทุกรูปแบบ', 1, 10, false, 1),
  ('commercial', 'Commercial Use ใช้เชิงพาณิชย์ (บุคคลทั่วไป)', '🧑‍💼', 'พ่อค้าแม่ค้า / ครีเอเตอร์ / นายหน้า',
    'ใช้ทำคอนเทนต์ลงเพจ/ช่องตัวเอง, แม่ค้าออนไลน์, ยิงแอดโฆษณา, ฟรีแลนซ์รับงานทั่วไป',
    'ใช้งานได้ 1 คน (1 email) เท่านั้น', 1, 20, true, 2),
  ('freelance', 'Freelance Use ฟรีแลนซ์ (บุคคลทั่วไป)', '🧑‍💻', 'ฟรีแลนซ์สายรับงานองค์กร/บริษัท',
    'สำหรับฟรีแลนซ์ (1 คน) ที่ต้องออกแบบงานส่งต่อให้บริษัท, หจก. หรือองค์กร',
    'ติดตั้งได้ไม่เกิน 5 เครื่อง', 5, 30, false, 3),
  ('company', 'Company Use (บริษัท/นิติบุคคล)', '🏢', 'บริษัท/หจก. ใช้เองภายใน',
    'ใช้ในนามบริษัท ทำสื่อโฆษณา โปรโมทสินค้า หรือคอนเทนต์ของบริษัทตัวเอง',
    'ติดตั้งได้ไม่เกิน 5 เครื่อง ❌ ห้ามนำไปรับจ้างออกแบบให้คนอื่น', 5, 40, false, 4),
  ('company_org', 'Company & Organization Use', '🏛️', 'บริษัทสายเอเจนซี่ / รับจ้างผลิต',
    'ใช้ในนามบริษัท เพื่อรับจ้างออกแบบภาพนิ่งส่งต่อให้ลูกค้า/บริษัทอื่น',
    'ติดตั้งได้ไม่เกิน 5 เครื่อง', 5, 50, false, 5),
  ('webfont', 'Webfont & Sticker LINE', '🖥️', '✅ สำหรับฝังเว็บ ✅ สติกเกอร์ไลน์ โดยเฉพาะ',
    'นำไปทำสติกเกอร์ไลน์เพื่อจำหน่าย/อนุญาตให้ส่งต่อไฟล์ฟอนต์ผ่านระบบเป็นข้อความ (HTML/CSS) บนหน้าเว็บ',
    'ใช้งานทั้งบุคคลทั่วไป/บริษัท/นิติบุคคล ✅ ชำระครั้งเดียวจบ (One-time purchase) ใช้ได้ 1 โดเมน หรือใช้ในนาม 1 แบรนด์', null, 60, false, 6);

-- ข้อมูลเฉพาะฟอนต์ (1 แถวต่อสินค้า) · is_bundle = ชุดฟอนต์ (ฟอนต์ในชุดอยู่ใน font_bundle_items)
create table public.font_details (
  product_id uuid primary key references public.products (id) on delete cascade,
  preview_path text check (preview_path is null or preview_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(ttf|otf|woff|woff2)$'),
  file_path text check (file_path is null or file_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(ttf|otf|woff|woff2|zip)$'),
  file_name text check (file_name is null or char_length(file_name) <= 120), -- ชื่อไฟล์ตอนลูกค้าโหลด
  file_size bigint,
  file_format text not null default '.TTF' check (char_length(file_format) <= 40),
  compatible_apps text not null default 'Photoshop, Illustrator, Figma, Canva, Word, ฯลฯ' check (char_length(compatible_apps) <= 200),
  tags text[] not null default '{}' check (cardinality(tags) <= 20),
  sample_text text check (sample_text is null or char_length(sample_text) <= 80),
  is_bundle boolean not null default false,
  updated_at timestamptz not null default now()
);

create table public.font_bundle_items (
  bundle_id uuid not null references public.products (id) on delete cascade,
  font_id uuid not null references public.products (id) on delete cascade,
  sort integer not null default 0,
  primary key (bundle_id, font_id),
  check (bundle_id <> font_id)
);
create index font_bundle_items_font_idx on public.font_bundle_items (font_id);

-- ใบอนุญาต: 1 ใบต่อ (รายการสั่งซื้อ × ฟอนต์ × ลำดับจำนวน) · ชุดฟอนต์ได้ใบละฟอนต์ (bundle_id บอกว่ามาจากชุดไหน)
create sequence public.font_license_seq;
create table public.font_licenses (
  id uuid primary key default gen_random_uuid(),
  license_no text not null unique,
  order_id uuid not null references public.orders (id) on delete cascade,
  order_item_id uuid not null references public.order_items (id) on delete cascade,
  seq integer not null default 1,
  user_id uuid references public.profiles (id) on delete set null,
  email text not null,
  product_id uuid not null references public.products (id),
  bundle_id uuid references public.products (id),
  tier_code text not null,
  -- เงื่อนไข ณ วันซื้อ (แอดมินแก้ประเภทสิทธิ์ทีหลัง ใบเดิมไม่เปลี่ยน)
  tier_snapshot jsonb not null,
  paid_satang bigint not null default 0,
  holder_name text check (holder_name is null or char_length(holder_name) between 2 and 120),
  holder_locked_at timestamptz,
  -- รหัสสุ่มสำหรับลิงก์/QR หน้าตรวจสอบ (/fonts/verify/<token>) เดาไม่ได้
  verify_token text not null unique
    default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')),
  status text not null default 'active' check (status in ('active', 'upgraded', 'revoked')),
  upgraded_to uuid references public.font_licenses (id),
  revoke_reason text check (revoke_reason is null or char_length(revoke_reason) <= 300),
  revoked_at timestamptz,
  pdf_path text,
  download_count integer not null default 0,
  last_download_at timestamptz,
  issued_at timestamptz not null default now(),
  unique (order_item_id, product_id, seq)
);
create index font_licenses_user_idx on public.font_licenses (user_id, issued_at desc);
create index font_licenses_product_idx on public.font_licenses (product_id);

alter table public.font_license_tiers enable row level security;
alter table public.font_details enable row level security;
alter table public.font_bundle_items enable row level security;
alter table public.font_licenses enable row level security;
create policy "public read" on public.font_license_tiers for select using (active);
create policy "public read" on public.font_bundle_items for select using (true);
-- font_details มี path ไฟล์ขาย → ไม่เปิดให้อ่านตรง (API ส่งเฉพาะช่องที่หน้าร้านต้องใช้)
create policy "own" on public.font_licenses for select
  using (user_id = (select auth.uid()) or public.has_permission('orders.manage'));

/*
 * ออกใบอนุญาตให้คำสั่งซื้อที่จ่ายแล้ว (เรียกซ้ำได้ ไม่ออกใบซ้ำ) ← API fonts/font.service.ts issueForOrder()
 *  - เฉพาะแพ็กเกจที่ code ตรงกับประเภทสิทธิ์ (แพ็กเกจอื่นของฟอนต์ยังใช้การส่งอีเมลแบบเดิม confirm_font_email_sent)
 *  - ชุดฟอนต์ → ออกใบให้ทุกฟอนต์ในชุด
 *  - ทุกฟอนต์มีไฟล์ขายแล้ว → ปิดรายการเป็นส่งแล้ว (font_license_issued) · ยังไม่มีไฟล์ = ใบออกแล้วแต่รอแอดมินอัปไฟล์
 * คืนจำนวนใบที่ออกใหม่
 */
create function public.issue_font_licenses(p_order uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  r record;
  f record;
  v_tier public.font_license_tiers%rowtype;
  v_ready boolean;
  v_fonts integer;
  v_new integer := 0;
  v_rows integer;
  n integer;
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found or v_order.paid_at is null or v_order.status not in ('paid', 'processing', 'delivered') then
    return 0;
  end if;

  for r in
    select i.id, i.quantity, i.unit_price_satang, i.delivered_at, i.delivery_note,
           v.code as tier_code, p.id as product_id, coalesce(d.is_bundle, false) as is_bundle
      from public.order_items i
      join public.product_variants v on v.id = i.variant_id
      join public.products p on p.id = v.product_id
      left join public.font_details d on d.product_id = p.id
     where i.order_id = p_order and p.kind = 'font'
       and (i.delivery_note is null or i.delivery_note = 'font_license_issued')
     for update of i
  loop
    select * into v_tier from public.font_license_tiers where code = r.tier_code;
    if not found then continue; end if;

    v_ready := true;
    v_fonts := 0;
    for f in
      select x.font_id, fd.file_path,
             count(*) over () as total
        from (
          select r.product_id as font_id, 0 as sort where not r.is_bundle
          union all
          select b.font_id, b.sort from public.font_bundle_items b where r.is_bundle and b.bundle_id = r.product_id
        ) x
        left join public.font_details fd on fd.product_id = x.font_id
       order by x.sort
    loop
      v_fonts := v_fonts + 1;
      if f.file_path is null then v_ready := false; end if;
      for n in 1..r.quantity loop
        insert into public.font_licenses (
          license_no, order_id, order_item_id, seq, user_id, email, product_id, bundle_id,
          tier_code, tier_snapshot, paid_satang
        ) values (
          'VZF-' || to_char(now() at time zone 'Asia/Bangkok', 'YYYY') || '-'
            || lpad(nextval('public.font_license_seq')::text, 6, '0'),
          p_order, r.id, n, v_order.user_id, v_order.email, f.font_id,
          case when r.is_bundle then r.product_id end,
          v_tier.code,
          jsonb_build_object(
            'name', v_tier.name, 'emoji', v_tier.emoji, 'audience', v_tier.audience,
            'usage', v_tier.usage, 'conditions', v_tier.conditions, 'devices', v_tier.devices,
            'rank', v_tier.rank
          ),
          r.unit_price_satang / f.total
        )
        on conflict (order_item_id, product_id, seq) do nothing;
        get diagnostics v_rows = row_count;
        v_new := v_new + v_rows;
      end loop;
    end loop;

    if v_fonts > 0 and v_ready and r.delivered_at is null then
      update public.order_items set delivered_at = now(), delivery_note = 'font_license_issued' where id = r.id;
    end if;
  end loop;

  if v_order.status in ('paid', 'processing')
     and not exists (select from public.order_items where order_id = p_order and delivered_at is null) then
    update public.orders set status = 'delivered', delivered_at = now() where id = p_order;
  end if;

  if v_new > 0 and v_order.user_id is not null then
    insert into public.notifications (user_id, type, title, body, link)
      values (v_order.user_id, 'order', 'ใบอนุญาตฟอนต์พร้อมแล้ว',
              'ดาวน์โหลดไฟล์ฟอนต์และใบรับรองสิทธิ์ได้ที่คลังฟอนต์ของฉัน', '/account/fonts');
  end if;
  return v_new;
end;
$$;
revoke all on function public.issue_font_licenses(uuid) from public, anon, authenticated;
grant execute on function public.issue_font_licenses(uuid) to service_role;
