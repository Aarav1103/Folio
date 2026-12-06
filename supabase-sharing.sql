-- Folio sharing: share a book with other people through a link.
-- Run this once in your Supabase project's SQL Editor, after supabase-schema.sql and
-- supabase-storage.sql (Dashboard -> SQL Editor -> New query -> paste -> Run). Safe to run again.
--
-- Then deploy the Edge Function in supabase/functions/book-share-file (it is what hands out a
-- short-lived download address for a shared file; see docs/ARCHITECTURE.md, section 7, "Share a book by link").
--
-- How it fits together
--   book_shares        One row per link. The title, author and cover are copied from the owner's
--                      library when the link is made, so the page behind a link can show them to
--                      someone who is not signed in.
--   book_share_claims  Who has taken a copy through a link (one row per person per link), so a
--                      link can have a limit and a person who tries again is not counted twice.
--   Functions          The only way to make, stop or look up a link. Nothing here lets a signed-in
--                      user write to book_shares directly, so limits and expiry cannot be edited.
--
-- A link never exposes the owner's private storage. The file is handed out by the Edge Function,
-- after claim_book_share has checked the link, as a signed address that works for 2 minutes.

create table if not exists public.book_shares (
  token text primary key default replace(gen_random_uuid()::text, '-', ''),
  user_id uuid not null references auth.users(id) on delete cascade,
  book_id text not null,
  title text not null,
  author text,
  cover text,
  source text,
  source_id text,
  epub_url text,
  text_url text,
  expires_at timestamptz not null,
  max_claims integer,          -- null: no limit (books from a public catalog have no file to hand out)
  claims integer not null default 0,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists book_shares_user_book_idx on public.book_shares (user_id, book_id);

create table if not exists public.book_share_claims (
  token text not null references public.book_shares(token) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  claimed_at timestamptz not null default now(),
  primary key (token, user_id)
);
create index if not exists book_share_claims_user_idx on public.book_share_claims (user_id);

alter table public.book_shares enable row level security;
alter table public.book_share_claims enable row level security;

-- A signed-in user can read their own links (to list them). Nothing else is open: links are made
-- and stopped through the functions below, and claims are only touched by claim_book_share.
revoke all on public.book_shares from anon, authenticated;
revoke all on public.book_share_claims from anon, authenticated;
grant select on public.book_shares to authenticated;

drop policy if exists "Owners see their share links" on public.book_shares;
create policy "Owners see their share links"
  on public.book_shares for select to authenticated
  using ((select auth.uid()) = user_id);

-- Makes a link for a book in the caller's library and returns its token.
-- p_days is how long it works (1 to 30). A book imported from a file must have its file in the
-- account (a file over the size limit stays on one device and cannot be shared). At most 20 links
-- can be live at once.
create or replace function public.create_book_share(p_book_id text, p_days integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  item record;
  new_token text;
begin
  if uid is null then raise exception 'not_signed_in' using errcode = '28000'; end if;
  if p_days is null or p_days < 1 or p_days > 30 then raise exception 'bad_expiry' using errcode = '22023'; end if;

  select * into item from public.collection_items where user_id = uid and book_id = p_book_id;
  if not found then raise exception 'not_in_library' using errcode = 'P0002'; end if;

  if item.source = 'import' and not exists (
    select 1 from storage.objects where bucket_id = 'books' and name = uid::text || '/' || p_book_id || '.epub'
  ) then
    raise exception 'no_file' using errcode = 'P0002';
  end if;

  if (select count(*) from public.book_shares where user_id = uid and revoked_at is null and expires_at > now()) >= 20 then
    raise exception 'too_many_links' using errcode = '54000';
  end if;

  insert into public.book_shares (user_id, book_id, title, author, cover, source, source_id, epub_url, text_url, expires_at, max_claims)
  values (uid, item.book_id, item.title, item.author, item.cover, item.source, item.source_id, item.epub_url, item.text_url,
          now() + make_interval(days => p_days), case when item.source = 'import' then 25 end)
  returning token into new_token;
  return new_token;
end;
$$;

-- Stops a link. Copies already taken through it stay with the people who took them.
create or replace function public.revoke_book_share(p_token text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.book_shares set revoked_at = now()
  where token = p_token and user_id = auth.uid() and revoked_at is null;
$$;

-- What the page behind a link shows. Anyone holding the token may ask, signed in or not. A link
-- that is unknown, stopped or past its date returns nothing (the page says the same for all three).
create or replace function public.preview_book_share(p_token text)
returns table (
  book_id text, title text, author text, cover text, source text, source_id text,
  epub_url text, text_url text, expires_at timestamptz, is_full boolean
)
language sql
security definer
set search_path = ''
as $$
  select s.book_id, s.title, s.author, s.cover, s.source, s.source_id, s.epub_url, s.text_url, s.expires_at,
         (s.max_claims is not null and s.claims >= s.max_claims)
  from public.book_shares s
  where s.token = p_token and s.revoked_at is null and s.expires_at > now();
$$;

-- Called by the Edge Function only (with the service role). Checks a link and records that p_user
-- is taking a copy. Returns { ok: true, path } with the file's place in storage, or
-- { ok: false, reason: 'gone' | 'full' }. A person who already took a copy gets it again without
-- using another place; the owner is never counted.
create or replace function public.claim_book_share(p_token text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.book_shares%rowtype;
  path text;
begin
  select * into s from public.book_shares where token = p_token for update;
  if not found or s.revoked_at is not null or s.expires_at <= now() or s.source is distinct from 'import' then
    return jsonb_build_object('ok', false, 'reason', 'gone');
  end if;
  path := s.user_id::text || '/' || s.book_id || '.epub';

  if p_user <> s.user_id and not exists (select 1 from public.book_share_claims where token = p_token and user_id = p_user) then
    if s.max_claims is not null and s.claims >= s.max_claims then
      return jsonb_build_object('ok', false, 'reason', 'full');
    end if;
    insert into public.book_share_claims (token, user_id) values (p_token, p_user);
    update public.book_shares set claims = claims + 1 where token = p_token;
  end if;
  return jsonb_build_object('ok', true, 'path', path);
end;
$$;

-- Taking a book out of the library stops its links.
create or replace function public.revoke_shares_of_removed_book()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.book_shares set revoked_at = now()
  where user_id = old.user_id and book_id = old.book_id and revoked_at is null;
  return old;
end;
$$;

drop trigger if exists collection_items_revoke_shares on public.collection_items;
create trigger collection_items_revoke_shares
  after delete on public.collection_items
  for each row execute function public.revoke_shares_of_removed_book();

-- Who may call what. New functions are open to everyone by default, so close them first.
revoke execute on function public.create_book_share(text, integer) from public, anon, authenticated;
revoke execute on function public.revoke_book_share(text) from public, anon, authenticated;
revoke execute on function public.preview_book_share(text) from public, anon, authenticated;
revoke execute on function public.claim_book_share(text, uuid) from public, anon, authenticated;
revoke execute on function public.revoke_shares_of_removed_book() from public, anon, authenticated;

grant execute on function public.create_book_share(text, integer) to authenticated;
grant execute on function public.revoke_book_share(text) to authenticated;
grant execute on function public.preview_book_share(text) to anon, authenticated;
grant execute on function public.claim_book_share(text, uuid) to service_role;
