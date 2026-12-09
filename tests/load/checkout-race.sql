-- pgbench -n -c 200 -j 8 -t 1 -f tests/load/checkout-race.sql "$STAGING_DB_URL"
-- ทุก client แย่งซื้อสต๊อกชิ้นเดียวกันพร้อมกัน: ต้องสำเร็จได้ไม่เกินจำนวนสต๊อก ที่เหลือได้ error out_of_stock
-- ก่อนรัน: เตรียม variant ทดสอบ (delivery_mode = inventory) และใส่ inventory N แถว
\set v '''00000000-0000-0000-0000-000000000001'''
select public.place_order(null, 'load@test.local', jsonb_build_array(jsonb_build_object('variant_id', :v)), 'promptpay');
