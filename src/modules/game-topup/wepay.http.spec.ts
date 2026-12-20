/**
 * เทสต์ wepay.http.ts: ตั้ง WEPAY_PROXY_URL → การเรียก wePAY ผ่าน proxy จริง · ไม่ตั้ง → เรียกตรงแบบเดิม
 * ใช้ proxy จำลองในเครื่อง (รับทั้ง CONNECT และ HTTP แบบ URL เต็ม) + เซิร์ฟเวอร์ปลายทางจำลอง
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { wepayFetch, wepayProxyUrl } from './wepay.http';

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
  target = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ip: '203.0.113.7', method: req.method, body }));
    });
  });
  // proxy จำลอง: นับจำนวนคำขอที่ผ่าน + เก็บ header ยืนยันตัวตน
  proxy = createServer((req, res) => {
    proxied++;
    proxyAuth = req.headers['proxy-authorization'];
    const u = new URL(req.url!);
    const up = httpRequest(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(up);
  });
  proxy.on('connect', (req, socket, head) => {
    proxied++;
    proxyAuth = req.headers['proxy-authorization'];
    const [host, p] = req.url!.split(':');
    const up = connect(Number(p), host!, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
  });
  await Promise.all([listen(target), listen(proxy)]);
  targetUrl = `http://127.0.0.1:${port(target)}`;
  proxyUrl = `http://shop:secret@127.0.0.1:${port(proxy)}`;
});

afterAll(() => {
  delete process.env.WEPAY_PROXY_URL;
  target.close();
  proxy.close();
});

beforeEach(() => {
  proxied = 0;
  proxyAuth = undefined;
  delete process.env.WEPAY_PROXY_URL;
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
    expect(await res.json()).toMatchObject({ method: 'POST', body: 'type=balance_inquiry' });
    expect(proxied).toBe(1);
    expect(proxyAuth).toBe(`Basic ${Buffer.from('shop:secret').toString('base64')}`);
  });

  it('ค่าว่าง/ช่องว่าง = ไม่ใช้ proxy', () => {
    process.env.WEPAY_PROXY_URL = '   ';
    expect(wepayProxyUrl()).toBeNull();
  });
});
