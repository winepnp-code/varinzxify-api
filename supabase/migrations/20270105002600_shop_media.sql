-- เก็บเฉพาะรูปที่เตรียมเผยแพร่ในร้าน รหัสไฟล์ตรวจรูปซ้ำหลังแปลงแล้ว
alter table public.categories add column if not exists image_path text;
create table public.shop_media (
  path text primary key check (path ~ '^library/[0-9a-f-]{36}/[0-9a-f-]{36}\.(webp|jpg|avif|png)$'),
  label text not null,
  folder text not null,
  sha256 text not null unique,
  bytes integer not null check (bytes between 1 and 2097152),
  created_at timestamptz not null default now()
);
alter table public.shop_media enable row level security;
revoke all on public.shop_media from public,anon,authenticated;
grant select,insert,update,delete on public.shop_media to service_role;
create index shop_media_recent on public.shop_media(created_at desc);
