-- ชั้นแปลง API แบบ LOGA (/api/loga/...) ให้ระบบที่เคยต่อกับ LOGA ใช้ CRM แทนได้โดยแก้น้อยที่สุด

-- บัญชีสำหรับ main/login (user + รหัสผ่าน MD5 + uuid เครื่อง) · ผูกกับสาขา (store_id) และแบรนด์ของสาขา (mid)
-- pass_hash = scrypt ของค่า MD5 (ตัวพิมพ์เล็ก) ที่เครื่องส่งมา · ไม่เก็บรหัสผ่านจริงหรือ MD5 ตรง ๆ
-- position: cashier = ดูสมาชิก/เพิ่ม-ตัดแต้ม · manager = ทำได้ทุกอย่างรวมถึงเปลี่ยนระดับสมาชิก
CREATE TABLE loga_accounts (
  id            text PRIMARY KEY,                        -- ชื่อผู้ใช้ (ตัวพิมพ์เล็ก)
  name          text NOT NULL,
  position      text NOT NULL DEFAULT 'cashier' CHECK (position IN ('cashier','manager')),
  branch_id     text NOT NULL REFERENCES branches(id),
  pass_hash     text NOT NULL,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text,
  last_login_at timestamptz
);
CREATE INDEX ON loga_accounts(branch_id);

-- ระดับสมาชิกขั้นต่ำที่ตั้งเอง (main/set_customer_profile) ต่อแบรนด์
-- ระดับจริง = ระดับที่สูงกว่าระหว่าง "คำนวณจากแต้ม 12 เดือน" กับ "ขั้นต่ำที่ตั้งไว้" (ไม่ทำให้ใครระดับลดลง)
CREATE TABLE member_tier_overrides (
  member_id  text NOT NULL REFERENCES members(id),
  brand_id   text NOT NULL REFERENCES brands(id),
  tier       text NOT NULL CHECK (tier IN ('GOLD','PLATINUM','DIAMOND')),
  set_by     text,
  set_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (member_id, brand_id)
);

-- ข้อมูลส่วนตัวที่ LOGA มีแต่ CRM ยังไม่เคยเก็บ (เว้นว่างได้ทั้งหมด · กรอกผ่าน main/set_customer_profile)
ALTER TABLE members ADD COLUMN IF NOT EXISTS email   text;
ALTER TABLE members ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE members ADD COLUMN IF NOT EXISTS gender  text CHECK (gender IN ('male','female','other'));
