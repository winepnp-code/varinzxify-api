import { errors } from '../../common/http/http';
import { routes } from '../../common/router/router';
import type { MeView } from '../../shared/validators/access';
import { couponService } from '../coupons';
import { notificationService } from '../notifications';
import { reviewService } from '../reviews';
import { subscriptionService } from '../subscriptions';

import { authEmailService } from './auth-email';
import {
  acceptOwnerInvitation,
  dispatchOwnerInvitation,
  pendingOwnerInvitation,
} from './owner-invitation';
import { userService } from './user.service';

/** The signed-in user's own data */
const r = routes('/me');

/** Who am I: roles and effective permissions (web uses this to show menus and guard pages) */
r.get('', async (c): Promise<MeView> => {
  const actor = await c.actor();
  if (!actor) throw errors.unauthorized();
  return {
    userId: actor.userId,
    email: actor.email,
    roles: actor.roles,
    permissions: [...actor.permissions],
    mfaRequired: actor.mfaRequired,
    ...(actor.invited ? { ownerInvitePending: await pendingOwnerInvitation(actor) } : {}),
  };
});

r.get('/profile', async (c) => userService.me(await c.actor()));
r.patch(
  '/profile',
  async (c) => userService.updateMe(await c.actor(), await c.body()),
  { rate: 'write' },
);
/** ตั้งชื่อผู้ใช้ครั้งแรก (ครั้งเดียว) */
r.post(
  '/username',
  async (c) => userService.setUsername(await c.actor(), await c.body()),
  { rate: 'write' },
);
/** ขอ URL อัปโหลดรูปโปรไฟล์ → อัปโหลดเสร็จแล้ว PATCH /me/profile { avatar_path } */
r.post(
  '/avatar/upload',
  async (c) => userService.createAvatarUpload(await c.actor(), await c.body()),
  { rate: 'write' },
);
/** เปลี่ยนรหัสผ่านเอง (ต้องใส่รหัสเดิม) — จำกัดความถี่ใน service */
r.post('/password', async (c) =>
  userService.changePassword(
    await c.actor(),
    await c.body(),
    // token ของเครื่องนี้ ใช้ออกจากระบบเครื่องอื่นหลังเปลี่ยนรหัส (เครื่องนี้ยังอยู่)
    c.request.headers.get('authorization')?.slice(7) ?? null,
  ),
);
/** ลบบัญชีของตัวเอง (ล้างข้อมูลส่วนตัว + ระงับถาวร) — จำกัดความถี่ใน service */
r.post('/delete', async (c) =>
  userService.deleteMe(await c.actor(), await c.body()),
);
r.get('/profile/history', async (c) => userService.myHistory(await c.actor()));
r.get('/coupons', async (c) => couponService.mine(await c.actor()));
r.get('/subscriptions', async (c) =>
  subscriptionService.listMine(await c.actor()),
);
r.get('/favorites', async (c) => userService.favorites(await c.actor()));
r.get('/reviews', async (c) => reviewService.listMine(await c.actor()));
r.get('/notifications', async (c) =>
  notificationService.listMine(await c.actor()),
);
r.post('/notifications/read-all', async (c) => {
  await notificationService.markAllRead(await c.actor());
  return null;
});

/** สาธารณะ: เช็กชื่อผู้ใช้ว่างไหม (หน้าสมัครสมาชิก) */
const pub = routes('/users');
pub.get('/username-available', async (c) =>
  userService.usernameAvailable(c.query, c.ip),
);

/** สาธารณะ: เข้าสู่ระบบด้วยอีเมลหรือชื่อผู้ใช้ (หน้า /login → server action loginWithPassword) · /login-username = ชื่อเดิม เก็บไว้ให้หน้าเว็บรุ่นก่อน */
const auth = routes('/auth');
auth.post('/owner-invite', async (c) => dispatchOwnerInvitation(await c.body()));
r.post('/accept-owner-invite', async (c) => acceptOwnerInvitation(await c.actor()));
auth.post('/login', async (c) => userService.login(await c.body(), c.ip));
auth.post('/login-username', async (c) =>
  userService.loginWithUsername(await c.body(), c.ip),
);

/** สาธารณะ: สมัคร / ส่งอีเมลยืนยันซ้ำ / ลืมรหัสผ่าน — API สร้างลิงก์และส่งอีเมลเอง (auth-email.ts) */
auth.post('/signup', async (c) => authEmailService.signup(await c.body(), c.ip));
auth.post('/resend', async (c) => authEmailService.resend(await c.body(), c.ip));
auth.post('/password-reset', async (c) =>
  authEmailService.passwordReset(await c.body(), c.ip),
);

export const userController = [...r.list, ...pub.list, ...auth.list];
