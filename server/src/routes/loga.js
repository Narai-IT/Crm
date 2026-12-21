// ชั้นแปลง API แบบ LOGA: ระบบที่เคยต่อกับ LOGA เปลี่ยน URL มาที่ /api/<กลุ่ม>/<คำสั่ง> (หรือ /api/loga/...) ได้เลย ชื่อ endpoint และชื่อฟิลด์ตาม LOGA
// ทุกคำสั่งทำงานบนข้อมูลชุดเดียวกับ /api/pos (แต้ม คูปอง บิล) จึงไม่มีข้อมูลสองชุด
//   main/login · main/get_customer_info · main/set_customer_profile
//   points/add_customer_point · points/use_customer_point
//   activities/get_activity_detail · activities/check_ref_code
// รับได้ทั้ง form-urlencoded, multipart และ JSON · POST หรือ GET (ค่าใน query) · ตอบ HTTP 200 เสมอ ผลอยู่ใน code / msg
// ยืนยันสิทธิ์ด้วย token จาก main/login (ส่งใน token หรือ Authorization: Bearer) คู่กับ uuid เครื่องเดิม
// หรือใช้กุญแจ POS ของสาขาแทน token ได้เลย (ในช่อง token, Authorization: Bearer หรือ X-Api-Key) ไม่ต้อง login
import crypto from 'node:crypto';
import { q, one, tx } from '../db.js';
import { HttpError, bad, notFound, forbidden, conflict } from '../http.js';
import { posTerminal, terminalByKey } from '../auth.js';
import { hashPassword, checkPassword, signToken, verifyToken, readQrToken, isMemberQr, readCouponQr, isCouponQr, maskPhone, calcPoints, sha256 } from '../util.js';
import * as core from '../services/core.js';

// ---------- รูปแบบคำตอบตาม LOGA จริง: {"code":200,"msg":"ok","data":{...}} (blog.loga.app/loga-api-integration-guidelines) ----------
// ผิดพลาด: {"code":4xx,"msg":"..."} · ข้อมูลประกอบ (เช่นรายการซ้ำ) อยู่ใน data
export const LOGA_OK = 200;
const okBody = (data) => ({ code: LOGA_OK, msg: 'ok', data: data ?? {} });
const errBody = (code, msg, extra) => ({ code, msg, ...(extra ? { data: extra } : {}) });
// uid แบบ LOGA เป็นตัวเลขล้วน (ส่งกลับมาใน cuid ได้) · MB-0012846 → "12846"
export const logaUid = (id) => (id ? String(parseInt(String(id).replace(/\D/g, ''), 10) || '') : '');
// LOGA ส่งเวลาเป็นวินาที (unix) แบบข้อความ
const unix = (d) => (d ? String(Math.floor(new Date(d).getTime() / 1000)) : null);
// LOGA ส่งทุกช่องใน data.card เป็นตัวเลขในรูปข้อความ (card_id "195", mid "1312", expired "1591376399") · แอป POS แปลงเป็นตัวเลข
// ถ้าเจอข้อความอย่าง "narai" จะแปลงไม่ได้และไม่แสดงข้อมูล → แปลงรหัสแบรนด์เป็นเลขคงที่ · บัตร CRM ไม่หมดอายุ จึงใส่ 1 ม.ค. 2100
export const logaMid = (brandId) => String(10000 + (parseInt(sha256('loga-mid:' + brandId).slice(0, 8), 16) % 90000));
const NO_EXPIRE = '4102444800';
const POSITION = { manager: 'M', cashier: 'S' };

const ENDPOINTS = ['main/login', 'main/get_customer_info', 'main/set_customer_profile', 'points/add_customer_point',
  'points/use_customer_point', 'activities/get_activity_detail', 'activities/check_ref_code'];
// path ของชั้นแปลง LOGA (ใช้ตัดสินว่ารับ form/multipart และรวม / ซ้ำใน URL ได้)
export const isLogaPath = (path) => /^\/api\/?$|^\/api\/loga(\/|$)|^\/api\/(main|points|activities)\//.test(path);
export const LEVELS = { SILVER: 1, GOLD: 2, PLATINUM: 3, DIAMOND: 4 };
const LEVEL_TEXT = { SILVER: 'Silver', GOLD: 'Gold', PLATINUM: 'Platinum', DIAMOND: 'Diamond' };
const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');
// LOGA ส่งรหัสผ่านเป็น MD5 · ถ้าเครื่องส่งรหัสผ่านตรง ๆ มา (ไม่ใช่ hex 32 ตัว) แปลงเป็น MD5 ให้
const normPass = (p) => (/^[0-9a-f]{32}$/i.test(p) ? p.toLowerCase() : md5(p));
export const logaPassHash = (password) => hashPassword(normPass(String(password)));
// เปลี่ยนรหัสผ่านแล้ว token เก่าใช้ไม่ได้
const passVer = (hash) => sha256(hash).slice(0, 10);
const truthy = (v) => ['1', 'true', 'yes', 'y', 'on'].includes(String(v ?? '').trim().toLowerCase());
const str = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const TS = (col) => `to_char(${col} AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')`;

// ---------- อ่าน body ----------
export function parseLogaBody(raw, ctype = '') {
  if (!raw || !raw.length) return {};
  const text = raw.toString('utf8');
  const ct = String(ctype || '').toLowerCase();
  if (ct.includes('json') || /^\s*[{[]/.test(text)) {
    try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { throw new HttpError(400, 'bad_json', 'JSON ไม่ถูกต้อง'); }
  }
  if (ct.includes('multipart/form-data')) {
    const b = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
    if (!b) return {};
    const out = {};
    for (const part of text.split('--' + (b[1] || b[2]).trim())) {
      const m = /^\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*?)\r?\n?$/.exec(part);
      if (!m) continue;
      const name = /name="([^"]*)"/i.exec(m[1]);
      if (name && !/filename=/i.test(m[1])) out[name[1]] = m[2];
    }
    return out;
  }
  return Object.fromEntries(new URLSearchParams(text));
}

// ---------- สิทธิ์ ----------
async function who(req, p) {
  if (req.headers['x-api-key']) {
    const t = await posTerminal(req);
    return { branchId: t.branchId, brandId: t.brandId, actor: t.terminalId, name: 'เครื่อง ' + t.terminalId, position: 'cashier' };
  }
  const auth = String(req.headers.authorization || '');
  const tok = str(p.token, 2000) || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
  const v = tok ? verifyToken(tok) : null;
  if (!v || !v.lg) {
    // กุญแจ POS ของสาขา (หลังบ้าน › สาขา › 🔑) ใส่ในช่อง token ได้เลย ไม่ต้อง main/login และไม่ต้องส่ง uuid
    const t = tok ? await terminalByKey(tok) : null;
    if (t) return { branchId: t.branchId, brandId: t.brandId, actor: t.terminalId, name: 'เครื่อง ' + t.terminalId, position: 'cashier' };
    throw new HttpError(401, 'token_invalid', 'token ไม่ถูกต้องหรือหมดอายุ เข้าสู่ระบบ (main/login) ใหม่ หรือใช้กุญแจ POS ของสาขา');
  }
  if (v.ud && str(p.uuid, 200) !== v.ud) throw new HttpError(401, 'uuid_mismatch', 'uuid ไม่ตรงกับเครื่องที่เข้าสู่ระบบ');
  const a = await one('SELECT a.*, b.brand_id, b.is_active AS branch_active FROM loga_accounts a JOIN branches b ON b.id = a.branch_id WHERE a.id = $1', [v.lg]);
  if (!a || !a.is_active || !a.branch_active || v.pv !== passVer(a.pass_hash)) throw new HttpError(401, 'token_invalid', 'บัญชีถูกปิดหรือเปลี่ยนรหัสผ่านแล้ว เข้าสู่ระบบใหม่');
  return { branchId: a.branch_id, brandId: a.brand_id, actor: 'loga:' + a.id, name: a.name, position: a.position };
}
const by = (w) => ({ type: 'pos', id: w.actor, name: w.name });

