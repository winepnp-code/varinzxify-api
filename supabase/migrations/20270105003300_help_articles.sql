-- ศูนย์คู่มือ: บทความที่ร้านเขียนเพิ่มเองจากหลังบ้าน (คู่มือหลักอยู่ในโค้ด varinzxify-client/src/content/guides/)
-- API: src/modules/help (README.md) · หน้าแก้: /admin/help/articles
-- blocks = รายการขั้นตอน/กล่องเตือน เป็นข้อความล้วน ตรวจรูปแบบด้วย zod ที่ API (help.dto.ts) ไม่รับ HTML
-- เดิมชื่อ 20270105003000_help_articles.sql (เลขซ้ำกับ secretary_role) → เปลี่ยนเลขแล้วเขียนให้รันซ้ำได้
-- ฐานจำลองในเครื่องที่เคยรันชื่อเดิมไปแล้วจะรันไฟล์นี้อีกรอบโดยไม่พัง
create table if not exists public.help_articles (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,59}$'),
  audience text not null check (audience in ('admin', 'customer')),
  topic text not null check (length(topic) between 1 and 30),
  title text not null check (length(btrim(title)) between 1 and 120),
  summary text not null default '' check (length(summary) <= 300),
  keywords text[] not null default '{}',
  blocks jsonb not null default '[]'::jsonb check (jsonb_typeof(blocks) = 'array'),
  status text not null default 'draft' check (status in ('draft', 'published')),
  sort integer not null default 0,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists help_articles_list_idx on public.help_articles (audience, status, sort, title);

drop trigger if exists help_articles_touch on public.help_articles;
create trigger help_articles_touch before update on public.help_articles
  for each row execute function public.touch_updated_at();
drop trigger if exists help_articles_audit on public.help_articles;
create trigger help_articles_audit
  after insert or update or delete on public.help_articles
  for each row execute function public.audit_row();

alter table public.help_articles enable row level security;
-- อ่านผ่าน API เท่านั้น (API ใช้ service_role และกรองตามผู้อ่านเอง)
drop policy if exists "rbac write" on public.help_articles;
create policy "rbac write" on public.help_articles for all
  using (public.has_permission('content.manage'))
  with check (public.has_permission('content.manage'));

revoke all on public.help_articles from anon, authenticated;
grant all on public.help_articles to service_role;
