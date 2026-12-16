-- LOG คำขอจากระบบภายนอก (POS / ระบบที่เคยต่อ LOGA) ดูได้ที่หลังบ้าน › LOG API · เก็บ 30 วัน
-- ไม่เก็บกุญแจ/รหัสผ่าน: เก็บแค่ 4 ตัวท้าย (key_tail) และ sha256 ของกุญแจ (key_hash ไว้จับคู่กับ pos_terminals ว่าเป็นเครื่องไหน)
-- เบอร์โทรในคำขอเก็บแค่ 4 ตัวท้าย
CREATE TABLE IF NOT EXISTS api_request_logs (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  ip        text,
  ua        text,
  method    text NOT NULL,
  path      text NOT NULL,
  params    jsonb,
  status    int,
  msg       text,
  ms        int,
  key_tail  text,
  key_hash  text
);
CREATE INDEX IF NOT EXISTS api_request_logs_at ON api_request_logs (at DESC);
