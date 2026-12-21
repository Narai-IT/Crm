import crypto from 'node:crypto';

export const SECRET = process.env.APP_SECRET || 'dev-secret-change-me';
export const DEV = process.env.DEV_MODE === '1';
// 1 = ต้องยืนยันเบอร์ด้วย SMS OTP ตอนสมัคร · 0 (ค่าเริ่มต้น) = สมัครด้วยเบอร์ได้เลย เพราะ LINE ยืนยันตัวตนให้แล้ว
export const REQUIRE_OTP = process.env.REQUIRE_PHONE_OTP === '1';

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const hmac = (s) => crypto.createHmac('sha256', SECRET).update(String(s)).digest('base64url');
export const randomCode = (n = 4) => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) s += abc[b[i] % abc.length];
  return s;
};
export const memberIdOf = (no) => 'MB-' + String(no).padStart(7, '0');
export const intId = (v) => { const n = parseInt(String(v ?? '').replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : null; };
export const isPhone = (p) => /^0\d{8,9}$/.test(String(p || ''));
export const maskPhone = (p) => (p && p.length > 4 ? '***-***-' + p.slice(-4) : p);

// รหัสผ่านพนักงาน: scrypt
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
export function checkPassword(pw, stored) {
  if (!stored) return false;
  const [, salt, hash] = stored.split('$');
  const got = crypto.scryptSync(pw, salt, 32);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

// token หลังบ้าน: payload.sig (HMAC) อายุ 12 ชม. · ttlSec = null = ไม่หมดอายุ (ใช้เฉพาะ token LOGA ที่ยกเลิกได้จากบัญชี)
export function signToken(payload, ttlSec = 12 * 3600) {
  const exp = ttlSec === null ? undefined : Math.floor(Date.now() / 1000) + ttlSec;
  const body = Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url');
  return body + '.' + hmac(body);
}
export function verifyToken(tok) {
  const [body, sig] = String(tok || '').split('.');
  if (!body || !sig) return null;
  const want = hmac(body);
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  return p.exp === undefined || p.exp > Date.now() / 1000 ? p : null;
}

// QR สมาชิก: เปลี่ยนทุก 60 วินาที รับช่วงเวลาก่อนหน้า 1 ช่วง (ลูกค้าเปิดค้างตอนเวลาเปลี่ยน)
const WINDOW = 60;
// QR บัตรสมาชิก: รูปแบบเดียวกับ LOGA c1:<uid>:<ช่วงเวลา>:<ลายเซ็น> · POS ที่เคยต่อ LOGA ตัดด้วย : แล้วเอาช่องที่ 2 (uid) ไปส่งเป็น cuid
// POS ของ CRM ส่งทั้งข้อความมา → ตรวจช่วงเวลาและลายเซ็น (QR เปลี่ยนทุก 60 วิ ภาพที่ถ่ายเก็บไว้ใช้ไม่ได้)
export function qrToken(memberId, at = Date.now()) {
  const w = Math.floor(at / 1000 / WINDOW);
  const sig = hmac('qr:' + memberId + ':' + w).slice(0, 10);
  const uid = String(parseInt(memberId.replace(/\D/g, ''), 10));
  return { token: 'c1:' + uid + ':' + w + ':' + sig, expiresIn: WINDOW - Math.floor((at / 1000) % WINDOW) };
}
// รหัสยืนยัน 6 หลักที่แสดงในบัตรสมาชิก (LIFF) ใช้ยืนยันตัวตนที่หน้าลูกค้าสั่งเอง · เปลี่ยนทุก 60 วิ รับย้อนหลัง 2 ช่วง (พิมพ์ช้า/สลับแอป)
export function memberPin(memberId, at = Date.now()) {
  const w = Math.floor(at / 1000 / WINDOW);
  const h = crypto.createHmac('sha256', SECRET).update('pin:' + memberId + ':' + w).digest();
  return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}
export function checkMemberPin(memberId, pin, at = Date.now()) {
  const p = String(pin || '').replace(/\D/g, '');
  if (p.length !== 6) return false;
  for (let k = 0; k <= 2; k++) if (memberPin(memberId, at - k * WINDOW * 1000) === p) return true;
  return false;
}
// QR คูปอง: เปลี่ยนทุก 30 วิ (อายุ 35 วิ) และใช้ได้ครั้งเดียว (เก็บ jti ที่สแกนแล้วใน coupon_qr_used) · แคปหน้าจอไปใช้ทีหลังไม่ได้
export const COUPON_QR_TTL = 35;
export function couponQrToken(couponId, at = Date.now()) {
  const nonce = crypto.randomBytes(6).toString('base64url'); const exp = Math.floor(at / 1000) + COUPON_QR_TTL;
  return { token: 'CQ.' + couponId + '.' + nonce + '.' + exp.toString(36) + '.' + hmac('cq:' + couponId + ':' + nonce + ':' + exp).slice(0, 12), expiresIn: 30 };
}
// QR คูปองแบบ LOGA: cp:<uid>:<nonce>.<หมดเวลา>.<ลายเซ็น>:<เลขบัตร>:<รหัสคูปองใน POS>:<รหัสคูปองของสมาชิก>
// (LOGA: cp:CUID:UUID:CardID:coupon_id:FeedID) · ช่องที่ 5 = รหัสที่โปรโมชันใน POS ผูกไว้ (เช่น 528042) POS อ่านจาก QR ตรง ๆ
// ลายเซ็นผูกกับรหัสคูปองของสมาชิก (ช่องสุดท้าย) เดียวกับ CQ. · ใช้ได้ครั้งเดียว
// POS แบบ LOGA สแกนแล้วพนักงานกด "ตรวจสอบ" ทีหลัง (เห็นห่างกันเกือบ 1 นาที) → QR ใช้ได้ 3 นาที (ยังใช้ได้ครั้งเดียว · หน้าจอเปลี่ยน QR ทุก 30 วิ)
export const COUPON_QR_LOGA_TTL = 180;
export function couponQrLoga(c, cardId, at = Date.now()) {
  const nonce = crypto.randomBytes(6).toString('base64url'); const exp = Math.floor(at / 1000) + COUPON_QR_LOGA_TTL;
  const t = ['CQ', c.id, nonce, exp.toString(36), hmac('cq:' + c.id + ':' + nonce + ':' + exp).slice(0, 12)];
  const uid = String(parseInt(String(c.member_id || '').replace(/\D/g, ''), 10) || 0);
  const pos = String(c.pos_code || c.template_id || 0).replace(/[^\w.-]/g, '');
  return { token: 'cp:' + uid + ':' + t[2] + '.' + t[3] + '.' + t[4] + ':' + (cardId || '0') + ':' + pos + ':' + c.id, expiresIn: 30 };
}
export const isCouponQr = (v) => /^(CQ\.|cp:)/.test(String(v || '').trim());
export function readCouponQr(token, at = Date.now()) {
  const t = String(token || '').trim();
  const lg = /^cp:\d+:([\w-]{8})\.([0-9a-z]+)\.([\w-]{12}):\d*:[\w.-]*:(\d+)$/.exec(t);
  const m = lg ? [t, lg[4], lg[1], lg[2], lg[3]] : /^CQ\.(\d+)\.([\w-]{8})\.([0-9a-z]+)\.([\w-]{12})$/.exec(t);
  if (!m) return null;
  const exp = parseInt(m[3], 36);
  if (hmac('cq:' + m[1] + ':' + m[2] + ':' + exp).slice(0, 12) !== m[4]) return null;
  return { couponId: Number(m[1]), jti: m[1] + '.' + m[2], expired: exp < Math.floor(at / 1000) };
}
// รับทั้งแบบใหม่ c1:<uid>:<w>:<sig> และแบบเดิม QR.<7 หลัก>.<w>.<sig> (บัตรที่เปิดค้างไว้ก่อนอัปเดต)
export const isMemberQr = (v) => /^(QR\.|c1:)/.test(String(v || '').trim());
export function readQrToken(token, at = Date.now()) {
  const t = String(token || '').trim();
  const m = /^c1:(\d{1,7}):(\d+):([\w-]{10})$/.exec(t) || /^QR\.(\d{7})\.(\d+)\.([\w-]{10})$/.exec(t);
  if (!m) return null;
  const memberId = 'MB-' + m[1].padStart(7, '0'); const w = Number(m[2]);
  const now = Math.floor(at / 1000 / WINDOW);
  if (w !== now && w !== now - 1) return { memberId, expired: true };
  const sig = hmac('qr:' + memberId + ':' + w).slice(0, 10);
  return sig === m[3] ? { memberId, expired: false } : null;
}

// คำนวณแต้มจากกฎของแบรนด์
export function calcPoints(rule, { subtotal, total }, at = new Date()) {
  if (!rule) return 0;
  const base = rule.base_amount === 'gross' ? subtotal : rule.base_amount === 'exvat' ? total / 1.07 : total;
  const units = base / Number(rule.baht_per_unit);
  let p = (rule.rounding === 'round' ? Math.round(units) : Math.floor(units + 1e-9)) * rule.points_per_unit;
  if (rule.promo_on && new Date(at).getDay() === rule.promo_day) p = Math.floor(p * Number(rule.promo_mult));
  return Math.max(0, p);
}
// ระดับสมาชิกจากแต้มที่ได้ใน 12 เดือน · Diamond ใช้เมื่อกฎตั้ง diamond_at ไว้
export function tierOf(rule, earned12m) {
  const d = rule.diamond_at;
  if (d && earned12m >= d) return { name: 'DIAMOND', next: null, need: 0, at: earned12m, max: d };
  if (earned12m >= rule.platinum_at) return d ? { name: 'PLATINUM', next: 'Diamond', need: d - earned12m, at: earned12m, max: d } : { name: 'PLATINUM', next: null, need: 0, at: earned12m, max: rule.platinum_at };
  if (earned12m >= rule.gold_at) return { name: 'GOLD', next: 'Platinum', need: rule.platinum_at - earned12m, at: earned12m, max: rule.platinum_at };
  return { name: 'SILVER', next: 'Gold', need: rule.gold_at - earned12m, at: earned12m, max: rule.gold_at };
}
export const TIER_KEYS = ['SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'];
// ระดับขั้นต่ำที่ตั้งเอง (member_tier_overrides) → แต้ม 12 เดือนขั้นต่ำของระดับนั้นตามกฎปัจจุบัน
// ใช้ GREATEST(แต้มจริง, ขั้นต่ำ) คิดระดับ จึงได้ระดับที่สูงกว่าเสมอ · Diamond ตอนกฎไม่มี Diamond = Platinum
export function tierFloor(rule, tier) {
  if (!rule || !tier) return 0;
  const n = (v) => Math.max(0, parseInt(v, 10) || 0);
  return tier === 'DIAMOND' ? n(rule.diamond_at || rule.platinum_at) : tier === 'PLATINUM' ? n(rule.platinum_at) : tier === 'GOLD' ? n(rule.gold_at) : 0;
}
export function tierFloorSql(rule, col) {
  if (!rule) return '0';
  return `CASE ${col} WHEN 'DIAMOND' THEN ${tierFloor(rule, 'DIAMOND')} WHEN 'PLATINUM' THEN ${tierFloor(rule, 'PLATINUM')} WHEN 'GOLD' THEN ${tierFloor(rule, 'GOLD')} ELSE 0 END`;
}
// SQL ระดับสมาชิกจากคอลัมน์แต้ม 12 เดือน (ค่าเกณฑ์เป็นตัวเลขจากกฎ จึงต่อเป็นข้อความได้)
export function tierSql(rule, col) {
  if (!rule) return "'SILVER'";
  const n = (v) => Math.max(0, parseInt(v, 10) || 0);
  return `CASE ${rule.diamond_at ? `WHEN ${col} >= ${n(rule.diamond_at)} THEN 'DIAMOND' ` : ''}WHEN ${col} >= ${n(rule.platinum_at)} THEN 'PLATINUM' WHEN ${col} >= ${n(rule.gold_at)} THEN 'GOLD' ELSE 'SILVER' END`;
}
export function couponDiscount(c, subtotal) {
  if (!c || c.status !== 'ready' || subtotal < Number(c.min_spend || 0)) return 0;
  if (c.discount_type === 'pct') {
    const d = Math.floor(subtotal * Number(c.discount_value) / 100);
    return c.max_discount ? Math.min(d, Number(c.max_discount)) : d;
  }
  return Math.min(Number(c.discount_value), subtotal);
}
