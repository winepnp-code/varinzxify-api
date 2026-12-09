import { describe, expect, it } from 'vitest';

import {
  extractCode,
  extractLink,
  fromService,
  htmlToText,
  mailService,
} from './mail-code.registry';

// ตรวจการดึงรหัส/ลิงก์จากอีเมลตัวอย่าง (mail-code.registry.ts)
const svc = (k: string) => mailService(k)!;

describe('mail code extraction', () => {
  it('accepts only real sender domains', () => {
    expect(fromService(svc('netflix'), 'info@account.netflix.com')).toBe(true);
    expect(
      fromService(svc('netflix'), 'Netflix <info@account.netflix.com>'),
    ).toBe(true);
    expect(fromService(svc('netflix'), 'scam@netflix.com.evil.io')).toBe(false);
    expect(fromService(svc('netflix'), 'x@fakenetflix.com')).toBe(false);
    expect(fromService(svc('hbo_max'), 'no-reply@alerts.max.com')).toBe(true);
    expect(fromService(svc('hbo_max'), 'x@imax.com')).toBe(false);
  });

  it('finds the code next to the keyword, skipping years and phone numbers', () => {
    expect(extractCode(svc('chatgpt'), 'Your ChatGPT code is 482913', '')).toBe(
      '482913',
    );
    const body = htmlToText(
      '<p>© 2026 Disney</p><p>Call +66 123456</p><h1>Your one-time passcode</h1><div style="font-size:32px">905 112</div><div>735201</div>',
    );
    expect(extractCode(svc('disney_plus'), 'Disney+ account', body)).toBe(
      '735201',
    );
    expect(
      extractCode(
        svc('netflix'),
        'Netflix: Your sign-in code',
        'Enter this code to sign in\n\n7429\n\nNetflix, 2026',
      ),
    ).toBe('7429');
    expect(
      extractCode(
        svc('chatgpt'),
        'Welcome',
        'Thanks for joining. Order 123456',
      ),
    ).toBeNull();
  });

  it('returns only allow-listed verification links, never password reset', () => {
    const html =
      '<a href="https://www.netflix.com/password?g=abc">Reset password</a>' +
      '<a href="https://www.netflix.com/YourAccount?nftoken=x">Account</a>' +
      '<a href="https://www.netflix.com/account/travel/verify?nftoken=OK123&amp;g=1">Get code</a>';
    expect(extractLink(svc('netflix'), html, '')).toBe(
      'https://www.netflix.com/account/travel/verify?nftoken=OK123&g=1',
    );
    expect(
      extractLink(
        svc('netflix'),
        '<a href="https://www.netflix.com/password?g=abc">x</a>',
        '',
      ),
    ).toBeNull();
    expect(extractLink(svc('chatgpt'), html, '')).toBeNull();
    expect(
      extractLink(
        svc('prime_video'),
        '',
        'Approve: https://www.amazon.com/a/c/r/AbC123 or reset https://www.amazon.com/ap/forgotpassword',
      ),
    ).toBe('https://www.amazon.com/a/c/r/AbC123');
  });
});