// card_id = บัตรสมาชิกของแบรนด์ · CRM มีบัตรเดียวต่อแบรนด์ จึงใช้รหัสแบรนด์ (humlai) หรือตัวย่อ (HL) · ค่าอื่นไม่สนใจ
async function checkCard(p, w) {
  const c = str(p.card_id, 50);
  if (!c) return;
  // เลขบัตร LOGA เดิมของร้าน (เช่น 6285) → จำไว้ที่แบรนด์ ใช้ใส่ใน QR คูปองแบบ LOGA ที่ออกจากหลังบ้าน
  if (/^\d{1,12}$/.test(c)) { await q('UPDATE brands SET loga_card_id = $2 WHERE id = $1 AND loga_card_id IS DISTINCT FROM $2', [w.brandId, c]); return; }
  const b = await one('SELECT id FROM brands WHERE lower(id) = lower($1) OR upper(code_prefix) = upper($1)', [c]);
  if (b && b.id !== w.brandId) throw bad('card_mismatch', 'card_id ' + c + ' เป็นของแบรนด์อื่น ไม่ใช่ร้านที่เข้าสู่ระบบ');
}

// cuid / pcard_id = เลขสมาชิก (MB-0012845 หรือ 12845) · เบอร์โทร · QR บัตรสมาชิกทั้งข้อความ (c1:… หรือแบบเดิม QR.…)
async function findMember(p) {
  const v = str(p.cuid, 200) || str(p.pcard_id, 200) || str(p.uid, 200) || str(p.tel, 30);
  if (!v) throw bad('cuid_required', 'ใส่ cuid (เลขสมาชิก หรือเบอร์โทร)');
  let id = null;
  if (isMemberQr(v)) {
    const qr = readQrToken(v);
    if (!qr) throw bad('qr_invalid', 'QR ไม่ถูกต้อง');
    if (qr.expired) throw new HttpError(410, 'qr_expired', 'QR หมดอายุ ให้ลูกค้าเปิดบัตรใหม่');
    id = qr.memberId;
  } else {
    const d = v.replace(/\D/g, '');
    if (/^0\d{8,9}$/.test(d)) {
      const m = await one("SELECT id FROM members WHERE phone = $1 AND status = 'active'", [d]);
      if (!m) throw notFound('ไม่พบสมาชิกเบอร์นี้');
      id = m.id;
    } else if (d && d.length <= 7) id = 'MB-' + d.padStart(7, '0');
    else throw notFound('ไม่พบสมาชิก');
  }
  let m = await one('SELECT * FROM members WHERE id = $1', [id]);
  // สมาชิกที่ถูกรวมบัญชีแล้ว → ใช้บัญชีปลายทาง
  for (let i = 0; m && m.status === 'merged' && m.merged_into && i < 5; i++) m = await one('SELECT * FROM members WHERE id = $1', [m.merged_into]);
  if (!m || m.status !== 'active') throw notFound('ไม่พบสมาชิก');
  return m;
}

// ---------- ข้อมูลสมาชิกแบบ LOGA ----------
async function pointInfo(memberId, brandId, limit = 20) {
  const w = (await core.walletsOf({ q, one }, memberId))[brandId];
  const exp = await one(`SELECT COALESCE(sum(remaining), 0)::int AS pts FROM point_lots WHERE member_id = $1 AND brand_id = $2 AND remaining > 0 AND expires_at < now() + interval '30 days'`, [memberId, brandId]);
  const history = (await q(`SELECT id, ${TS('created_at')} AS at, points, note, entry_type, balance_after, ref_type, ref_id, branch_id
    FROM point_ledger WHERE member_id = $1 AND brand_id = $2 ORDER BY id DESC LIMIT $3`, [memberId, brandId, limit])).map((l) => ({
    transaction_id: String(l.id), at: l.at, amount: l.points, name: l.note || l.entry_type, balance: l.balance_after, type: l.entry_type, store_id: l.branch_id || ''
  }));
  const next = w.nextExpiry ? (await one(`SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') AS d`, [w.nextExpiry])).d : '';
  return { wallet: w, point: { now: String(w.balance), expiring: exp.pts, expiring_date: next }, history };
}

