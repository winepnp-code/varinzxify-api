/**
 * Load test (สเปกข้อ 19) — ติดตั้ง k6 แล้วรัน:
 *   k6 run -e BASE=https://staging.example.com -e PROFILE=standard varinzxify-api/tests/load/storefront.k6.js
 * PROFILE: initial(100) standard(500) high(1000) peak(5000) stress(10000)
 * ทดสอบกับ staging เท่านั้น — ตรวจข้อจำกัดแพ็กเกจ Vercel/Supabase/Redis ก่อนยิงระดับ peak/stress
 */
import http from "k6/http";
import { check, group, sleep } from "k6";

const BASE = __ENV.BASE || "http://localhost:3000";
const API = __ENV.API || "http://localhost:3001";
const TARGET = { initial: 100, standard: 500, high: 1000, peak: 5000, stress: 10000 }[__ENV.PROFILE || "initial"];

export const options = {
  scenarios: {
    browse: {
      executor: "ramping-vus",
      stages: [
        { duration: "1m", target: Math.round(TARGET * 0.5) },
        { duration: "3m", target: TARGET },
        { duration: "1m", target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{page:home}": ["p(95)<800"],
    "http_req_duration{page:search}": ["p(95)<600"],
    "http_req_duration{api:products}": ["p(95)<300"],
  },
};

const TERMS = ["netflix", "spotify", "canva", "ai", "iqiyi"];

export default function () {
  group("เปิดหน้าร้าน", () => {
    const r = http.get(`${BASE}/`, { tags: { page: "home" } });
    check(r, { "home 200": (x) => x.status === 200 });
  });
  group("ค้นหาสินค้า", () => {
    const q = TERMS[Math.floor(Math.random() * TERMS.length)];
    check(http.get(`${BASE}/products?q=${q}`, { tags: { page: "search" } }), { "search 200": (x) => x.status === 200 });
    check(http.get(`${API}/api/v1/products?q=${q}&pageSize=24`, { tags: { api: "products" } }), { "api 200": (x) => x.status === 200 });
  });
  group("ดูสินค้า", () => {
    check(http.get(`${BASE}/products/netflix`, { tags: { page: "product" } }), { "product 200": (x) => x.status === 200 });
  });
  sleep(1 + Math.random() * 2);
}
// การสั่งซื้อ/ตัดสต๊อกพร้อมกัน: ใช้ varinzxify-api/tests/load/checkout-race.sql (pgbench) กับฐานข้อมูล staging
