import { channelService } from '../channels/channel.service';
import { productService } from '../products/product.service';
import { productRepository } from '../products/product.repository';

const routes = [
  [/เติมเกม|เติมเกมส์|เพชร|ไดมอนด์/, 'games', 'เลือกเกมและแพ็กเกจ กรอก UID กับเซิร์ฟเวอร์ แล้วเช็กชื่อเกมและยอดก่อนยืนยันนะคะ'],
  [/เติมมือถือ|เติมเงินมือถือ|เติมเบอร์/, 'mobile', 'เลือกเครือข่ายและยอด กรอกเบอร์ 10 หลัก แล้วตรวจเบอร์อีกครั้งก่อนกดยืนยันนะคะ'],
  [/บัตรเงินสด|บัตรเกม/, 'cards', 'เลือกบัตรและมูลค่า แล้วดูรหัสที่รายการสั่งซื้อหลังชำระสำเร็จได้เลยค่ะ'],
  [/สติ[๊้]?กเกอร์|สติกเกอร์|อิโมจิ/, 'line-stickers', 'เลือกชุดที่ชอบแล้วตรวจผู้รับ LINE ก่อนส่งของขวัญนะคะ'],
  [/เติมเงิน|เติมเครดิต|กระเป๋า|พร้อมเพย์/, 'topup', 'เลือกยอดเติม สร้าง QR แล้วสแกนด้วยแอปธนาคารค่ะ หลังจ่ายแล้วรอหน้านี้อัปเดตยอดได้เลย'],
] as const;
const voices: Record<string,string> = {
  duckscarf:'สดใส', goose:'สุภาพหรูหรา', cow:'มั่นใจ', dancecat:'ขี้เล่น', tomatocat:'เป็นกันเอง',
  clover:'ให้กำลังใจ', bouquet:'อ่อนหวาน', alpaca:'ร่าเริง', pearl:'นุ่มนวล',
};
export const voice = (id:string) => Object.hasOwn(voices,id) ? voices[id] : 'เป็นกันเอง';

export function productQuery(message: string, previous: string[]) {
  const follow = /แล้ว|เท่าไหร่|เท่าไร|ถูกสุด|ตัวแรก|อันแรก|มีของ|ยังเหลือ|ราคา/.test(message);
  const query = [message,...(follow ? [...previous].reverse() : [])].join(' ');
  return query.match(/[A-Za-z][A-Za-z0-9+-]{1,35}/)?.[0] ??
    query.match(/(?:หา|สนใจ|อยากได้|แนะนำ|มี)\s*([ก-๙]{2,28}?)(?:ไหม|มั้ย|ค่ะ|ครับ|\s|$)/)?.[1]?.replace(/^สินค้า.*$/,'') ?? '';
}

/** ดึงข้อมูลสาธารณะตามช่องทางที่ร้านเปิด ไม่เดาราคาและจำนวนจากคำตอบของโมเดล */
export async function storeGuide(message:string, previous:string[]) {
  if (/^(สวัสดี|ดีจ้า|ดีค่ะ|หวัดดี|hello|hi\b)/i.test(message))
    return { answer:'สวัสดีค่ะ 💗 อยากให้ช่วยเลือกสินค้า หรือแนะนำวิธีสั่งซื้อดีคะ', links:[] };
  if (/ขอบคุณ|ขอบใจ/.test(message)) return {answer:'ยินดีเลยค่ะ แวะมาคุยกันได้เสมอนะคะ 💗',links:[]};
  const {items:channels}=await channelService.list();
  const route = routes.find(([re])=>re.test(message));
  if (route) {
    const channel=channels.find(c=>c.key===route[1]);
    return channel ? {answer: route[2], links:[{label:channel.label,href:channel.href}]} :
      {answer:'ตอนนี้บริการนี้ยังปิดอยู่ค่ะ สนใจดูบริการอื่นที่เปิดอยู่ไหมคะ',links:channels.map(c=>({label:c.label,href:c.href}))};
  }
  const promo=/โปรโมชัน|โปรโมชั่น|ส่วนลด|ลดราคา|มีโปร/.test(message);
  if (!promo && !/สินค้า|แนะนำ|ราคา|สนใจ|มี.+ไหม|มี.+มั้ย|มีอะไร|ซื้ออะไร|อยากได้|ของเหลือ|สต็อก|เท่าไ|ตัวแรก|อันแรก|ขายอะไร|^[a-z0-9+ -]+$/i.test(message)) return null;
  const q=productQuery(message, previous);
  const {items}=await productService.list({q:q||undefined,pageSize:12,...(promo?{onSale:true}:{})});
  const visible=items.filter(p=>p.status==='active' && channels.some(c=>c.kind===p.kind || (c.key==='shop' && p.kind==='app'))).slice(0,4);
  const products=await Promise.all(visible.map(async p=>{
    const item=await productRepository.getBySlug(p.slug);
    const available=item?.variants.filter(v=>v.active && v.provider_available!==false && (v.available===null || v.available>0));
    if (!available?.length || item?.status!=='active') return null;
    const price=Math.min(...available.map(v=>v.sale_price_satang))/100;
    const channel=channels.find(c=>c.kind===p.kind);
    const base=p.kind==='app'?'/products':channel?.href ?? '/products';
    return {label:p.name,href:base+'/'+p.slug,price};
  }));
  const found=products.filter(p=>p!==null).sort((a,b)=>a.price-b.price).slice(0,3);
  if (!found.length) return {answer:promo?'ตอนนี้ยังไม่พบสินค้าลดราคาที่พร้อมขายค่ะ':'ยังไม่เจอสินค้าที่พร้อมขายตรงคำค้นค่ะ ลองบอกชื่อแอปหรือบริการที่สนใจอีกนิดได้ไหมคะ',links:channels.slice(0,5).map(c=>({label:c.label,href:c.href}))};
  return {answer:(promo?'โปรที่พร้อมขายตอนนี้ค่ะ':'มีตัวเลือกที่พร้อมขายมาให้ดูค่ะ')+'\n'+found.map(p=>p.label+' เริ่ม ฿'+p.price.toLocaleString('th-TH')).join('\n')+'\nสนใจตัวไหนกดดูแพ็กเกจได้เลยนะคะ',links:found.map(({label,href})=>({label,href}))};
}
