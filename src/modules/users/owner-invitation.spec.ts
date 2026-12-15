import { expect, it } from 'vitest';
import { useMemoryDb } from '../../database/local/local-database';
import {
  acceptOwnerInvitation,
  dispatchOwnerInvitation,
} from './owner-invitation';

it('คำเชิญเจ้าของใช้ได้ครั้งเดียว เฉพาะบัญชีที่ยืนยันอีเมล รหัสผ่านและ TOTP แล้ว', async () => {
  await expect(acceptOwnerInvitation(null)).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    acceptOwnerInvitation({
      userId: 'x',
      email: null,
      roles: [],
      permissions: new Set(),
      mfaRequired: false,
      aal: 'aal1',
    }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    dispatchOwnerInvitation({ email: 'x@test.local', ticket: 'a'.repeat(64) }),
  ).rejects.toThrow();
  const db = await useMemoryDb();
  try {
    await db.exec(`
      alter table auth.users add column email_confirmed_at timestamptz, add column deleted_at timestamptz, add column encrypted_password text;
      create table auth.mfa_factors(user_id uuid, status text, factor_type text);
      insert into auth.users(email) values('invite@test.local'),('another@test.local');
      insert into public.owner_invitations(email,user_id,state) select email,id,'sent' from auth.users where email='invite@test.local';
    `);
    const accept = async (email = 'invite@test.local') =>
      (
        await db.query<{ ok: boolean }>(
          'select public.accept_owner_invitation(id) ok from auth.users where email=$1',
          [email],
        )
      ).rows[0]!.ok;
    expect(await accept()).toBe(false);
    await db.exec(
      "update auth.users set email_confirmed_at=now(), encrypted_password='test' where email='invite@test.local'",
    );
    expect(await accept()).toBe(false);
    await db.exec(
      "insert into auth.mfa_factors select id,'verified','totp' from auth.users",
    );
    expect(await accept('another@test.local')).toBe(false);
    expect(await accept()).toBe(true);
    expect(await accept()).toBe(false);
    expect(
      (
        await db.query(
          "select id from public.audit_logs where action='owner.invitation.accepted'",
        )
      ).rows,
    ).toHaveLength(1);
  } finally {
    await db.close();
  }
}, 30000);
