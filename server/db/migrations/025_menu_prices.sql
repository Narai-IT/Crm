-- ราคาหลายแบบของเมนู (เช่น ปกติ/พิเศษ/ห่อกลับบ้าน) ที่ POS ซิงก์มา · [{name, price}]
-- คูปองเลือกได้ว่าเมนูนี้นับเฉพาะราคาไหน (free_items/cond_items[].prices = ชื่อราคา · ไม่มี = ทุกราคา)
ALTER TABLE pos_menu_items ADD COLUMN prices jsonb NOT NULL DEFAULT '[]';
