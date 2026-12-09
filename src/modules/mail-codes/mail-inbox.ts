/**
 * กล่องอีเมลของร้าน (IMAP) ที่บริการต่างๆ ส่งรหัสยืนยันมา
 *
 *   ข้อมูลเชื่อมต่อ: ตาราง mail_inbox (ตั้งในหลังบ้าน /admin/mail-codes · รหัสผ่านเข้ารหัส · บันทึกแล้วล็อก)
 *   ค้นอีเมล: searchMail() → ImapFlow ค้นตามผู้รับ (To / Delivered-To / Cc) ช่วงเวลาล่าสุด → แปลงด้วย postal-mime
 *
 * Gmail: เปิด IMAP + ใช้ "รหัสผ่านแอป" (App password) · host imap.gmail.com พอร์ต 993
 * ถ้าใช้โดเมนตัวเองแบบ catch-all (ทุกอีเมล @ร้าน เข้ากล่องเดียว) ระบบค้นด้วยอีเมลผู้รับได้เลย
 * ใช้ที่: mail-code.service.ts · ห้ามส่งค่าจากไฟล์นี้ไปหน้าเว็บ (ยกเว้น status ที่ปิดบังแล้ว)
 */
import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';

import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret } from '../../shared/security/services/crypto.service';

export type InboxRow = {
  id: string;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password_enc: string;
  mailbox: string;
  locked: boolean;
  locked_at: string | null;
  updated_at: string;
};

/** อีเมล 1 ฉบับ (เฉพาะส่วนที่ใช้หารหัส) */
export type MailMessage = {
  from: string;
  subject: string;
  text: string;
  html: string;
  date: Date;
};

export type MailQuery = { email: string; since: Date };
export type MailSource = (q: MailQuery) => Promise<MailMessage[]>;

export async function inboxRow(): Promise<InboxRow | null> {
  const { data, error } = await db()
    .from('mail_inbox')
    .select('*')
    .eq('id', 'main')
    .maybeSingle();
  if (error) throw error;
  return (data as InboxRow | null) ?? null;
}

// เทสต์แทนกล่องอีเมลจริงได้ (local-supabase.spec.ts)
let override: MailSource | null = null;
export function setMailSourceForTest(fn: MailSource | null) {
  override = fn;
}

/** อ่านอีเมลล่าสุดที่ส่งถึง q.email ตั้งแต่ q.since (สูงสุด 15 ฉบับล่าสุด) */
export async function searchMail(q: MailQuery): Promise<MailMessage[]> {
  if (override) return override(q);
  const row = await inboxRow();
  if (!row) throw new Error('mail_inbox_missing');
  const client = new ImapFlow({
    host: row.host,
    port: row.port,
    secure: row.secure,
    auth: {
      user: row.username,
      pass: decryptSecret(
        row.password_enc,
        requireEnv('INVENTORY_ENCRYPTION_KEY'),
      ),
    },
    logger: false,
    socketTimeout: 20_000,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock(row.mailbox || 'INBOX');
    try {
      const uids = await client.search(
        {
          since: q.since, // IMAP เทียบแค่วันที่ → กรองเวลาจริงอีกชั้นด้านล่าง
          or: [
            { to: q.email },
            { header: { 'delivered-to': q.email } },
            { cc: q.email },
          ],
        },
        { uid: true },
      );
      const latest = (uids || []).slice(-15);
      if (!latest.length) return [];
      const msgs = await client.fetchAll(
        latest,
        { source: true, internalDate: true },
        { uid: true },
      );
      const out: MailMessage[] = [];
      for (const m of msgs) {
        if (!m.source) continue;
        const p = await PostalMime.parse(m.source);
        const date = m.internalDate
          ? new Date(m.internalDate)
          : p.date
            ? new Date(p.date)
            : new Date(0);
        out.push({
          from: p.from?.address ?? '',
          subject: p.subject ?? '',
          text: p.text ?? '',
          html: p.html ?? '',
          date,
        });
      }
      return out;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}

/** ทดสอบเชื่อมต่อ: ล็อกอิน + เปิดกล่อง → จำนวนอีเมลในกล่อง */
export async function testInbox(): Promise<{ ok: boolean; message: string }> {
  if (override) return { ok: true, message: 'เชื่อมต่อกล่องอีเมลสำเร็จ (ทดสอบ)' };
  const row = await inboxRow();
  if (!row) return { ok: false, message: 'ยังไม่ได้ตั้งค่ากล่องอีเมล' };
  const client = new ImapFlow({
    host: row.host,
    port: row.port,
    secure: row.secure,
    auth: {
      user: row.username,
      pass: decryptSecret(
        row.password_enc,
        requireEnv('INVENTORY_ENCRYPTION_KEY'),
      ),
    },
    logger: false,
    socketTimeout: 20_000,
  });
  try {
    await client.connect();
    const box = await client.mailboxOpen(row.mailbox || 'INBOX', {
      readOnly: true,
    });
    return {
      ok: true,
      message: `เชื่อมต่อสำเร็จ · กล่อง ${row.mailbox} มี ${box.exists} ฉบับ`,
    };
  } catch (err) {
    const e = err as { authenticationFailed?: boolean; message?: string };
    return {
      ok: false,
      message: e.authenticationFailed
        ? 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง (Gmail ต้องใช้รหัสผ่านแอป)'
        : `เชื่อมต่อไม่สำเร็จ: ${e.message ?? ''}`,
    };
  } finally {
    await client.logout().catch(() => undefined);
  }
}
