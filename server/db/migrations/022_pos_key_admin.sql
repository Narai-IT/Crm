-- ออก/ยกเลิกกุญแจ POS จากหลังบ้าน (เดิมออกได้แค่ทาง command line)
-- key_tail = 4 ตัวท้ายของกุญแจ ใช้จับคู่กับที่หลังบ้าน POS แสดง (••••xxxx) · ไม่เก็บตัวกุญแจ
ALTER TABLE pos_terminals ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE pos_terminals ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE pos_terminals ADD COLUMN IF NOT EXISTS key_tail text;
