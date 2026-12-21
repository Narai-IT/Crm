-- เลขบัตรสมาชิกในระบบ LOGA เดิมของแบรนด์ (เช่น 6285) · จำจาก card_id ที่ POS แบบ LOGA ส่งมาเอง (ไม่ต้องตั้งค่า)
-- ใช้ใส่ใน QR คูปองแบบ LOGA cp:<uid>:<ลายเซ็น>:<เลขบัตร>:<รหัสคูปอง>:<รหัสแม่แบบ>
ALTER TABLE brands ADD COLUMN loga_card_id text;
