-- รหัสโปรโมชันใน POS ที่ผูกกับคูปองนี้ (เช่น pos999 ตั้งโปรโมชันรหัส 1 = สุกี้กวางตุ้งฟรี)
-- API แบบ LOGA ส่งกลับเป็น source_id ตอน POS สแกน QR คูปอง (activities/get_activity_detail) · ว่าง = ใช้รหัสแม่แบบคูปอง
ALTER TABLE coupon_templates ADD COLUMN pos_code text;
