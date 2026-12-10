-- แอปพรีเมียม ระยะ 3: ช่องทางจ่ายตรงด้วยบัตร (Omise card) — ค่าใหม่ของ enum ต้องอยู่คนละไฟล์กับที่ใช้งาน
alter type public.payment_method add value if not exists 'card';