// คำตอบ get_customer_info แบบเดียวกับ LOGA จริง (ตัวอย่างจากบัตร 6285): data.card · data.user · data.point · data.card_type
// · data.user_info (ชื่อ เบอร์ เพศ วันเกิด) · data.credits [] · data.available_coupon(_type) · data.level · data.tags
// ตัวเลขจากฐานข้อมูลเป็นข้อความ ("637") ยอดสะสมใน card เป็นตัวเลข · uid/member_id/level_fixed/history ชั้นนอก = ของ CRM เพิ่มเติม
const COUPON_TYPE = { G: 'General', B: 'Birthday', W: 'Welcome', T: 'Gift', P: 'Pass', R: 'Reward' };
const couponType = (src) => ({ welcome: 'W', birthday: 'B', redeem: 'R', gift: 'T', manual: 'T' }[src] || 'G');
const truthyQ = (v) => /^(1|true|yes)$/i.test(String(v ?? '').trim());
async function customerOut(m, w, limit, p = {}) {
  const { wallet, point, history } = await pointInfo(m.id, w.brandId, limit);
  const tier = wallet.tier.name;
  const uid = logaUid(m.id);
  const level = String(LEVELS[tier]);
  const [fname, ...rest] = String(m.full_name || '').trim().split(/\s+/);
  const bd = m.birth_date ? await one("SELECT to_char($1::date, 'FMMM') AS mo, to_char($1::date, 'FMDD') AS d, to_char($1::date, 'YYYY') AS y", [m.birth_date]) : null;
  const stats = await one(`SELECT COALESCE(sum(total), 0)::float AS spend, count(*)::int AS visit FROM sales_transactions
    WHERE member_id = $1 AND brand_id = $2 AND status <> 'void'`, [m.id, w.brandId]);
  const earned = await one("SELECT COALESCE(sum(points), 0)::int AS n FROM point_ledger WHERE member_id = $1 AND brand_id = $2 AND entry_type = 'earn'", [m.id, w.brandId]);
  const cps = await q(`SELECT c.source FROM member_coupons c JOIN coupon_templates t ON t.id = c.template_id
    WHERE c.member_id = $1 AND c.status = 'ready' AND c.expires_at > now() AND (c.brand_id = $2 OR c.brand_id IS NULL) AND t.kind <> 'voucher'`, [m.id, w.brandId]);
  const types = Object.fromEntries(Object.entries(COUPON_TYPE).map(([k, type]) => [k, { type, count: cps.filter((c) => couponType(c.source) === k).length }]));
  const tags = await q('SELECT t.id, t.name FROM member_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.member_id = $1 AND t.brand_id = $2 ORDER BY t.id', [m.id, w.brandId]);
  const digits = String(m.phone || '').replace(/\D/g, '');
  const telLocal = digits ? '***' + digits.slice(-4) : '';                 // เบอร์ปิดบางหลัก (ไม่ส่งเบอร์เต็มออกไป)
  const active = m.status === 'active';
  return {
    // data.card.uid = รหัสสมาชิกที่ POS ส่งกลับมาใน cuid · card_id = เลขบัตรที่ POS ส่งมา (เช่น 6285) · ไม่ส่งมา = เลขประจำแบรนด์
    card: { ss_id: uid, card_id: /^\d{1,12}$/.test(str(p.card_id, 20)) ? str(p.card_id, 20) : logaMid(w.brandId), uid,
      created: unix(m.created_at), create_by: '0', updated: unix(m.updated_at || m.created_at), expired: NO_EXPIRE, status: active ? 'A' : 'D',
      level_id: level, mid: logaMid(w.brandId), pcard_no: null, branch_name: '', currency: 'THB',
      accum_spending: Math.round(stats.spend * 100) / 100, accum_points: earned.n, visit: stats.visit,
      avg_spend: stats.visit ? Math.round((stats.spend / stats.visit) * 100) / 100 : 0, status_text: active ? 'Active' : 'Inactive', level },
    user: { uid, username: 'U' + uid },
    point: { now: point.now, expiring: point.expiring, expiring_date: point.expiring_date, history: truthyQ(p.point_history) ? history : [] },
    card_type: 'online',
    user_info: { uid, name: 'U' + uid, mail: m.email || '', fname: fname || '', lname: rest.join(' '), profile_address: '', address: m.address || '',
      subdistrict: null, district: null, province: null, postal_code: null, addr_postal: null, country_code: null, addr_ct: null, addr_subdist: null,
      birthday: { month: bd ? bd.mo : '', day: bd ? bd.d : '', year: bd ? bd.y : '' },
      gender: m.gender === 'male' || m.gender === 'female' ? m.gender : '', social: null,
      tel_ctcode: digits ? '+66' : '', tel_local: telLocal, gender_abb: m.gender === 'male' ? 'M' : m.gender === 'female' ? 'F' : '',
      tel: digits ? '+66' + telLocal : '', level_id: level, level: LEVEL_TEXT[tier] },
    credits: [],
    available_coupon: cps.length,
    available_coupon_type: types,
    level, level_text: LEVEL_TEXT[tier], remark: '', special_profile: [],
    tags: tags.map((t) => ({ tag_id: String(t.id), name: t.name, label_th: t.name, label_en: t.name })),
    // ของ CRM เพิ่มเติม (LOGA ไม่มี · POS ไม่ต้องใช้)
    uid, member_id: m.id, level_fixed: wallet.tierFloor ? String(LEVELS[wallet.tierFloor]) : '0', history
  };
}

// ---------- ระดับสมาชิก / ข้อมูลส่วนตัว ----------
function parseLevel(v) {
  const s = String(v ?? '').trim().toUpperCase();
  if (['', 'AUTO', 'NONE', '0', '1', 'SILVER', 'STANDARD'].includes(s)) return null;   // null = กลับไปคิดตามแต้ม
  const byNo = Object.keys(LEVELS).find((k) => String(LEVELS[k]) === s);
  if (byNo) return byNo;
  if (LEVELS[s]) return s;
  throw bad('level_invalid', 'level ต้องเป็น 1-4 หรือ SILVER / GOLD / PLATINUM / DIAMOND (1 หรือ SILVER = คิดตามแต้มเหมือนเดิม)');
}
function parseGender(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return undefined;
  if (['m', 'male', 'man', 'ชาย', '1'].includes(s)) return 'male';
  if (['f', 'female', 'woman', 'หญิง', '2'].includes(s)) return 'female';
  return 'other';
}
function parseBirthday(p) {
  let d; let mo; let y;
  const b = p.birthday;
  if (b && typeof b === 'object') ({ day: d, month: mo, year: y } = b);
  else if (b) {
    const s = String(b).trim();
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (m) [, y, mo, d] = m;
    else if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s))) [, d, mo, y] = m;
    else throw bad('birthday_invalid', 'birthday ต้องเป็น YYYY-MM-DD หรือ DD/MM/YYYY');
  } else if (p.birthday_day || p.birthday_month || p.birthday_year) ({ birthday_day: d, birthday_month: mo, birthday_year: y } = p);
  else return undefined;
  y = parseInt(y, 10); mo = parseInt(mo, 10); d = parseInt(d, 10);
  if (y > 2400) y -= 543;                                   // ปี พ.ศ.
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (!(y >= 1900) || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || dt > new Date()) throw bad('birthday_invalid', 'วันเกิดไม่ถูกต้อง');
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

// ---------- คืนแต้มจากรายการตัดแต้มเดิม (เข้าก้อนเดิมที่ยังไม่หมดอายุ) ----------
async function undoDebit(db, led, w, note) {
  const wal = await db.one('SELECT * FROM wallets WHERE member_id = $1 AND brand_id = $2 FOR UPDATE', [led.member_id, led.brand_id]);
  const uses = await db.q('SELECT u.lot_id, u.points FROM point_lot_uses u JOIN point_lots l ON l.id = u.lot_id WHERE u.ledger_id = $1 AND (l.expires_at IS NULL OR l.expires_at > now()) FOR UPDATE OF l', [led.id]);
  const back = uses.reduce((a, u) => a + u.points, 0);
  if (back > 0) {
    const balance = wal.balance + back;
    await db.q(`INSERT INTO point_ledger (member_id, brand_id, branch_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type, actor_id)
      VALUES ($1,$2,$3,'refund',$4,$5,'loga_use_rev',$6,$7,$8,'pos',$9)`, [led.member_id, led.brand_id, w.branchId, back, balance, String(led.id), 'loga-use-rev:' + led.id, note, w.actor]);
    for (const u of uses) await db.q('UPDATE point_lots SET remaining = remaining + $2 WHERE id = $1', [u.lot_id, u.points]);
    await db.q('UPDATE wallets SET balance = $3, updated_at = now() WHERE member_id = $1 AND brand_id = $2', [led.member_id, led.brand_id, balance]);
  } else {
    await db.q(`INSERT INTO point_ledger (member_id, brand_id, branch_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type, actor_id)
      VALUES ($1,$2,$3,'refund',0,$4,'loga_use_rev',$5,$6,$7,'pos',$8)`, [led.member_id, led.brand_id, w.branchId, wal.balance, String(led.id), 'loga-use-rev:' + led.id, note, w.actor]);
  }
  return back;
}
// รายการล่าสุดของเลขอ้างอิงนี้ (ที่ยังไม่ถูกแทนที่) + จำนวนครั้งที่เคยบันทึก
async function lastByRef(db, refType, revType, refId) {
  const rows = await db.q(`SELECT l.*, EXISTS (SELECT 1 FROM point_ledger r WHERE r.ref_type = $2 AND r.ref_id = l.id::text) AS undone
    FROM point_ledger l WHERE l.ref_type = $1 AND l.ref_id = $3 ORDER BY l.id DESC`, [refType, revType, refId]);
  return { last: rows.find((r) => !r.undone) || null, count: rows.length };
}

