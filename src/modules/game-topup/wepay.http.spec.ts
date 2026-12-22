/** HTTPS สองช่วงผ่าน CONNECT บน loopback ออกใบรับรองชั่วคราวให้เฉพาะ worker นี้ */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkWepayProxy } from '../admin/system-monitor';
import { wepayProvider } from './game-provider';
import { wepayFetch, wepayProxyUrl } from './wepay.http';

const originalCas = getCACertificates();
function testCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'wepay-test-'));
  const gitSSL = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/usr/bin/openssl.exe');
  try {
    execFileSync(existsSync(gitSSL) ? gitSSL : 'openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout', 'key.pem', '-out', 'cert.pem',
    ], { cwd: dir, stdio: 'pipe' });
    return { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let targetCalls = 0;
let rejectTunnel = false;
const refs: string[] = [];
let target: Server;
let proxy: Server;
let targetUrl = '';
let proxyUrl = '';
let proxied = 0;
let proxyAuth: string | undefined;

const port = (s: Server) => (s.address() as AddressInfo).port;
const listen = (s: Server) =>
  new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));

beforeAll(async () => {
  // ปลายทาง (แทน wePAY / บริการเช็ก IP)
  const tls = testCertificate();
  setDefaultCACertificates([...originalCas, tls.cert]);
  target = createServer(tls, (req, res) => {
    targetCalls++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/fail') res.statusCode = 500;
      const ref = new URLSearchParams(body).get('dest_ref');
      if (ref) {
        refs.push(ref);
        // จำลองรับรายการแล้วการเชื่อมต่อขาดก่อนส่งคำตอบ
        if (refs.length === 1) return res.destroy();
        return res.end(JSON.stringify({ code: '30016' }));
      }
      res.end(JSON.stringify({ ip: '203.0.113.7', method: req.method, body, auth: req.headers['proxy-authorization'] }));
    });
  });
  // proxy จำลอง: นับจำนวนคำขอที่ผ่าน + เก็บ header ยืนยันตัวตน
  proxy = createServer(tls);
  proxy.on('connect', (req, socket, head) => {
    proxied++;
    proxyAuth = req.headers['proxy-authorization'];
    if (rejectTunnel) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    const [host, p] = req.url!.split(':');
    if (host !== '127.0.0.1' || Number(p) !== port(target)) return socket.destroy();
    const up = connect(Number(p), host!, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    socket.on('error', () => up.destroy());
    socket.on('close', () => up.destroy());
    up.on('error', () => socket.destroy());
  });
  await Promise.all([listen(target), listen(proxy)]);
  targetUrl = `https://127.0.0.1:${port(target)}`;
  proxyUrl = `https://shop:secret@localhost:${port(proxy)}`;
});

afterAll(() => {
  setDefaultCACertificates(originalCas);
  target?.closeAllConnections();
  target?.close();
  proxy?.close();
});

afterEach(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  proxied = 0;
  targetCalls = 0;
  rejectTunnel = false;
  refs.length = 0;
  proxyAuth = undefined;
  vi.stubEnv('WEPAY_PROXY_URL', undefined);
});

