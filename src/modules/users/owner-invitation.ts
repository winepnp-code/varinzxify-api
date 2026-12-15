import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { emailProvider, sendAuthEmail } from '../../shared/mail/email.service';

// รับเฉพาะรหัสส่งครั้งเดียวจากผู้ติดตั้ง ไม่รับอีเมลหรือบทบาทจากคำขอ
export async function dispatchOwnerInvitation(body: unknown) {
  const { ticket } = z
    .object({ ticket: z.string().regex(/^[a-f0-9]{64}$/) })
    .strict()
    .parse(body);
  const site = new URL(env().SITE_URL);
  if (site.protocol !== 'https:' && site.hostname !== 'localhost')
    throw errors.forbidden();
  const invitation = unwrap(
    await db()
      .from('owner_invitations')
      .update({ state: 'sending', dispatch_hash: null })
      .eq('state', 'queued')
      .eq('dispatch_hash', createHash('sha256').update(ticket).digest('hex'))
      .gt('expires_at', new Date().toISOString())
      .select('id,email')
      .maybeSingle(),
  ) as { id: string; email: string } | null;
  if (!invitation) throw errors.forbidden();
  const email = invitation.email;
  const admin = db().auth.admin;
  let code = 'invite_failed';
  try {
    const redirectTo = site.origin + '/auth/accept-invite';
    const ownMail = emailProvider();
    const result = ownMail
      ? await admin.generateLink({
          type: 'invite',
          email,
          options: { redirectTo },
        })
      : await admin.inviteUserByEmail(email, { redirectTo });
    if (result.error || !result.data.user) {
      if (result.error?.status === 429) code = 'invite_rate_limited';
      else if (result.error?.code === 'email_address_not_authorized')
        code = 'invite_mail_restricted';
      else if (result.error?.code === 'email_exists')
        code = 'invite_account_exists';
      throw new Error();
    }
    if (result.data.user.email?.toLowerCase() !== email) throw new Error();
    if ('properties' in result.data) {
      const hash = z.object({ hashed_token: z.string().min(1) }).parse(result.data.properties).hashed_token;
      if (
        !hash ||
        !(await sendAuthEmail({
          to: email,
          kind: 'invite',
          link: redirectTo + '#invite=' + encodeURIComponent(hash),
        }))
      )
        throw new Error();
    }
    unwrap(
      await db()
        .from('owner_invitations')
        .update({ state: 'sent', user_id: result.data.user.id })
        .eq('id', invitation.id)
        .eq('state', 'sending')
        .select('id')
        .single(),
    );
    return { sent: true };
  } catch {
    await db()
      .from('owner_invitations')
      .update({ state: 'failed' })
      .eq('id', invitation.id)
      .eq('state', 'sending');
    throw new AppError(502, code, 'ส่งคำเชิญไม่สำเร็จ กรุณาตรวจการตั้งค่าอีเมล');
  }
}

// ใช้บอกหน้าตั้งค่าเท่านั้น การให้สิทธิ์ตรวจซ้ำในฐานด้วย AAL2 และ TOTP
export async function pendingOwnerInvitation(actor: Actor) {
  if (!actor.invited || !actor.email || actor.roles.includes('super_admin')) return false;
  const { data, error } = await db()
    .from('owner_invitations')
    .select('id')
    .eq('user_id', actor.userId)
    .eq('email', actor.email.toLowerCase())
    .eq('state', 'sent')
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

export async function acceptOwnerInvitation(actor: Actor | null) {
  const a = requireActor(actor);
  if (a.aal !== 'aal2') throw errors.forbidden();
  const accepted = unwrap(
    await db().rpc('accept_owner_invitation', { p_user: a.userId }),
  );
  return { accepted: accepted === true };
}