export default function (r) {
  const api = (path, fn, summary) => {
    const h = async (req, body, url) => {
      const p = { ...Object.fromEntries(url.searchParams), ...(body && typeof body === 'object' ? body : {}) };
      try { return okBody(await fn(req, p)); } catch (e) {
        if (e instanceof HttpError) return errBody(e.status, e.message, e.extra);
        if (e.code === '23505') return errBody(409, 'รายการซ้ำ');
        console.error('LOGA', path, e);
        return errBody(500, 'เกิดข้อผิดพลาดในระบบ');
      }
    };
    // ใช้ได้ทั้ง /api/<กลุ่ม>/<คำสั่ง> (ที่อยู่หลัก) และ /api/loga/<กลุ่ม>/<คำสั่ง> (แบบเดิม)
    for (const pre of ['/api/', '/api/loga/']) { r.post(pre + path, h, summary); r.get(pre + path, h, summary); }
  };

  // ที่อยู่หลัก (/api/loga/) เปิดในเบราว์เซอร์หรือใช้ทดสอบว่าเชื่อมถึง: บอกรายการ endpoint
  const index = async () => okBody({ service: 'CRM · API แบบ LOGA', endpoints: ENDPOINTS.map((e) => '/api/' + e) });
  for (const p of ['/api', '/api/loga']) { r.get(p, index); r.post(p, index); }

  // ---------- 01 main/login ----------
  const fails = new Map();   // กันเดารหัสผ่าน: ผิด 10 ครั้งใน 10 นาที ล็อกชื่อผู้ใช้นั้น 10 นาที
  api('main/login', async (_req, p) => {
    const user = str(p.user || p.username, 100).toLowerCase(); const pass = String(p.pass ?? p.password ?? ''); const uuid = str(p.uuid, 200);
    if (!user || !pass) throw bad('login_required', 'ใส่ user และ pass');
    const f = fails.get(user);
    if (f && f.n >= 10 && Date.now() - f.at < 600e3) throw new HttpError(429, 'locked', 'ใส่รหัสผิดหลายครั้ง รอ 10 นาทีแล้วลองใหม่');
    const a = await one('SELECT a.*, b.brand_id, b.name AS branch_name, b.is_active AS branch_active FROM loga_accounts a JOIN branches b ON b.id = a.branch_id WHERE a.id = $1', [user]);
    if (!a || !a.is_active || !checkPassword(normPass(pass), a.pass_hash)) {
      const n = f && Date.now() - f.at < 600e3 ? f.n + 1 : 1;
      fails.set(user, { n, at: n === 1 ? Date.now() : f.at });
      throw new HttpError(401, 'login_failed', 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
    }
    if (!a.branch_active) throw forbidden('สาขานี้ปิดใช้งาน');
    fails.delete(user);
    await q('UPDATE loga_accounts SET last_login_at = now() WHERE id = $1', [a.id]);
    return { token: signToken({ lg: a.id, ud: uuid || undefined, pv: passVer(a.pass_hash) }, null),
      mid: logaMid(a.brand_id), name: a.name, position: POSITION[a.position] || 'S', store_id: a.branch_id, store_name: a.branch_name };
  }, (b, out) => (out.code === LOGA_OK ? 'เข้าสู่ระบบ ' + out.data.store_id : out.msg));

  // ---------- 02 main/get_customer_info ----------
  api('main/get_customer_info', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    const m = await findMember(p);
    return customerOut(m, w, Math.min(100, Math.max(0, parseInt(p.limit, 10) || 20)), p);
  }, (b, out) => (out.code === LOGA_OK ? out.data.member_id : out.msg));

  // ---------- 03 main/set_customer_profile ----------
  // level: ตั้งระดับขั้นต่ำ (1/SILVER = เลิกตั้ง กลับไปคิดตามแต้ม) · ช่องอื่นที่ส่งมาจะถูกแก้ด้วย (ไม่ส่ง = ไม่แตะ) · ใช้ได้เฉพาะบัญชี manager
  api('main/set_customer_profile', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    if (w.position !== 'manager') throw forbidden('บัญชีนี้ไม่มีสิทธิ์แก้ข้อมูลสมาชิก (ต้องเป็น manager)');
    const m = await findMember(p);
    const set = {};
    if (p.fname !== undefined || p.lname !== undefined) {
      const [f0, ...l0] = String(m.full_name).split(/\s+/);
      const full = [p.fname !== undefined ? str(p.fname, 100) : f0, p.lname !== undefined ? str(p.lname, 100) : l0.join(' ')].filter(Boolean).join(' ');
      if (!full) throw bad('name_required', 'ชื่อว่างไม่ได้');
      set.full_name = full;
    } else if (p.name !== undefined) { if (!str(p.name)) throw bad('name_required', 'ชื่อว่างไม่ได้'); set.full_name = str(p.name, 200); }
    if (p.mail !== undefined || p.email !== undefined) {
      const e = str(p.mail ?? p.email, 200).toLowerCase();
      if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw bad('mail_invalid', 'อีเมลไม่ถูกต้อง');
      set.email = e || null;
    }
    if (p.address !== undefined) set.address = str(p.address, 500) || null;
    if (p.gender !== undefined) set.gender = parseGender(p.gender) || null;
    const bd = parseBirthday(p); if (bd !== undefined) set.birth_date = bd;
    const hasLevel = p.level !== undefined;
    const level = hasLevel ? parseLevel(p.level) : undefined;
    if (!hasLevel && !Object.keys(set).length) throw bad('nothing_to_update', 'ไม่มีข้อมูลที่จะแก้ (level, fname, lname, mail, address, gender, birthday)');
    await tx(async (db) => {
      const before = await db.one('SELECT full_name, email, address, gender, birth_date, (SELECT tier FROM member_tier_overrides WHERE member_id = $1 AND brand_id = $2) AS level FROM members WHERE id = $1 FOR UPDATE', [m.id, w.brandId]);
      const cols = Object.keys(set);
      if (cols.length) await db.q(`UPDATE members SET ${cols.map((c, i) => c + ' = $' + (i + 2)).join(', ')}, updated_at = now() WHERE id = $1`, [m.id, ...cols.map((c) => set[c])]);
      if (hasLevel) {
        if (level) await db.q('INSERT INTO member_tier_overrides (member_id, brand_id, tier, set_by) VALUES ($1,$2,$3,$4) ON CONFLICT (member_id, brand_id) DO UPDATE SET tier = EXCLUDED.tier, set_by = EXCLUDED.set_by, set_at = now()', [m.id, w.brandId, level, w.actor]);
        else await db.q('DELETE FROM member_tier_overrides WHERE member_id = $1 AND brand_id = $2', [m.id, w.brandId]);
      }
      await core.audit(db, by(w), 'loga_set_profile', { type: 'member', id: m.id },
        [hasLevel ? 'ระดับขั้นต่ำ ' + (level || 'คิดตามแต้ม') : '', cols.length ? 'แก้ ' + cols.join(', ') : ''].filter(Boolean).join(' · '),
        before, { ...set, ...(hasLevel ? { level } : {}) });
    });
    return customerOut(await one('SELECT * FROM members WHERE id = $1', [m.id]), w, 5, p);
  }, (b, out) => (out.code === LOGA_OK ? out.data.member_id + ' → ' + out.data.level_text : out.msg));

  // ---------- 06 points/add_customer_point ----------
  // point = แต้มที่ให้ (ไม่ส่ง = คิดจาก cost ตามกฎแต้มของแบรนด์) · reference = เลขบิล/ใบเสร็จ กันให้แต้มซ้ำ
  // เลขบิลเดียวกับที่ส่งเข้า /api/pos/transactions แล้วจะไม่ได้แต้มซ้ำ · replace_duplicate=1 แทนที่รายการเดิมของเลขอ้างอิงนี้
  api('points/add_customer_point', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    const m = await findMember(p);
    const br = await one('SELECT earn_enabled FROM branches WHERE id = $1', [w.branchId]);
    if (!br.earn_enabled) throw bad('earn_disabled', 'สาขานี้ปิดการสะสมแต้มไว้');
    const cost = p.cost !== undefined && p.cost !== '' ? Number(p.cost) : null;
    if (cost !== null && !(cost >= 0 && cost < 1e8)) throw bad('cost_invalid', 'cost ไม่ถูกต้อง');
    const rule = await core.currentRule({ q, one }, w.brandId);
    let point;
    if (p.point !== undefined && p.point !== '') {
      point = Number(p.point);
      if (!Number.isInteger(point) || point < 1 || point > 1e6) throw bad('point_invalid', 'point ต้องเป็นจำนวนเต็ม 1 ขึ้นไป');
    } else if (cost !== null) point = calcPoints(rule, { subtotal: cost, total: cost });
    else throw bad('point_required', 'ใส่ point หรือ cost');
    const ref = str(p.reference, 100) || null;
    const replace = truthy(p.replace_duplicate);
    const remark = str(p.remark, 200);
    const refId = ref ? w.branchId + ':' + ref : null;
    const res = await tx(async (db) => {
      let version = 1;
      if (ref) {
        const bill = await db.one('SELECT * FROM sales_transactions WHERE branch_id = $1 AND pos_bill_id = $2 FOR UPDATE', [w.branchId, ref]);
        const { last, count } = await lastByRef(db, 'loga_add', 'loga_add_rev', refId);
        // มีบิลแต่ไม่มีรายการเพิ่มแต้มจาก LOGA = บิลมาจาก /api/pos/transactions (แต้มให้ไปแล้วตอนปิดบิล)
        if (bill && !last)
          throw Object.assign(conflict('bill_recorded', 'บิล ' + ref + ' ได้แต้มจากระบบ POS ไปแล้ว'), { extra: { duplicate: 1, uid: logaUid(bill.member_id), point_added: bill.points_earned } });
        if (last && !replace) throw Object.assign(conflict('duplicate', 'เลขอ้างอิง ' + ref + ' บันทึกแล้ว (ส่ง replace_duplicate=1 ถ้าต้องการแทนที่)'),
          { extra: { duplicate: 1, uid: logaUid(last.member_id), transaction_id: String(last.id), point_added: last.points } });
        if (last) {
          await core.debit(db, { memberId: last.member_id, brandId: last.brand_id, branchId: w.branchId, type: 'refund', points: last.points, refType: 'loga_add_rev', refId: String(last.id),
            key: 'loga-add-rev:' + last.id, note: 'แทนที่รายการ ' + ref, actorType: 'pos', actorId: w.actor, capAtBalance: true });
        }
        version = count + 1;
        if (bill) await db.q('UPDATE sales_transactions SET member_id = $2, subtotal = $3, total = $3, points_earned = $4 WHERE id = $1', [bill.id, m.id, cost ?? bill.total, point]);
        else if (cost !== null && cost > 0) {
          await db.q(`INSERT INTO sales_transactions (pos_bill_id, branch_id, brand_id, member_id, channel, subtotal, discount, total, points_earned, rule_id, staff_id)
            VALUES ($1,$2,$3,$4,'pos',$5,0,$5,$6,$7,$8)`, [ref, w.branchId, w.brandId, m.id, cost, point, rule ? rule.id : null, w.actor]);
        }
      }
      await db.q('INSERT INTO member_brand_links (member_id, brand_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [m.id, w.brandId]);
      let out = { ledgerId: null };
      if (point > 0) {
        out = await core.credit(db, { memberId: m.id, brandId: w.brandId, branchId: w.branchId, type: 'earn', points: point, refType: ref ? 'loga_add' : 'loga_add_noref', refId: refId || '',
          key: ref ? 'loga-add:' + refId + ':' + version : 'loga-add:' + crypto.randomUUID(), note: (remark || 'เพิ่มแต้ม') + (ref ? ' · ' + ref : ''), actorType: 'pos', actorId: w.actor });
      }
      await core.audit(db, by(w), 'loga_add_point', { type: 'member', id: m.id }, '+' + point + ' แต้ม' + (ref ? ' · ' + ref : '') + (cost !== null ? ' · ' + cost + ' บาท' : '') + (version > 1 ? ' (แทนที่)' : ''));
      return out;
    });
    const { point: pt, history } = await pointInfo(m.id, w.brandId, 5);
    return { uid: logaUid(m.id), member_id: m.id, transaction_id: res.ledgerId ? String(res.ledgerId) : '', point_added: point, reference: ref || '', point: pt, history };
  }, (b, out) => (out.code === LOGA_OK ? '+' + out.data.point_added + ' แต้ม' : out.msg));

  // ---------- 07 points/use_customer_point ----------
  // pp_id = รหัสของรางวัล (หลังบ้าน › ของรางวัล) → ตัดแต้มตามราคารางวัล ออกคูปองแล้วบันทึกว่าใช้ที่ร้านทันที (ไม่ค้างในบัตร LINE)
  // ไม่ส่ง pp_id = ตัดแต้มตาม point ตรง ๆ · reference กันตัดซ้ำ · replace_duplicate=1 คืนแต้มรายการเดิมแล้วตัดใหม่ (เฉพาะแบบไม่มี pp_id)
  api('points/use_customer_point', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    const m = await findMember(p);
    const ref = str(p.reference, 100) || null;
    const remark = str(p.remark, 200);
    const replace = truthy(p.replace_duplicate);
    let point = null;
    if (p.point !== undefined && p.point !== '') {
      point = Number(p.point);
      if (!Number.isInteger(point) || point < 1 || point > 1e6) throw bad('point_invalid', 'point ต้องเป็นจำนวนเต็ม 1 ขึ้นไป');
    }
    const ppId = str(p.pp_id, 20);
    const res = await tx(async (db) => {
      if (ppId) {
        const rw = await db.one('SELECT id, brand_id, points_cost, name FROM rewards WHERE id = $1', [parseInt(ppId.replace(/\D/g, ''), 10) || 0]);
        if (!rw || rw.brand_id !== w.brandId) throw notFound('ไม่พบของรางวัล pp_id ' + ppId);
        if (point !== null && point !== rw.points_cost) throw bad('point_mismatch', 'ของรางวัลนี้ใช้ ' + rw.points_cost + ' แต้ม ไม่ใช่ ' + point);
        const red = await core.redeem(db, { memberId: m.id, rewardId: rw.id, key: 'loga:' + w.branchId + ':' + (ref || crypto.randomUUID()) + ':' + rw.id });
        if (red.duplicate) throw Object.assign(conflict('duplicate', 'เลขอ้างอิง ' + ref + ' แลกรางวัลนี้แล้ว'), { extra: { duplicate: 1, uid: logaUid(m.id), coupon_code: red.coupon ? red.coupon.code : '' } });
        await db.q("UPDATE member_coupons SET status = 'used', used_at = now(), used_branch_id = $2, used_by = $3 WHERE id = $1", [red.coupon.id, w.branchId, w.actor]);
        await core.audit(db, by(w), 'loga_use_point', { type: 'member', id: m.id }, 'แลก ' + rw.name + ' -' + rw.points_cost + ' แต้ม' + (ref ? ' · ' + ref : '') + (remark ? ' · ' + remark : ''));
        return { ledgerId: red.coupon.source_ref, used: rw.points_cost, coupon: { code: red.coupon.code, name: rw.name } };
      }
      if (point === null) throw bad('point_required', 'ใส่ point หรือ pp_id');
      let version = 1;
      const refId = ref ? w.branchId + ':' + ref : null;
      if (ref) {
        const { last, count } = await lastByRef(db, 'loga_use', 'loga_use_rev', refId);
        if (last && !replace) throw Object.assign(conflict('duplicate', 'เลขอ้างอิง ' + ref + ' ตัดแต้มแล้ว (ส่ง replace_duplicate=1 ถ้าต้องการแทนที่)'),
          { extra: { duplicate: 1, uid: logaUid(last.member_id), transaction_id: String(last.id), point_used: -last.points } });
        if (last) await undoDebit(db, last, w, 'แทนที่รายการ ' + ref);
        version = count + 1;
      }
      const d = await core.debit(db, { memberId: m.id, brandId: w.brandId, branchId: w.branchId, type: 'redeem', points: point, refType: ref ? 'loga_use' : 'loga_use_noref', refId: refId || '',
        key: ref ? 'loga-use:' + refId + ':' + version : 'loga-use:' + crypto.randomUUID(), note: (remark || 'ใช้แต้ม') + (ref ? ' · ' + ref : ''), actorType: 'pos', actorId: w.actor });
      await core.audit(db, by(w), 'loga_use_point', { type: 'member', id: m.id }, '-' + point + ' แต้ม' + (ref ? ' · ' + ref : '') + (remark ? ' · ' + remark : '') + (version > 1 ? ' (แทนที่)' : ''));
      return { ledgerId: d.ledgerId, used: point, coupon: null };
    });
    const { point: pt, history } = await pointInfo(m.id, w.brandId, 5);
    return { uid: logaUid(m.id), member_id: m.id, transaction_id: String(res.ledgerId), point_used: res.used, reference: ref || '', pp_id: ppId || '',
      ...(res.coupon ? { coupon_code: res.coupon.code, reward_name: res.coupon.name } : {}), point: pt, history };
  }, (b, out) => (out.code === LOGA_OK ? '-' + out.data.point_used + ' แต้ม' : out.msg));

  // ---------- 04 activities/get_activity_detail ----------
  // กิจกรรม = ของรางวัลแลกแต้ม (R<id>) และคูปองที่แจกอยู่ (C<id>) ของแบรนด์ · activity_id ว่าง = รายการที่เปิดอยู่ทั้งหมด
  api('activities/get_activity_detail', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    // แบบ LOGA: transaction_id = QR คูปองที่ POS สแกน (cp:… / CQ.…) → ตัดคูปอง · หรือเลขรายการแต้ม/เลขอ้างอิง → รายละเอียดรายการ
    // ตอบ {fullname, create_by, remark, left, source_id} · source_id = รหัสโปรโมชันใน POS ที่ผูกกับคูปอง (ว่าง = รหัสคูปอง)
    const txid = str(p.transaction_id, 300);
    if (txid) return isCouponQr(txid) ? useCouponByQr(txid, w, req) : pointTxnDetail(txid, w);
    const aid = str(p.activity_id || p.id, 20).toUpperCase();
    const kind = aid ? (aid.startsWith('C') ? 'C' : 'R') : null;
    const num = aid ? parseInt(aid.replace(/\D/g, ''), 10) || 0 : null;
    const DATE = (c) => `to_char(${c}, 'YYYY-MM-DD')`;
    const rewards = kind === 'C' ? [] : await q(`SELECT r.*, ${DATE('r.start_date')} AS s, ${DATE('r.end_date')} AS e, t.min_spend,
        (SELECT count(*)::int FROM point_ledger l WHERE l.entry_type = 'redeem' AND l.ref_type = 'reward' AND l.ref_id = r.id::text) AS used,
        (r.is_active AND (r.start_date IS NULL OR r.start_date <= (now() AT TIME ZONE 'Asia/Bangkok')::date) AND (r.end_date IS NULL OR r.end_date >= (now() AT TIME ZONE 'Asia/Bangkok')::date)) AS open
      FROM rewards r JOIN coupon_templates t ON t.id = r.coupon_template_id WHERE r.brand_id = $1 ${num !== null ? 'AND r.id = $2' : 'AND r.is_active'} ORDER BY r.points_cost, r.id`, num !== null ? [w.brandId, num] : [w.brandId]);
    const coupons = kind === 'R' ? [] : await q(`SELECT t.*, ${DATE("COALESCE(t.issue_from, t.valid_from) AT TIME ZONE 'Asia/Bangkok'")} AS s, ${DATE("COALESCE(t.issue_to, t.valid_to) AT TIME ZONE 'Asia/Bangkok'")} AS e,
        (SELECT count(*)::int FROM member_coupons c WHERE c.template_id = t.id) AS issued, (SELECT count(*)::int FROM member_coupons c WHERE c.template_id = t.id AND c.status = 'used') AS used,
        (${core.OPEN_TPL}) AS open
      FROM coupon_templates t WHERE (t.brand_id = $1 OR t.brand_id IS NULL) ${num !== null ? 'AND t.id = $2' : `AND ${core.OPEN_TPL}`} ORDER BY t.id`, num !== null ? [w.brandId, num] : [w.brandId]);
    const tiersText = (a) => (a && a.length ? 'เฉพาะระดับ ' + a.map((x) => LEVEL_TEXT[x] || x).join(' / ') : '');
    const list = [
      ...rewards.map((x) => ({ activity_id: 'R' + x.id, type: 'reward', name: x.name, detail: x.description || '', start_date: x.s || '', end_date: x.e || '',
        condition: ['ใช้ ' + x.points_cost + ' แต้ม', tiersText(x.tiers), x.limit_count ? 'แลกได้ ' + x.limit_count + ' ครั้ง/' + x.limit_period : '', Number(x.min_spend) ? 'ขั้นต่ำ ' + Number(x.min_spend) + ' บาท' : ''].filter(Boolean).join(' · '),
        point: x.points_cost, pp_id: String(x.id), quota: x.stock === null ? null : x.stock + x.used, used: x.used, remaining: x.stock, status: x.open ? 'open' : 'closed' })),
      ...coupons.map((x) => ({ activity_id: 'C' + x.id, type: x.kind === 'voucher' ? 'voucher' : 'coupon', name: x.title, detail: x.description || '', start_date: x.s || '', end_date: x.e || '',
        condition: [x.condition_text, tiersText(x.audience_tiers), Number(x.min_spend) ? 'ขั้นต่ำ ' + Number(x.min_spend) + ' บาท' : ''].filter(Boolean).join(' · '),
        point: 0, pp_id: '', quota: x.max_issue, used: x.used, remaining: x.max_issue ? Math.max(0, x.max_issue - x.issued) : null, status: x.open && x.is_active ? 'open' : 'closed' }))
    ];
    if (aid) { if (!list.length) throw notFound('ไม่พบกิจกรรม ' + aid); return { activity: list[0] }; }
    return { total: list.length, activities: list };
  }, (b, out) => (out.code !== LOGA_OK ? out.msg : out.data.coupon_id ? 'ใช้คูปอง ' + out.data.coupon_code + ' · POS ' + out.data.pos_code : out.data.activity ? out.data.activity.activity_id : out.data.type ? 'รายการ ' + out.data.source_id : (out.data.total ?? 0) + ' กิจกรรม'));

  // ---------- 05 activities/check_ref_code ----------
  // ตรวจรหัสโดยไม่เปลี่ยนสถานะ: รหัสคูปอง (HL-XXXX) · Voucher (VC-XXXX-XXXX) · QR คูปอง (CQ.) · โค้ดโปรโมชัน · เลขอ้างอิง/เลขบิลที่บันทึกแต้มแล้ว
  // สแกน QR คูปองที่ POS แบบ LOGA (get_activity_detail) = ใช้คูปองที่สาขานี้ทันที · QR ใช้ได้ครั้งเดียว
  // กดตรวจสอบซ้ำภายใน 10 นาทีจากสาขาเดิม (QR เดิม) ได้คำตอบเดิม ไม่ error
  // คำตอบแบบ LOGA จริง: {created, remark "<ชื่อ> use coupon", create_by "Customer", source_id (รหัสคูปอง ข้อความ), read_by, fullname, mobile_no,
  //   detail ["Description: ", "<รหัสโปรโมชันใน POS>\r\n<ชื่อคูปอง>\r\n\r\n<รายละเอียด>"], img}
  // POS อ่านบรรทัดแรกของ detail[1] ไปหาโปรโมชัน (ร้านใส่รหัสไว้บรรทัดแรกของคำอธิบายคูปองใน LOGA เช่น 528042)
  // → คูปองที่ยังไม่ตั้ง "รหัสโปรโมชันใน POS" ไม่ตัด (POS จะหาโปรโมชันไม่เจอ ลูกค้าเสียคูปองฟรี)
  const phoneLoga = (ph) => { const d = String(ph || '').replace(/\D/g, ''); return d ? '+66***' + d.slice(-4) : ''; };
  const baseUrl = (req) => (req.headers['x-forwarded-proto'] || 'https') + '://' + (req.headers['x-forwarded-host'] || req.headers.host || '');
  async function useCouponByQr(raw, w, req) {
    const cq = readCouponQr(raw);
    if (!cq) throw bad('qr_invalid', 'QR คูปองไม่ถูกต้อง');
    if (cq.expired) throw new HttpError(410, 'qr_expired', 'QR คูปองหมดอายุ ให้เปิด QR ใหม่');
    const out = (c, usedAt) => {
      const name = c.full_name || '';
      return { created: unix(usedAt), remark: (name ? name + ' ' : '') + 'use coupon', create_by: 'Customer', source_id: String(c.template_id), read_by: null,
        fullname: name, mobile_no: phoneLoga(c.phone),
        detail: ['Description: ', [c.pos_code, c.title].filter(Boolean).join('\r\n') + (c.description ? '\r\n\r\n' + c.description : '')],
        img: c.image_id ? baseUrl(req) + '/api/public/coupon-images/' + c.image_id : '',
        // ของ CRM เพิ่มเติม
        coupon_id: String(c.id), coupon_code: c.code, pos_code: c.pos_code, uid: logaUid(c.member_id), member_id: c.member_id, activity_id: 'C' + c.template_id };
    };
    return tx(async (db) => {
      const c = await db.one(`SELECT c.*, t.title, t.kind, t.pos_code, t.description, t.image_id, m.full_name, m.phone FROM member_coupons c JOIN coupon_templates t ON t.id = c.template_id
        LEFT JOIN members m ON m.id = c.member_id WHERE c.id = $1 FOR UPDATE OF c`, [cq.couponId]);
      if (!c) throw notFound('ไม่พบคูปอง');
      if (c.brand_id && c.brand_id !== w.brandId) throw bad('coupon_other_brand', 'คูปองนี้ใช้กับร้านนี้ไม่ได้');
      if (c.kind === 'voucher') throw bad('is_voucher', 'นี่คือ Voucher ใช้แทนเงินตอนชำระ ไม่ใช่คูปองโปรโมชัน');
      const once = await db.one('INSERT INTO coupon_qr_used (jti) VALUES ($1) ON CONFLICT DO NOTHING RETURNING jti', [cq.jti]);
      if (!once) {
        const again = c.status === 'used' && c.used_branch_id === w.branchId && c.used_at > new Date(Date.now() - 600e3);
        if (again) return out(c, c.used_at);
        throw conflict('qr_used', 'QR นี้ถูกสแกนไปแล้ว ให้เปิด QR คูปองใหม่');
      }
      if (c.status !== 'ready') throw conflict('coupon_used', c.status === 'used' ? 'คูปองนี้ใช้ไปแล้ว' : 'คูปองนี้ใช้ไม่ได้แล้ว');
      if (c.expires_at < new Date()) throw conflict('coupon_expired', 'คูปองนี้หมดอายุแล้ว');
      if (!c.pos_code) throw bad('coupon_no_pos_code', 'คูปอง "' + c.title + '" ยังไม่ได้ตั้งรหัสโปรโมชันใน POS (หลังบ้าน › คูปอง) · ยังไม่ตัดคูปอง');
      const u = await db.one("UPDATE member_coupons SET status = 'used', used_at = now(), used_branch_id = $2, used_by = $3 WHERE id = $1 RETURNING used_at", [c.id, w.branchId, w.actor]);
      await core.audit(db, by(w), 'loga_use_coupon', { type: 'member', id: c.member_id }, c.title + ' · ' + c.code + ' · ' + w.branchId + ' · POS ' + c.pos_code);
      return out(c, u.used_at);
    });
  }
  // รายละเอียดรายการแต้ม: เลขรายการ (transaction_id ที่ได้จาก add/use) หรือเลขอ้างอิงที่ส่งตอนให้/ตัดแต้มที่สาขานี้
  async function pointTxnDetail(raw, w) {
    const l = await one(`SELECT l.*, m.full_name FROM point_ledger l LEFT JOIN members m ON m.id = l.member_id
      WHERE l.brand_id = $1 AND (${/^\d{1,12}$/.test(raw) ? 'l.id = $2::bigint OR ' : ''}(l.ref_type IN ('loga_add', 'loga_use') AND l.ref_id = $3)) ORDER BY l.id DESC LIMIT 1`,
      [w.brandId, /^\d{1,12}$/.test(raw) ? raw : '0', w.branchId + ':' + raw]);
    if (!l) throw notFound('ไม่พบรายการ ' + raw);
    return { created: unix(l.created_at), remark: l.note || l.entry_type, create_by: l.branch_id || '', source_id: String(l.id), read_by: null,
      fullname: l.full_name || '', mobile_no: '', detail: [], img: '',
      uid: logaUid(l.member_id), member_id: l.member_id, point: l.points, balance: l.balance_after, type: l.entry_type };
  }

  api('activities/check_ref_code', async (req, p) => {
    const w = await who(req, p); await checkCard(p, w);
    const raw = str(p.ref_code || p.code || p.reference, 300);
    if (!raw) throw bad('ref_code_required', 'ใส่ ref_code');
    const member = str(p.cuid, 200) || str(p.pcard_id, 200) ? (await findMember(p)).id : null;
    let c = null;
    if (isCouponQr(raw)) {
      const cq = readCouponQr(raw);
      if (!cq) return { ref_code: raw, valid: 0, type: 'coupon_qr', status: 'invalid', reason: 'QR คูปองไม่ถูกต้อง' };
      c = await one('SELECT c.*, t.title, t.kind FROM member_coupons c JOIN coupon_templates t ON t.id = c.template_id WHERE c.id = $1', [cq.couponId]);
      if (c && cq.expired) return { ref_code: raw, valid: 0, type: 'coupon_qr', status: 'qr_expired', activity_id: 'C' + c.template_id, name: c.title, uid: logaUid(c.member_id), reason: 'QR หมดอายุ ให้ลูกค้ากด "ใช้คูปอง" ใหม่' };
    } else {
      c = await one('SELECT c.*, t.title, t.kind FROM member_coupons c JOIN coupon_templates t ON t.id = c.template_id WHERE c.code = $1', [core.normVoucherCode(raw)]);
    }
    if (c) {
      const used = await one(`SELECT ${TS('$1::timestamptz')} AS used_at, ${TS('$2::timestamptz')} AS exp`, [c.used_at, c.expires_at]);
      const status = c.status === 'ready' && c.expires_at < new Date() ? 'expired' : c.status;
      let reason = '';
      if (c.brand_id && c.brand_id !== w.brandId) reason = 'ใช้กับร้านนี้ไม่ได้';
      else if (member && c.member_id && c.member_id !== member) reason = 'ไม่ใช่ของสมาชิกนี้';
      else if (status !== 'ready') reason = status === 'used' ? 'ใช้ไปแล้ว' : status === 'expired' ? 'หมดอายุแล้ว' : 'ถูกยกเลิกแล้ว';
      return { ref_code: c.code, valid: reason ? 0 : 1, type: c.kind === 'voucher' ? 'voucher' : 'coupon', status, reason, activity_id: 'C' + c.template_id, name: c.title,
        uid: logaUid(c.member_id), expired_at: used.exp || '', used_at: c.used_at ? used.used_at : '', used_store_id: c.used_branch_id || '' };
    }
    const pc = await one(`SELECT p.*, t.title, ${TS('p.expires_at')} AS exp FROM promo_codes p JOIN coupon_templates t ON t.id = p.coupon_template_id WHERE p.code = $1`, [raw.toUpperCase()]);
    if (pc) {
      let reason = '';
      if (pc.brand_id && pc.brand_id !== w.brandId) reason = 'ใช้กับร้านนี้ไม่ได้';
      else if (pc.expires_at && pc.expires_at < new Date()) reason = 'หมดอายุแล้ว';
      else if (pc.max_uses !== null && pc.used_count >= pc.max_uses) reason = 'ถูกใช้ครบแล้ว';
      else if (member && await one("SELECT 1 FROM member_coupons WHERE member_id = $1 AND source = 'code' AND (source_ref = $2 OR template_id = $3)", [member, pc.code, pc.coupon_template_id])) reason = 'สมาชิกนี้ใช้โค้ดนี้แล้ว';
      return { ref_code: pc.code, valid: reason ? 0 : 1, type: 'promo_code', status: reason ? 'unavailable' : 'ready', reason, activity_id: 'C' + pc.coupon_template_id, name: pc.title,
        uid: '', expired_at: pc.exp || '', used_count: pc.used_count, max_uses: pc.max_uses };
    }
    // เลขอ้างอิง/เลขบิลที่สาขานี้บันทึกแต้มแล้ว (ใช้เช็กก่อนส่ง add_customer_point ซ้ำ)
    const bill = await one(`SELECT pos_bill_id, member_id, total, points_earned, status, ${TS('paid_at')} AS at FROM sales_transactions WHERE branch_id = $1 AND pos_bill_id = $2`, [w.branchId, raw]);
    const led = await one(`SELECT id, member_id, points, ref_type, ${TS('created_at')} AS at FROM point_ledger l WHERE ref_type IN ('loga_add', 'loga_use') AND ref_id = $1
      AND NOT EXISTS (SELECT 1 FROM point_ledger r WHERE r.ref_type IN ('loga_add_rev', 'loga_use_rev') AND r.ref_id = l.id::text) ORDER BY id DESC LIMIT 1`, [w.branchId + ':' + raw]);
    if (bill || led) {
      return { ref_code: raw, valid: 0, type: 'reference', status: 'used', reason: 'เลขอ้างอิงนี้บันทึกแต้มแล้ว', uid: logaUid((led && led.member_id) || (bill && bill.member_id)),
        transaction_id: led ? String(led.id) : '', amount: led ? led.points : bill.points_earned, cost: bill ? Number(bill.total) : null, used_at: (led && led.at) || bill.at, used_store_id: w.branchId };
    }
    return { ref_code: raw, valid: 0, type: 'unknown', status: 'not_found', reason: 'ไม่พบรหัสนี้' };
  }, (b, out) => (out.code === LOGA_OK ? out.data.type + ' · ' + out.data.status : out.msg));
}