describe('wepayFetch (IP คงที่ผ่าน proxy)', () => {
  it('ไม่ตั้ง WEPAY_PROXY_URL → เรียกตรง ไม่ผ่าน proxy (ทำงานแบบเดิม)', async () => {
    expect(wepayProxyUrl()).toBeNull();
    const res = await wepayFetch(`${targetUrl}/ip`, { cache: 'no-store' });
    expect(await res.json()).toMatchObject({ ip: '203.0.113.7' });
    expect(proxied).toBe(0);
  });

  it('ตั้ง WEPAY_PROXY_URL → ผ่าน proxy พร้อมรหัสผ่าน proxy · POST ส่ง body ครบ', async () => {
    process.env.WEPAY_PROXY_URL = proxyUrl;
    const res = await wepayFetch(`${targetUrl}/client_api.json.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'type=balance_inquiry',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ ip: '203.0.113.7', method: 'POST', body: 'type=balance_inquiry' });
    expect(proxied).toBe(1);
    expect(proxyAuth).toBe(`Basic ${Buffer.from('shop:secret').toString('base64')}`);
  });

  it('ค่าว่าง/ช่องว่าง = ไม่ใช้ proxy', () => {
    process.env.WEPAY_PROXY_URL = '   ';
    expect(wepayProxyUrl()).toBeNull();
  });

  it('ไม่ส่งรหัสผ่านผ่าน HTTP และไม่ออกตรงเมื่อ URL ผิด', async () => {
    for (const value of [proxyUrl.replace('https:', 'http:'), 'broken-secret']) {
      process.env.WEPAY_PROXY_URL = value;
      await expect(wepayFetch(targetUrl)).rejects.toThrow(/^เชื่อมต่อผ่าน HTTPS Proxy ของ wePAY ไม่สำเร็จ$/);
    }
    expect(targetCalls).toBe(0);
  });

  it('ตรวจ IP สด แยก IP ผิด ไม่ได้ลงทะเบียน และบริการตรวจ IP ล่ม', async () => {
    vi.stubEnv('SERVER_IP_ECHO_URL', targetUrl);
    expect(await checkWepayProxy()).toBeNull();
    expect(targetCalls).toBe(0);
    vi.stubEnv('WEPAY_PROXY_URL', proxyUrl);
    vi.stubEnv('WEPAY_USERNAME', 'test');
    vi.stubEnv('WEPAY_SERVER_IP', '203.0.113.7');
    const sample = await checkWepayProxy();
    expect(sample).toMatchObject({ level: 'ok', ip_match: true, current_ip: '203.0.113.7', ms: expect.any(Number), checked_at: expect.any(String) });
    expect(JSON.stringify(sample)).not.toMatch(/secret|shop|127\.0\.0\.1/);
    vi.stubEnv('WEPAY_SERVER_IP', '203.0.113.8');
    expect(await checkWepayProxy()).toMatchObject({ level: 'fail', ip_match: false });
    vi.stubEnv('WEPAY_SERVER_IP', '');
    expect(await checkWepayProxy()).toMatchObject({ level: 'warn', ip_match: null });
    vi.stubEnv('WEPAY_SERVER_IP', proxyUrl);
    expect(await checkWepayProxy()).toMatchObject({ level: 'warn', server_ip: null });
    vi.stubEnv('SERVER_IP_ECHO_URL', targetUrl + '/fail');
    expect(await checkWepayProxy()).toMatchObject({ level: 'fail', current_ip: null });
    expect(targetCalls).toBe(5);
  });

  it('พร็อกซีปฏิเสธรหัสผ่าน ต้องไม่ส่งคำขอออกตรง', async () => {
    rejectTunnel = true;
    vi.stubEnv('WEPAY_PROXY_URL', proxyUrl.replace('secret', 'incorrect'));
    await expect(wepayFetch(targetUrl)).rejects.toThrow(/HTTPS Proxy/);
    expect(proxied).toBe(1);
    expect(targetCalls).toBe(0);
  });

  it('คำตอบหายระหว่างเติมเกม ใช้ dest_ref เดิมและไม่คืนเงินเองเมื่อพบรายการซ้ำ', async () => {
    vi.stubEnv('WEPAY_PROXY_URL', proxyUrl);
    vi.stubEnv('WEPAY_API_URL', targetUrl);
    vi.stubEnv('WEPAY_USERNAME', 'test');
    vi.stubEnv('WEPAY_PASSWORD', 'test');
    vi.stubEnv('WEPAY_CALLBACK_SECRET', 'test-callback-123456');
    const job = {
      sku: 'wepay.gtopup.ROV-M.90', uid: '12345', server: null,
      reference: null, token: 'mock', item_id: 'mock', is_test: true,
      queued_at: new Date().toISOString(), dest_ref: 'test-ref',
    };
    for (const attempt of [1, 2]) {
      expect(await wepayProvider.run({ ...job, attempt }, { reviewAfterMinutes: 10 }))
        .toMatchObject({ status: 'processing', retrySeconds: 60 });
    }
    expect(refs).toEqual(['test-ref', 'test-ref']);
  });
});
