// แกนธุรกิจ: กระเป๋าแต้ม (ledger + lots), คูปอง, สมาชิก, ขาย/คืนเงิน
// ทุกฟังก์ชันรับ db ที่อยู่ใน transaction (จาก tx()) เพื่อให้ทั้งชุดสำเร็จหรือยกเลิกพร้อมกัน
import crypto from 'node:crypto';
import { conflict, bad, notFound, HttpError } from '../http.js';
import { calcPoints, memberIdOf, randomCode, sha256, DEV, REQUIRE_OTP, tierOf, tierFloor, checkMemberPin, readCouponQr } from '../util.js';
import { queueMessage } from './line.js';
import { loadCart, makePool, evalItems, consume } from './cart.js';

// สมาชิกของแบรนด์: สมัครกับแบรนด์ / ผูกกับแบรนด์ / เคยมีแต้มที่แบรนด์ ($1 = แบรนด์)
export const MEMBER_SCOPE = `(m.joined_brand_id = $1 OR EXISTS (SELECT 1 FROM member_brand_links k WHERE k.member_id = m.id AND k.brand_id = $1)
  OR EXISTS (SELECT 1 FROM point_ledger l WHERE l.member_id = m.id AND l.brand_id = $1))`;
export const currentRule = (db, brandId) => db.one('SELECT * FROM earn_rules WHERE brand_id = $1 AND effective_to IS NULL', [brandId]);

export async function audit(db, actor, action, entity, detail, before, after) {
  await db.q('INSERT INTO audit_logs (actor_type, actor_id, actor_name, action, entity_type, entity_id, detail, before_json, after_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [actor.type, actor.id || null, actor.name || null, action, entity?.type || null, entity?.id || null, detail || null, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]);
}

/* ---------------- แต้ม ---------------- */
async function lockWallet(db, memberId, brandId) {
  await db.q('INSERT INTO wallets (member_id, brand_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [memberId, brandId]);
  return db.one('SELECT * FROM wallets WHERE member_id = $1 AND brand_id = $2 FOR UPDATE', [memberId, brandId]);
}

// เพิ่มแต้ม: ledger + lot ใหม่ (มีวันหมดอายุตามกฎ)
export async function credit(db, e) {
  const w = await lockWallet(db, e.memberId, e.brandId);
  const dup = await db.one('SELECT id, balance_after FROM point_ledger WHERE idempotency_key = $1', [e.key]);
  if (dup) return { duplicate: true, ledgerId: dup.id, balance: dup.balance_after };
  const balance = w.balance + e.points;
  const led = await db.one(
    `INSERT INTO point_ledger (member_id, brand_id, branch_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type, actor_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [e.memberId, e.brandId, e.branchId || null, e.type, e.points, balance, e.refType || null, e.refId || null, e.key, e.note || null, e.actorType, e.actorId || null]);
  await db.q('UPDATE wallets SET balance = $3, updated_at = now() WHERE member_id = $1 AND brand_id = $2', [e.memberId, e.brandId, balance]);
  const rule = await currentRule(db, e.brandId);
  const months = rule ? rule.expiry_months : 0;
  await db.q(`INSERT INTO point_lots (member_id, brand_id, source_ledger_id, points, remaining, expires_at)
              VALUES ($1,$2,$3,$4,$4, CASE WHEN $5::int > 0 THEN now() + make_interval(months => $5::int) END)`,
    [e.memberId, e.brandId, led.id, e.points, months]);
  return { ledgerId: led.id, balance };
}

// ตัดแต้ม: ล็อกกระเป๋า กันแลกพร้อมกัน · ตัดล็อตที่ใกล้หมดอายุก่อน
// e.capAtBalance = true ใช้กับการคืนเงิน (ถ้าลูกค้าใช้แต้มไปแล้ว หักเท่าที่เหลือ)
export async function debit(db, e) {
  const w = await lockWallet(db, e.memberId, e.brandId);
  const dup = await db.one('SELECT id, balance_after, points FROM point_ledger WHERE idempotency_key = $1', [e.key]);
  if (dup) return { duplicate: true, ledgerId: dup.id, balance: dup.balance_after, points: -dup.points };
  let pts = e.points;
  if (w.balance < pts) {
    if (!e.capAtBalance) throw conflict('insufficient_points', 'แต้มไม่พอ');
    pts = w.balance;
  }
  let left = pts; const uses = [];
  const lots = await db.q('SELECT id, remaining FROM point_lots WHERE member_id = $1 AND brand_id = $2 AND remaining > 0 ORDER BY expires_at NULLS LAST, id FOR UPDATE', [e.memberId, e.brandId]);
  for (const l of lots) {
    if (left <= 0) break;
    const take = Math.min(l.remaining, left);
    await db.q('UPDATE point_lots SET remaining = remaining - $2 WHERE id = $1', [l.id, take]);
    uses.push([l.id, take]);
    left -= take;
  }
  const balance = w.balance - pts;
  const led = await db.one(
    `INSERT INTO point_ledger (member_id, brand_id, branch_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type, actor_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [e.memberId, e.brandId, e.branchId || null, e.type, -pts, balance, e.refType || null, e.refId || null, e.key, e.note || null, e.actorType, e.actorId || null]);
  await db.q('UPDATE wallets SET balance = $3, updated_at = now() WHERE member_id = $1 AND brand_id = $2', [e.memberId, e.brandId, balance]);
  // จดก้อนแต้มที่ใช้ (ยกเลิกการแลกคืนเข้าก้อนเดิมได้)
  for (const [lot, n] of uses) await db.q('INSERT INTO point_lot_uses (ledger_id, lot_id, points) VALUES ($1,$2,$3)', [led.id, lot, n]);
  return { ledgerId: led.id, balance, points: pts };
}

export async function walletsOf(db, memberId) {
  const brands = await db.q('SELECT id FROM brands WHERE is_active ORDER BY id');
  const rows = await db.q(
    `SELECT b.id AS brand_id, COALESCE(w.balance, 0) AS balance,
            COALESCE((SELECT sum(points) FROM point_ledger l WHERE l.member_id = $1 AND l.brand_id = b.id AND l.points > 0
                      AND l.entry_type NOT IN ('merge', 'refund') AND l.created_at > now() - interval '365 days'), 0) AS earned_12m,
            (SELECT min(expires_at) FROM point_lots p WHERE p.member_id = $1 AND p.brand_id = b.id AND p.remaining > 0) AS next_expiry,
            (SELECT tier FROM member_tier_overrides o WHERE o.member_id = $1 AND o.brand_id = b.id) AS tier_floor
       FROM brands b LEFT JOIN wallets w ON w.brand_id = b.id AND w.member_id = $1 WHERE b.is_active ORDER BY b.id`, [memberId]);
  const out = {};
  for (const b of brands) {
    const r = rows.find((x) => x.brand_id === b.id);
    const rule = await currentRule(db, b.id);
    // ระดับขั้นต่ำที่ตั้งเอง (main/set_customer_profile ของ LOGA) ทำให้ระดับสูงขึ้นได้ ไม่ทำให้ต่ำลง
    out[b.id] = { balance: r.balance, earned12m: r.earned_12m, tier: tierOf(rule, Math.max(r.earned_12m, tierFloor(rule, r.tier_floor))), tierFloor: r.tier_floor || null, nextExpiry: r.next_expiry };
  }
  return out;
}

// แต้มหมดอายุ (เรียกจาก worker)
export async function expireLots(db) {
  const lots = await db.q('SELECT id, member_id, brand_id, remaining FROM point_lots WHERE remaining > 0 AND expires_at < now() ORDER BY id LIMIT 500');
  for (const l of lots) {
    await db.q('UPDATE point_lots SET remaining = 0 WHERE id = $1', [l.id]);
    const w = await lockWallet(db, l.member_id, l.brand_id);
    const pts = Math.min(l.remaining, w.balance);
    if (pts <= 0) continue;
    const balance = w.balance - pts;
    await db.q(`INSERT INTO point_ledger (member_id, brand_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type)
                VALUES ($1,$2,'expire',$3,$4,'lot',$5,$6,'แต้มหมดอายุ','system') ON CONFLICT (idempotency_key) DO NOTHING`,
      [l.member_id, l.brand_id, -pts, balance, String(l.id), 'expire:' + l.id]);
    await db.q('UPDATE wallets SET balance = $3, updated_at = now() WHERE member_id = $1 AND brand_id = $2', [l.member_id, l.brand_id, balance]);
  }
  return lots.length;
}

/* ---------------- คูปอง ---------------- */
export async function issueCoupon(db, { memberId, templateId, source, sourceRef }) {
  const t = await db.one('SELECT t.*, b.code_prefix FROM coupon_templates t LEFT JOIN brands b ON b.id = t.brand_id WHERE t.id = $1', [templateId]);
  if (!t) throw notFound('ไม่พบแม่แบบคูปอง');
  if (sourceRef) {
    const ex = await db.one('SELECT * FROM member_coupons WHERE member_id = $1 AND source = $2 AND source_ref = $3', [memberId, source, String(sourceRef)]);
    if (ex) return ex;
  }
  // จำกัดจำนวนใบทั้งหมด: ล็อกแม่แบบไว้ระหว่างนับ กันแจกเกินเมื่อมีคนรับพร้อมกัน
  if (t.max_issue) {
    await db.q('SELECT id FROM coupon_templates WHERE id = $1 FOR UPDATE', [t.id]);
    const n = await db.one('SELECT count(*)::int AS n FROM member_coupons WHERE template_id = $1', [t.id]);
    if (n.n >= t.max_issue) throw conflict('coupon_sold_out', 'คูปองนี้ถูกแจกครบจำนวนแล้ว');
  }
  // วันหมดอายุ: แบบช่วงวันที่ = วันสุดท้ายของช่วง · แบบระยะเวลา = นับจากวันที่ได้รับ (ไม่เกินวันสุดท้ายถ้ามี)
  const byDays = new Date(Date.now() + t.valid_days * 864e5);
  const expires = t.validity === 'dates' && t.valid_to ? t.valid_to : (t.valid_to && t.valid_to < byDays ? t.valid_to : byDays);
  for (let i = 0; i < 6; i++) {
    const code = (t.code_prefix || 'GR') + '-' + randomCode(4 + (i > 3 ? 2 : 0));
    const row = await db.one(
      `INSERT INTO member_coupons (code, template_id, member_id, brand_id, source, source_ref, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO NOTHING RETURNING *`,
      [code, templateId, memberId, t.brand_id, source, sourceRef ? String(sourceRef) : null, expires]);
    if (row) return row;
  }
  throw new Error('could not allocate coupon code');
}

// คูปองที่อยู่ในช่วงแจก (ยังไม่หมดเขตใช้) ของแบรนด์
export const OPEN_TPL = `t.is_active AND (t.issue_from IS NULL OR t.issue_from <= now()) AND (t.issue_to IS NULL OR t.issue_to >= now())
  AND (t.valid_to IS NULL OR t.valid_to > now())`;

// แจกคูปองอัตโนมัติ (ประเภททั่วไป/วันเกิด) ให้สมาชิกที่ตรงเงื่อนไข · เรียกตอนลูกค้าเปิดหน้าสมาชิก และตอน POS สแกน
// จึงครอบคลุมทั้งสมาชิกเดิมและสมาชิกใหม่ โดยไม่ต้องไล่แจกทั้งฐานล่วงหน้า · แจกซ้ำไม่ได้ (unique member+source+ref)
export async function autoIssue(db, memberId, brandId) {
  const tpls = await db.q(`SELECT t.* FROM coupon_templates t WHERE t.brand_id = $1 AND t.kind IN ('general','birthday') AND ${OPEN_TPL}
    AND NOT EXISTS (SELECT 1 FROM member_coupons c WHERE c.member_id = $2 AND c.template_id = t.id
      AND (t.kind = 'general' OR c.issued_at > date_trunc('year', now() AT TIME ZONE 'Asia/Bangkok') AT TIME ZONE 'Asia/Bangkok'))`, [brandId, memberId]);
  if (!tpls.length) return [];
  const m = await db.one(`SELECT m.birth_date, extract(month FROM m.birth_date)::int AS bmonth, extract(month FROM now() AT TIME ZONE 'Asia/Bangkok')::int AS nmonth,
      extract(year FROM now() AT TIME ZONE 'Asia/Bangkok')::int AS nyear, COALESCE(l.follow_status, '') AS follow
    FROM members m LEFT JOIN member_brand_links l ON l.member_id = m.id AND l.brand_id = $2 WHERE m.id = $1 AND m.status = 'active'`, [memberId, brandId]);
  if (!m) return [];
  let tier = null;
  const out = [];
  for (const t of tpls) {
    if (t.followers_only && m.follow !== 'follow') continue;
    if (t.kind === 'birthday' && (!m.birth_date || m.bmonth !== m.nmonth)) continue;
    if (t.audience_tiers && t.audience_tiers.length) {
      if (!tier) tier = (await walletsOf(db, memberId))[brandId].tier.name;
      if (!t.audience_tiers.includes(tier)) continue;
    }
    try {
      out.push(await issueCoupon(db, { memberId, templateId: t.id, source: t.kind === 'birthday' ? 'birthday' : 'auto', sourceRef: t.kind === 'birthday' ? t.id + ':' + m.nyear : String(t.id) }));
    } catch (e) { if (e.code !== 'coupon_sold_out') throw e; }
  }
  return out;
}

// พนักงานมอบคูปองให้สมาชิกรายคน (ประเภทของขวัญ หรือคูปองอื่นที่ยังเปิดอยู่)
export async function giftCoupon(db, { memberId, templateId, by }) {
  const t = await db.one(`SELECT t.* FROM coupon_templates t WHERE t.id = $1 AND t.kind <> 'internal' AND ${OPEN_TPL}`, [templateId]);
  if (!t) throw bad('coupon_closed', 'คูปองนี้ปิดอยู่หรือหมดช่วงแจกแล้ว');
  const c = await issueCoupon(db, { memberId, templateId, source: 'gift', sourceRef: 'gift:' + by.id + ':' + Date.now() });
  await audit(db, { type: 'staff', id: by.id, name: by.name }, 'gift_coupon', { type: 'member', id: memberId }, 'มอบคูปอง ' + t.title);
  return c;
}

export async function expireCoupons(db) {
  await db.q("DELETE FROM coupon_qr_used WHERE used_at < now() - interval '1 day'");
  return (await db.q("UPDATE member_coupons SET status = 'expired' WHERE status = 'ready' AND expires_at < now() RETURNING id")).length;
}

/* ---------------- สมาชิก ---------------- */
export const memberByLine = (db, lineUserId) => db.one(
  `SELECT m.* FROM member_line_identities i JOIN members m ON m.id = i.member_id WHERE i.line_user_id = $1 AND m.status = 'active'`, [lineUserId]);

async function syncFollowLinks(db, memberId, lineUserId) {
  // OA ที่ลูกค้าแอดไว้ก่อนสมัคร → ใส่สถานะให้สมาชิก
  await db.q(`INSERT INTO member_brand_links (member_id, brand_id, follow_status, follow_changed_at)
              SELECT $1, brand_id, status, changed_at FROM line_followers WHERE line_user_id = $2
              ON CONFLICT (member_id, brand_id) DO UPDATE SET follow_status = EXCLUDED.follow_status, follow_changed_at = EXCLUDED.follow_changed_at`, [memberId, lineUserId]);
}

export async function createOtp(db, phone, lineUserId) {
  const recent = await db.one("SELECT count(*)::int AS n FROM otp_requests WHERE phone = $1 AND created_at > now() - interval '10 minutes'", [phone]);
  if (recent.n >= 5) throw new HttpError(429, 'otp_rate_limited', 'ขอ OTP บ่อยเกินไป ลองใหม่ในอีก 10 นาที');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await db.q("INSERT INTO otp_requests (phone, line_user_id, code_hash, expires_at) VALUES ($1,$2,$3, now() + interval '5 minutes')", [phone, lineUserId, sha256(phone + ':' + code)]);
  if (!DEV) await db.q("INSERT INTO outbox (kind, payload) VALUES ('sms_otp', $1)", [JSON.stringify({ phone, code })]);
  return DEV ? code : null;
}
export async function verifyOtp(db, phone, code, lineUserId) {
  const r = await db.one("SELECT * FROM otp_requests WHERE phone = $1 AND (line_user_id = $2::text OR $2::text IS NULL) AND verified_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1 FOR UPDATE", [phone, lineUserId || null]);
  if (!r) return false;
  if (r.attempts >= 5) return false;
  if (r.code_hash !== sha256(phone + ':' + code)) { await db.q('UPDATE otp_requests SET attempts = attempts + 1 WHERE id = $1', [r.id]); return false; }
  await db.q('UPDATE otp_requests SET verified_at = now() WHERE id = $1', [r.id]);
  return true;
}

export async function register(db, f) {
  if (await memberByLine(db, f.lineUserId)) throw conflict('already_member', 'บัญชี LINE นี้เป็นสมาชิกแล้ว');
  // OTP ถูกตรวจแล้วใน transaction แยก (เพื่อให้นับจำนวนครั้งที่ใส่ผิดได้จริง) ที่นี่ตรวจว่ามีการยืนยันล่าสุดของเบอร์ + LINE นี้
  const ok = await db.one("SELECT id FROM otp_requests WHERE phone = $1 AND line_user_id = $2 AND verified_at > now() - interval '15 minutes' ORDER BY id DESC LIMIT 1", [f.phone, f.lineUserId]);
  if (REQUIRE_OTP && !ok) throw bad('otp_required', 'ยืนยันเบอร์ด้วย OTP ก่อนสมัคร');
  const brand = await db.one('SELECT * FROM brands WHERE id = $1 AND is_active', [f.brandId]);
  if (!brand) throw bad('brand_invalid', 'ไม่พบแบรนด์');

  const existing = await db.one("SELECT * FROM members WHERE phone = $1 AND status = 'active' FOR UPDATE", [f.phone]);
  if (existing) {
    // ไม่มี OTP = พิสูจน์ไม่ได้ว่าเป็นเจ้าของเบอร์ → ไม่ผูกให้เอง (กันคนใส่เบอร์ผู้อื่นแล้วได้แต้มไป)
    if (!ok) throw conflict('phone_exists', 'เบอร์นี้เป็นสมาชิกอยู่แล้ว กรุณาติดต่อพนักงานที่ร้านเพื่อยืนยันและผูกบัญชีกับ LINE');
    // เบอร์นี้มีบัญชีอยู่แล้ว และเพิ่งยืนยัน OTP → ผูก LINE กับบัญชีเดิม (ไม่สร้างใหม่)
    await db.q('INSERT INTO member_line_identities (line_user_id, member_id, display_name) VALUES ($1,$2,$3) ON CONFLICT (line_user_id) DO UPDATE SET member_id = EXCLUDED.member_id, linked_at = now()', [f.lineUserId, existing.id, f.displayName || null]);
    await db.q('UPDATE members SET phone_verified_at = now(), updated_at = now() WHERE id = $1', [existing.id]);
    await syncFollowLinks(db, existing.id, f.lineUserId);
    await setConsent(db, existing.id, f.brandId, !!f.marketing);
    await audit(db, { type: 'member', id: existing.id }, 'link_line', { type: 'member', id: existing.id }, 'ผูก LINE กับสมาชิกเดิมผ่าน OA ' + brand.short_name);
    return { member: existing, linked: true };
  }

  return createMember(db, f, brand, ok);
}

// สร้างสมาชิกใหม่ + แต้ม/คูปองต้อนรับ · ใช้ทั้งสมัครผ่าน LINE (f.lineUserId) และพนักงานเพิ่มจากหลังบ้าน (ไม่มี LINE)
// ลูกค้าที่พนักงานเพิ่มให้ มาสมัครผ่าน LINE ด้วยเบอร์เดิม + OTP ภายหลัง → ผูก LINE กับบัญชีนี้ (ดู register)
async function createMember(db, f, brand, verified) {
  const no = (await db.one("SELECT nextval('member_no') AS n")).n;
  const id = memberIdOf(no);
  let home = f.branchId ? await db.one('SELECT id FROM branches WHERE id = $1 AND brand_id = $2', [f.branchId, f.brandId]) : null;
  if (!home) home = await db.one('SELECT id FROM branches WHERE brand_id = $1 AND is_active ORDER BY id LIMIT 1', [f.brandId]);
  const m = await db.one(
    `INSERT INTO members (id, full_name, phone, phone_verified_at, birth_date, home_branch_id, joined_brand_id, privacy_accepted_at, privacy_version)
     VALUES ($1,$2,$3, $8, $4, $5, $6, now(), $7) RETURNING *`,
    [id, f.name, f.phone, f.birthday || null, home ? home.id : null, f.brandId, f.privacyVersion || '2026-01', verified ? new Date() : null]);
  if (f.lineUserId) {
    await db.q('INSERT INTO member_line_identities (line_user_id, member_id, display_name) VALUES ($1,$2,$3)', [f.lineUserId, id, f.displayName || null]);
    await syncFollowLinks(db, id, f.lineUserId);
  }
  await setConsent(db, id, f.brandId, !!f.marketing);

  const rule = await currentRule(db, f.brandId);
  let welcomePts = 0;
  if (rule && rule.welcome_points > 0) {
    welcomePts = rule.welcome_points;
    await credit(db, { memberId: id, brandId: f.brandId, branchId: home?.id, type: 'welcome', points: welcomePts, key: 'welcome:' + id + ':' + f.brandId, note: 'แต้มต้อนรับสมาชิกใหม่', actorType: 'system' });
  }
  // คูปองต้อนรับ: ทุกใบประเภท "ต้อนรับ" ของแบรนด์ที่ยังอยู่ในช่วงแจก
  let coupon = null; const titles = [];
  // ตั้งให้เฉพาะบางสาขาได้: ได้เมื่อสาขาประจำที่เลือกตอนสมัครอยู่ในรายการ
  for (const t of await db.q(`SELECT t.* FROM coupon_templates t WHERE t.brand_id = $1 AND t.kind = 'welcome' AND ${OPEN_TPL}
      AND (t.branch_ids IS NULL OR $2::text = ANY(t.branch_ids)) ORDER BY t.id`, [f.brandId, home ? home.id : null])) {
    try {
      const c = await issueCoupon(db, { memberId: id, templateId: t.id, source: 'welcome', sourceRef: f.brandId + ':' + t.id });
      coupon = coupon || c; titles.push(t.title);
    } catch (e) { if (e.code !== 'coupon_sold_out') throw e; }
  }
  if (f.lineUserId) await queueMessage(db, { brandId: f.brandId, lineUserId: f.lineUserId, kind: 'welcome', data: { memberId: id, pts: welcomePts, coupon: titles.length ? titles.join(', ') : null } });
  if (f.staff) await audit(db, { type: 'staff', id: f.staff.id, name: f.staff.name }, 'add_member', { type: 'member', id }, 'เพิ่มสมาชิกจากหลังบ้าน ' + brand.short_name);
  else await audit(db, { type: 'member', id }, 'register', { type: 'member', id }, 'สมัครผ่าน OA ' + brand.short_name);
  return { member: m, linked: false, welcomePoints: welcomePts, coupon };
}

// พนักงานเพิ่มสมาชิกเอง (ลูกค้ายินยอมที่หน้าร้าน) · เบอร์ซ้ำ = บอกเลขสมาชิกเดิม ไม่สร้างซ้ำ
export async function registerByStaff(db, f) {
  const brand = await db.one('SELECT * FROM brands WHERE id = $1 AND is_active', [f.brandId]);
  if (!brand) throw bad('brand_invalid', 'ไม่พบแบรนด์');
  const existing = await db.one("SELECT id FROM members WHERE phone = $1 AND status = 'active'", [f.phone]);
  if (existing) throw conflict('phone_exists', 'เบอร์นี้เป็นสมาชิกอยู่แล้ว (' + existing.id + ')');
  return createMember(db, { ...f, lineUserId: null, privacyVersion: 'staff:' + f.staff.id }, brand, false);
}

export async function setConsent(db, memberId, brandId, marketing) {
  await db.q(`INSERT INTO member_brand_links (member_id, brand_id, marketing_consent, consent_changed_at) VALUES ($1,$2,$3, now())
              ON CONFLICT (member_id, brand_id) DO UPDATE SET marketing_consent = EXCLUDED.marketing_consent, consent_changed_at = now()`, [memberId, brandId, marketing]);
}

/* ---------------- แลกแต้ม ---------------- */
/* ---------------- ของรางวัล ---------------- */
const TIER_NAMES = { SILVER: 'Silver', GOLD: 'Gold', PLATINUM: 'Platinum', DIAMOND: 'Diamond' };
const PERIOD_NAMES = { day: 'วันนี้', week: 'สัปดาห์นี้', month: 'เดือนนี้', year: 'ปีนี้', all: '' };
// ของรางวัลที่อยู่ในช่วงวันที่เปิดแลก (เวลาไทย) · คูปองที่ผูกไว้ต้องยังเปิดแจกอยู่
const REWARD_SQL = `SELECT r.*, to_char(r.end_date, 'YYYY-MM-DD') AS end_day, t.discount_type, t.discount_value, t.min_spend, t.badge_big, t.valid_days, t.title AS coupon_title,
    (${OPEN_TPL}) AS tpl_open
  FROM rewards r JOIN coupon_templates t ON t.id = r.coupon_template_id`;
const REWARD_OPEN = `r.is_active AND (r.start_date IS NULL OR r.start_date <= (now() AT TIME ZONE 'Asia/Bangkok')::date)
  AND (r.end_date IS NULL OR r.end_date >= (now() AT TIME ZONE 'Asia/Bangkok')::date)`;
// จำนวนครั้งที่สมาชิกแลกรางวัลนี้ในช่วงเวลาที่จำกัด (วัน/สัปดาห์/เดือน/ปี ตามเวลาไทย หรือทั้งหมด)
async function redeemedCount(db, memberId, r) {
  const since = r.limit_period === 'all' ? '' : ` AND created_at >= date_trunc('${r.limit_period}', now() AT TIME ZONE 'Asia/Bangkok') AT TIME ZONE 'Asia/Bangkok'`;
  // การแลกที่ยกเลิกแล้ว (คูปอง void) ไม่นับ
  return (await db.one(`SELECT count(*)::int AS n FROM point_ledger WHERE member_id = $1 AND entry_type = 'redeem' AND ref_type = 'reward' AND ref_id = $2${since}
    AND NOT EXISTS (SELECT 1 FROM member_coupons mc WHERE mc.source = 'redeem' AND mc.source_ref = point_ledger.id::text AND mc.status = 'void')`, [memberId, String(r.id)])).n;
}
// เหตุผลที่สมาชิกคนนี้แลกรางวัลนี้ไม่ได้ (null = แลกได้ ถ้าแต้มพอ) · tier = ระดับปัจจุบันของสมาชิก
async function rewardProblem(db, r, { memberId, tier }) {
  if (r.stock !== null && r.stock <= 0) return { code: 'out_of_stock', msg: 'ของรางวัลหมดแล้ว' };
  if (r.kind === 'coupon' && !r.tpl_open) return { code: 'reward_closed', msg: 'คูปองของรางวัลนี้ปิดแจกแล้ว' };
  if (r.tiers && r.tiers.length && tier && !r.tiers.includes(tier)) return { code: 'tier_required', msg: 'เฉพาะสมาชิกระดับ ' + r.tiers.map((x) => TIER_NAMES[x] || x).join(' / ') };
  if (r.limit_count && memberId && (await redeemedCount(db, memberId, r)) >= r.limit_count) {
    return { code: 'limit_reached', msg: 'แลกครบ ' + r.limit_count + ' ครั้ง' + (PERIOD_NAMES[r.limit_period] ? 'ใน' + PERIOD_NAMES[r.limit_period] : 'แล้ว') };
  }
  return null;
}
const tierNow = async (db, memberId, brandId) => (memberId ? (await walletsOf(db, memberId))[brandId]?.tier?.name : null);
// รายการของรางวัลของแบรนด์สำหรับสมาชิกคนหนึ่ง (memberId ว่าง = ดูอย่างเดียว) · why = เหตุผลที่แลกไม่ได้
export async function rewardsFor(db, { brandId, memberId }) {
  const rows = await db.q(REWARD_SQL + ' WHERE r.brand_id = $1 AND ' + REWARD_OPEN + ' ORDER BY r.points_cost', [brandId]);
  const tier = await tierNow(db, memberId, brandId);
  const out = [];
  for (const r of rows) {
    const p = await rewardProblem(db, r, { memberId, tier });
    out.push({ ...r, why: p ? p.msg : null });
  }
  return out;
}

// ยกเลิกการแลกได้ไหม + จะคืนกี่แต้ม (คูปองจากการแลกที่ยังไม่ใช้และยังไม่หมดอายุ)
// คืนเข้าก้อนเดิมตามวันหมดอายุเดิม · ก้อนที่หมดอายุไปแล้วไม่คืน · แลกก่อนมีการจดก้อน (ไม่มี point_lot_uses) คืนเป็นก้อนใหม่ตามกฎแต้ม
export async function cancelInfo(db, coupons) {
  const list = coupons.filter((c) => c.source === 'redeem' && c.status === 'ready' && new Date(c.expires_at) > new Date() && /^\d+$/.test(String(c.source_ref || '')));
  const out = new Map();
  if (!list.length) return out;
  // ยกเลิกได้เฉพาะวันที่แลก (เวลาไทย)
  const led = await db.q(`SELECT id, -points AS cost FROM point_ledger WHERE id = ANY($1::bigint[]) AND entry_type = 'redeem'
    AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date`, [list.map((c) => c.source_ref)]);
  const uses = await db.q('SELECT u.ledger_id, u.points, (l.expires_at IS NULL OR l.expires_at > now()) AS alive FROM point_lot_uses u JOIN point_lots l ON l.id = u.lot_id WHERE u.ledger_id = ANY($1::bigint[])', [led.map((l) => l.id)]);
  for (const c of list) {
    const l = led.find((x) => String(x.id) === String(c.source_ref)); if (!l) continue;
    const mine = uses.filter((u) => String(u.ledger_id) === String(l.id));
    const restore = mine.length ? mine.filter((u) => u.alive).reduce((a, u) => a + u.points, 0) : l.cost;
    out.set(String(c.id), { cost: l.cost, restore, lost: l.cost - restore });
  }
  return out;
}
export async function cancelRedeem(db, { memberId, couponId, by }) {
  const c = await db.one('SELECT * FROM member_coupons WHERE id = $1 FOR UPDATE', [parseInt(String(couponId).replace(/\D/g, ''), 10)]);
  if (!c || (memberId && c.member_id !== memberId)) throw notFound('ไม่พบคูปอง');
  if (c.source !== 'redeem') throw bad('not_redeemed', 'คูปองนี้ไม่ได้มาจากการแลกแต้ม');
  if (c.status !== 'ready' || c.expires_at < new Date()) throw conflict('coupon_unusable', 'ยกเลิกได้เฉพาะคูปองที่ยังไม่ได้ใช้และยังไม่หมดอายุ');
  const info = (await cancelInfo(db, [c])).get(String(c.id));
  if (!info) throw bad('cancel_closed', 'ยกเลิกการแลกคืนแต้มได้เฉพาะวันที่แลกเท่านั้น');
  const led = await db.one('SELECT * FROM point_ledger WHERE id = $1', [c.source_ref]);
  const w = await lockWallet(db, c.member_id, led.brand_id);
  const uses = await db.q('SELECT u.lot_id, u.points FROM point_lot_uses u JOIN point_lots l ON l.id = u.lot_id WHERE u.ledger_id = $1 AND (l.expires_at IS NULL OR l.expires_at > now()) FOR UPDATE OF l', [led.id]);
  const balance = w.balance + info.restore;
  if (info.restore > 0) {
    const back = await db.one(`INSERT INTO point_ledger (member_id, brand_id, entry_type, points, balance_after, ref_type, ref_id, idempotency_key, note, actor_type, actor_id)
      VALUES ($1,$2,'refund',$3,$4,'redeem_cancel',$5,$6,$7,$8,$9) RETURNING id`, [c.member_id, led.brand_id, info.restore, balance, String(led.id), 'redeem-cancel:' + led.id,
      'ยกเลิกการแลก ' + (led.note || '').replace(/^แลก /, '') + (info.lost ? ' (หมดอายุแล้ว ' + info.lost + ' แต้ม)' : ''), by.type, by.id]);
    if (uses.length) for (const u of uses) await db.q('UPDATE point_lots SET remaining = remaining + $2 WHERE id = $1', [u.lot_id, u.points]);
    else {
      const rule = await currentRule(db, led.brand_id); const months = rule ? rule.expiry_months : 0;
      await db.q(`INSERT INTO point_lots (member_id, brand_id, source_ledger_id, points, remaining, expires_at) VALUES ($1,$2,$3,$4,$4, CASE WHEN $5::int > 0 THEN now() + make_interval(months => $5::int) END)`,
        [c.member_id, led.brand_id, back.id, info.restore, months]);
    }
    await db.q('UPDATE wallets SET balance = $3, updated_at = now() WHERE member_id = $1 AND brand_id = $2', [c.member_id, led.brand_id, balance]);
  }
  await db.q("UPDATE member_coupons SET status = 'void', voided_at = now(), reserved_ref = NULL, reserved_until = NULL, reserved_at = NULL WHERE id = $1", [c.id]);
  if (led.ref_type === 'reward') await db.q('UPDATE rewards SET stock = stock + 1 WHERE id = $1 AND stock IS NOT NULL', [parseInt(led.ref_id, 10)]);
  await audit(db, by, 'cancel_redeem', { type: 'member', id: c.member_id }, 'ยกเลิกการแลก ' + c.code + ' · คืน ' + info.restore + ' แต้ม' + (info.lost ? ' (หมดอายุ ' + info.lost + ')' : ''));
  return { restored: info.restore, lost: info.lost, balance: info.restore > 0 ? balance : w.balance };
}

export async function redeem(db, { memberId, rewardId, key }) {
  const r = await db.one(REWARD_SQL + ' WHERE r.id = $1 FOR UPDATE OF r', [rewardId]);
  if (!r || !r.is_active) throw notFound('ไม่พบของรางวัลนี้');
  const ikey = 'redeem:' + memberId + ':' + key;
  const dup = await db.one('SELECT id FROM point_ledger WHERE idempotency_key = $1', [ikey]);
  if (dup) return { duplicate: true, coupon: await db.one("SELECT * FROM member_coupons WHERE member_id = $1 AND source = 'redeem' AND source_ref = $2", [memberId, String(dup.id)]) };
  const open = await db.one('SELECT 1 FROM rewards r WHERE r.id = $1 AND ' + REWARD_OPEN, [r.id]);
  if (!open) throw bad('reward_closed', 'ของรางวัลนี้ยังไม่เปิดแลกหรือหมดเวลาแลกแล้ว');
  const p = await rewardProblem(db, r, { memberId, tier: await tierNow(db, memberId, r.brand_id) });
  if (p) throw p.code === 'out_of_stock' || p.code === 'limit_reached' ? conflict(p.code, p.msg) : bad(p.code, p.msg);
  const d = await debit(db, { memberId, brandId: r.brand_id, type: 'redeem', points: r.points_cost, refType: 'reward', refId: String(r.id), key: ikey, note: 'แลก ' + r.name, actorType: 'member', actorId: memberId });
  if (r.stock !== null) await db.q('UPDATE rewards SET stock = stock - 1 WHERE id = $1', [r.id]);
  const coupon = await issueCoupon(db, { memberId, templateId: r.coupon_template_id, source: 'redeem', sourceRef: d.ledgerId });
  return { coupon, balance: d.balance, reward: r };
}

export async function claimCode(db, { memberId, brandId, code }) {
  const p = await db.one('SELECT * FROM promo_codes WHERE code = $1 FOR UPDATE', [String(code || '').trim().toUpperCase()]);
  if (!p || (p.expires_at && p.expires_at < new Date()) || (p.brand_id && p.brand_id !== brandId)) throw bad('code_invalid', 'โค้ดไม่ถูกต้องหรือใช้กับแบรนด์นี้ไม่ได้');
  const open = await db.one(`SELECT 1 FROM coupon_templates t WHERE t.id = $1 AND ${OPEN_TPL}`, [p.coupon_template_id]);
  if (!open) throw bad('code_invalid', 'โค้ดนี้หมดเขตหรือปิดใช้งานแล้ว');
  if (p.max_uses !== null && p.used_count >= p.max_uses) throw conflict('code_used_up', 'โค้ดนี้ถูกใช้ครบแล้ว');
  // ได้คูปองนี้จากโค้ดไปแล้ว (รวมโค้ดเดิมก่อนร้านเปลี่ยนโค้ด) กรอกซ้ำไม่ได้
  const before = await db.one("SELECT id FROM member_coupons WHERE member_id = $1 AND source = 'code' AND (source_ref = $2 OR template_id = $3)", [memberId, p.code, p.coupon_template_id]);
  if (before) throw conflict('code_already_claimed', 'คุณเพิ่มโค้ดนี้ไปแล้ว');
  const c = await issueCoupon(db, { memberId, templateId: p.coupon_template_id, source: 'code', sourceRef: p.code });
  await db.q('UPDATE promo_codes SET used_count = used_count + 1 WHERE code = $1', [p.code]);
  return c;
}

/* ---------------- คูปอง/แลกแต้มที่หน้าร้าน ---------------- */
const COUPON_CHECK_SQL = `SELECT c.*, t.kind, t.title, t.badge_big, t.badge_small, t.condition_text, t.description, t.image_id, t.discount_type, t.discount_value, t.min_spend, t.max_discount, t.valid_from, t.use_days,
    t.free_items, t.free_mode, t.free_qty, t.free_need_all, t.cond_mode, t.cond_items, t.cond_qty, t.cond_scope
  FROM member_coupons c JOIN coupon_templates t ON t.id = c.template_id`;
const bangkokDow = async (db) => (await db.one("SELECT extract(dow FROM now() AT TIME ZONE 'Asia/Bangkok')::int AS d")).d;
// เหตุผลที่คูปองใช้กับบิลนี้ไม่ได้ (null = ใช้ได้)
// ส่วนลดของคูปองกับบิลนี้ (ของฟรี/เงื่อนไขสินค้าคิดจากรายการอาหาร · cart = null คือ POS ไม่ได้ส่งรายการมา)
// ส่วนลดปกติจากยอดที่เหลือในบิล (หลังคูปองใบก่อน)
const plainDiscount = (c, left) => (c.discount_type === 'pct'
  ? Math.min(Math.floor(left * Number(c.discount_value) / 100), c.max_discount ? Number(c.max_discount) : Infinity) : Math.min(Number(c.discount_value), left));
// คูปองมูลค่า 0 ที่ไม่ใช่ของฟรีจากเมนู = ใบรับของ (เช่น ของที่ระลึก) ใช้ได้โดยไม่ลดเงิน
const isVoucher = (c) => Number(c.discount_value) === 0 && !(c.free_items && c.free_items.length);
// ตรวจคูปองที่ไม่เกี่ยวกับยอด/รายการในบิล (เจ้าของ สถานะ แบรนด์ วัน การจอง)
function couponProblem(c, { memberId, brandId, dow, ref }) {
  if (c.kind === 'voucher') return { code: 'is_voucher', msg: c.code + ' เป็น Voucher ใช้ตอนเลือกวิธีชำระเงิน → Voucher ไม่ใช่คูปองส่วนลด' };
  if (c.member_id !== memberId) return { code: 'coupon_not_owner', msg: 'คูปอง ' + c.code + ' ไม่ใช่ของสมาชิกนี้' };
  if (c.status !== 'ready' || c.expires_at < new Date()) return { code: 'coupon_unusable', status: 409, msg: 'คูปอง ' + c.code + ' ใช้แล้วหรือหมดอายุ' };
  if (c.brand_id && c.brand_id !== brandId) return { code: 'coupon_wrong_brand', msg: 'คูปอง ' + c.code + ' ใช้กับแบรนด์นี้ไม่ได้' };
  if (c.valid_from && c.valid_from > new Date()) return { code: 'coupon_not_started', msg: 'คูปอง ' + c.code + ' ยังไม่ถึงวันที่ใช้ได้' };
  if (!(c.use_days & (1 << dow))) return { code: 'coupon_wrong_day', msg: 'คูปอง ' + c.code + ' ใช้วันนี้ไม่ได้' };
  if (c.reserved_ref && c.reserved_until > new Date() && c.reserved_ref !== ref) return { code: 'coupon_reserved', status: 409, msg: 'คูปอง ' + c.code + ' กำลังถูกใช้กับบิลอื่นอยู่' };
  return null;
}
// คิดคูปองหลายใบกับบิลเดียวตามลำดับ: ขั้นต่ำเทียบยอดทั้งบิล · ส่วนลดคิดจากยอดที่เหลือ · ชิ้นในบิลใช้ได้กับคูปองใบเดียว
// ใบที่ใช้ไม่ได้ไม่กินชิ้น/ยอด · คืน [{ c, err, discount }] ตามลำดับเดิม
export function billCheck(list, { subtotal, cart }) {
  const pool = makePool(cart); let left = subtotal; const out = [];
  for (const c of list) {
    let err = null; let discount = 0;
    if (subtotal < Number(c.min_spend || 0)) err = { code: 'coupon_min_spend', msg: 'ยอดยังไม่ถึงขั้นต่ำของคูปอง ' + c.code + ' (ขั้นต่ำ ' + Number(c.min_spend) + ' บาท)' };
    else {
      const ev = evalItems(c, pool);
      if (ev.problem) err = ev.problem;
      else {
        discount = Math.max(0, Math.min(left, ev.discount === null ? plainDiscount(c, left) : ev.discount));
        if (discount <= 0 && !isVoucher(c)) err = { code: 'coupon_no_room', msg: 'ยอดที่เหลือในบิลไม่พอสำหรับคูปอง ' + c.code };
        else { consume(pool, ev.take); left = Math.round((left - discount) * 100) / 100; }
      }
    }
    out.push({ c, err, discount: err ? 0 : discount });
  }
  return out;
}
export const MAX_COUPONS_PER_BILL = 5;
const couponOut = (c, err, discount) => ({
  id: String(c.id), code: c.code, title: c.title, big: c.badge_big, small: c.badge_small, cond: c.condition_text, desc: c.description || '',
  image: c.image_id ? '/api/public/coupon-images/' + c.image_id : null, expiresAt: c.expires_at,
  usable: !err, reason: err ? err.msg : null, discount: err ? 0 : discount, voucher: isVoucher(c)
});
// คูปองที่จองไว้กับบิลนี้ ตามลำดับที่กดใช้
const heldOn = (db, memberId, ref) => (ref ? db.q(COUPON_CHECK_SQL + " WHERE c.member_id = $1 AND c.reserved_ref = $2 AND c.reserved_until > now() AND c.status = 'ready' AND t.kind <> 'voucher' ORDER BY c.reserved_at NULLS FIRST, c.id", [memberId, ref]) : []);

// กระเป๋าของสมาชิกที่หน้าร้าน: แต้ม + คูปองที่ใช้กับบิลนี้แล้ว (applied) + คูปองอื่น (ใช้เพิ่มได้ไหม ลดเท่าไร) + ของรางวัลที่แลกได้
// คูปองที่ใช้อยู่แต่บิลเปลี่ยนจนใช้ไม่ได้แล้ว ถูกปล่อยและแจ้งใน dropped
export async function posWallet(db, { memberId, brandId, subtotal, ref, items }) {
  const m = await db.one("SELECT id FROM members WHERE id = $1 AND status = 'active'", [memberId]);
  if (!m) throw notFound('ไม่พบสมาชิก');
  await autoIssue(db, memberId, brandId);
  const balance = (await db.one('SELECT balance FROM wallets WHERE member_id = $1 AND brand_id = $2', [memberId, brandId]))?.balance ?? 0;
  const dow = await bangkokDow(db);
  const sub = Math.max(0, Number(subtotal) || 0);
  const cart = await loadCart(db, brandId, items);
  const ctx = { memberId, brandId, dow, ref };
  const held = await heldOn(db, memberId, ref);
  const heldRes = billCheck(held, { subtotal: sub, cart }).map((x) => ({ ...x, err: couponProblem(x.c, ctx) || x.err }));
  const dropped = heldRes.filter((x) => x.err);
  for (const x of dropped) await db.q('UPDATE member_coupons SET reserved_ref = NULL, reserved_until = NULL, reserved_at = NULL WHERE id = $1', [x.c.id]);
  const kept = heldRes.filter((x) => !x.err).map((x) => x.c);
  const applied = billCheck(kept, { subtotal: sub, cart }).map((x) => couponOut(x.c, null, x.discount));
  // ใช้เพิ่มได้ไหม = คิดต่อท้ายคูปองที่ใช้อยู่
  const extra = (c) => { const err = couponProblem(c, ctx); if (err) return { err, discount: 0 }; const r = billCheck([...kept, c], { subtotal: sub, cart }).pop(); return r; };
  const full = kept.length >= MAX_COUPONS_PER_BILL ? { code: 'coupon_limit', msg: 'ใช้คูปองได้สูงสุด ' + MAX_COUPONS_PER_BILL + ' ใบต่อบิล' } : null;
  const cs = await db.q(COUPON_CHECK_SQL + " WHERE c.member_id = $1 AND c.status = 'ready' AND c.expires_at > now() AND (c.brand_id = $2 OR c.brand_id IS NULL) AND t.kind <> 'voucher' ORDER BY c.expires_at", [memberId, brandId]);
  const keptIds = new Set(kept.map((c) => c.id));
  const coupons = cs.filter((c) => !keptIds.has(c.id)).map((c) => { const r = extra(c); const err = r.err || full; return couponOut(c, err, r.discount); });
  // ของรางวัล: ตรวจกับบิลนี้ด้วย แลกแล้วจะใช้กับบิลได้ทันที · fits = false ไม่ให้กดแลกเปล่า ๆ
  const rw = await rewardsFor(db, { brandId, memberId });
  const tpls = new Map((await db.q(`SELECT id, discount_type, discount_value, min_spend, max_discount, valid_from, use_days, free_items, free_mode, free_qty, free_need_all,
      cond_mode, cond_items, cond_qty, cond_scope FROM coupon_templates WHERE id = ANY($1)`, [rw.map((r) => r.coupon_template_id)])).map((t) => [t.id, t]));
  const rewards = rw.map((r) => {
    const t = tpls.get(r.coupon_template_id);
    const c = t && { ...t, code: '"' + r.name + '"', status: 'ready', member_id: memberId, brand_id: brandId, expires_at: new Date(Date.now() + 864e5), reserved_ref: null };
    const res = c ? extra(c) : { err: null, discount: 0 };
    const err = res.err || full;
    return { id: r.id, name: r.name, cost: r.points_cost, big: r.badge_big, value: Number(r.discount_value), minSpend: Number(r.min_spend),
      outOfStock: r.stock !== null && r.stock <= 0, why: r.why, affordable: r.points_cost <= balance && !r.why,
      fits: !err, reason: err ? err.msg : null, discount: err ? 0 : res.discount, voucher: c ? isVoucher(c) : false };
  });
  // คูปองจากการแลกแต้ม: ยกเลิกการแลกแล้วคืนแต้มได้ (cancel = { cost, restore, lost })
  const ci = await cancelInfo(db, [...kept, ...cs]);
  for (const x of [...applied, ...coupons]) x.cancel = ci.get(x.id) || null;
  return { balance, applied, appliedTotal: Math.round(applied.reduce((a, x) => a + x.discount, 0) * 100) / 100,
    dropped: dropped.map((x) => ({ id: String(x.c.id), title: x.c.title, reason: x.err.msg })), coupons, rewards, maxCoupons: MAX_COUPONS_PER_BILL };
}

// จองคูปองเพิ่มกับบิลที่กำลังเปิด (ref) ต่อท้ายใบที่ใช้อยู่ · คืนยอดส่วนลดของใบนี้ (คำนวณที่นี่ที่เดียว ให้ตรงกับตอนบันทึกบิล)
export async function reserveCoupon(db, { memberId, brandId, couponId, ref, subtotal, minutes = 30, items }) {
  if (!ref) throw bad('ref_required', 'ต้องมีรหัสบิลที่กำลังเปิด');
  const c = await db.one(COUPON_CHECK_SQL + ' WHERE c.id = $1 FOR UPDATE OF c', [parseInt(String(couponId).replace(/\D/g, ''), 10)]);
  if (!c) throw notFound('ไม่พบคูปอง');
  const sub = Math.max(0, Number(subtotal) || 0);
  const cart = await loadCart(db, brandId, items);
  const ctx = { memberId, brandId, dow: await bangkokDow(db), ref };
  const fail = (err) => (err.status === 409 ? conflict(err.code, err.msg) : bad(err.code, err.msg));
  const p = couponProblem(c, ctx); if (p) throw fail(p);
  const others = (await heldOn(db, memberId, ref)).filter((x) => x.id !== c.id && !couponProblem(x, ctx));
  if (c.reserved_ref !== ref && others.length >= MAX_COUPONS_PER_BILL) throw bad('coupon_limit', 'ใช้คูปองได้สูงสุด ' + MAX_COUPONS_PER_BILL + ' ใบต่อบิล');
  // ใบที่จองไว้แล้วคงลำดับเดิม · ใบใหม่ต่อท้าย
  const order = c.reserved_ref === ref ? (await heldOn(db, memberId, ref)) : [...others, c];
  const mine = billCheck(order, { subtotal: sub, cart }).find((x) => x.c.id === c.id);
  if (mine.err) throw fail(mine.err);
  await db.q("UPDATE member_coupons SET reserved_ref = $2, reserved_until = now() + make_interval(mins => $3::int), reserved_at = COALESCE(CASE WHEN reserved_ref = $2 THEN reserved_at END, clock_timestamp()) WHERE id = $1",
    [c.id, ref, Math.min(180, Math.max(5, minutes))]);
  return couponOut(c, null, mine.discount);
}
export async function releaseCoupon(db, { couponId, ref }) {
  const r = await db.q("UPDATE member_coupons SET reserved_ref = NULL, reserved_until = NULL, reserved_at = NULL WHERE id = $1 AND reserved_ref = $2 AND status = 'ready' RETURNING id",
    [parseInt(String(couponId).replace(/\D/g, ''), 10), String(ref || '')]);
  return { released: r.length > 0 };
}
// แลกแต้มเป็นคูปองที่หน้าร้าน แล้วจองไว้กับบิลนี้ทันที · กดซ้ำ (ref+รางวัลเดิม) ไม่ตัดแต้มซ้ำ
export async function redeemAtPos(db, { memberId, brandId, rewardId, ref, subtotal, minutes, items }) {
  const r = await db.one('SELECT brand_id FROM rewards WHERE id = $1', [parseInt(rewardId, 10)]);
  if (!r || r.brand_id !== brandId) throw notFound('ไม่พบของรางวัลนี้');
  const red = await redeem(db, { memberId, rewardId: parseInt(rewardId, 10), key: 'pos:' + ref + ':' + rewardId });
  const coupon = await reserveCoupon(db, { memberId, brandId, couponId: red.coupon.id, ref, subtotal, minutes, items });
  const balance = (await db.one('SELECT balance FROM wallets WHERE member_id = $1 AND brand_id = $2', [memberId, brandId]))?.balance ?? 0;
  return { coupon, balance };
}

// ยืนยันตัวตนที่หน้าลูกค้าสั่งเอง: ลูกค้าเปิดบัตรสมาชิกใน LINE แล้วพิมพ์รหัส 6 หลักใต้ QR (ไม่ส่งข้อความ จึงไม่กินโควต้า LINE OA)
// ต้องเป็นเจ้าของบัญชี LINE ถึงเปิดบัตรได้ · ผิด 5 ครั้งใน 10 นาที ล็อก 10 นาที (นับในตาราง member_verifications)
export async function sendMemberCode(db, { memberId, brandId }) {
  const m = await db.one(`SELECT m.id FROM members m JOIN member_line_identities i ON i.member_id = m.id WHERE m.id = $1 AND m.status = 'active' LIMIT 1`, [memberId]);
  if (!m) throw bad('no_line', 'สมาชิกนี้ยังไม่ได้ผูก LINE ใช้คูปอง/แลกแต้มที่เคาน์เตอร์แทน');
  return { mode: 'card', liffUrl: process.env.LIFF_ID ? 'https://liff.line.me/' + process.env.LIFF_ID + '?brand=' + brandId : null };
}
export async function checkMemberCode(db, { memberId, code, brandId }) {
  const fails = await db.one("SELECT count(*)::int AS n FROM member_verifications WHERE member_id = $1 AND code_hash = 'fail' AND created_at > now() - interval '10 minutes'", [memberId]);
  if (fails.n >= 5) throw new HttpError(429, 'too_many', 'ใส่รหัสผิดหลายครั้ง รอ 10 นาทีแล้วลองใหม่');
  if (checkMemberPin(memberId, code)) return true;
  if (brandId) await db.q("INSERT INTO member_verifications (member_id, brand_id, code_hash, expires_at, attempts) VALUES ($1,$2,'fail', now(), 1)", [memberId, brandId]);
  return false;
}

/* ---------------- Voucher (ใช้แทนเงินตอนชำระ) ---------------- */
// Voucher กระดาษ: ไม่ผูกสมาชิก ใครถือมาก็ใช้ได้ (พนักงานยิง QR หรือพิมพ์รหัสบนใบ)
// Voucher ในบัตรสมาชิก LINE: ใช้ได้เฉพาะสแกน QR (CQ.) จากบัตรของเจ้าของ · พิมพ์รหัสไม่ได้ กันคนอื่นเอารหัสไปใช้
export const MAX_VOUCHERS_PER_BILL = 10;
export const normVoucherCode = (raw) => {
  const a = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^VC[A-Z0-9]{8}$/.test(a) ? 'VC-' + a.slice(2, 6) + '-' + a.slice(6) : String(raw || '').trim().toUpperCase();
};
export const voucherOut = (c) => ({ id: String(c.id), code: c.code, title: c.title, value: Number(c.discount_value), expiresAt: c.expires_at,
  memberId: c.member_id || null, image: c.image_id ? '/api/public/coupon-images/' + c.image_id : null });
function voucherProblem(c, { brandId, dow, ref }) {
  if (c.kind !== 'voucher') return { code: 'not_voucher', msg: c.code + ' เป็นคูปองส่วนลด ไม่ใช่ Voucher · ใช้ที่ช่องสมาชิกในหน้าสรุปบิล' };
  if (c.status === 'used') return { code: 'voucher_used', status: 409, msg: 'Voucher ' + c.code + ' ใช้ไปแล้ว' };
  if (c.status !== 'ready' || c.expires_at < new Date()) return { code: 'voucher_unusable', status: 409, msg: 'Voucher ' + c.code + ' หมดอายุหรือถูกยกเลิกแล้ว' };
  if (c.brand_id && c.brand_id !== brandId) return { code: 'voucher_wrong_brand', msg: 'Voucher ' + c.code + ' ใช้กับร้านนี้ไม่ได้' };
  if (c.valid_from && c.valid_from > new Date()) return { code: 'voucher_not_started', msg: 'Voucher ' + c.code + ' ยังไม่ถึงวันที่ใช้ได้' };
  if (!(c.use_days & (1 << dow))) return { code: 'voucher_wrong_day', msg: 'Voucher ' + c.code + ' ใช้วันนี้ไม่ได้' };
  if (c.reserved_ref && c.reserved_until > new Date() && c.reserved_ref !== ref) return { code: 'voucher_reserved', status: 409, msg: 'Voucher ' + c.code + ' กำลังถูกใช้กับบิลอื่นอยู่' };
  return null;
}
// ออก Voucher กระดาษเป็นชุด (หลังบ้าน) · รหัส VC-XXXX-XXXX (สุ่ม 8 ตัว เดาไม่ได้)
export async function issuePaperVouchers(db, { templateId, count, by }) {
  const n = parseInt(count, 10);
  if (!(n >= 1 && n <= 500)) throw bad('count_invalid', 'สร้างได้ครั้งละ 1-500 ใบ');
  const t = await db.one("SELECT * FROM coupon_templates WHERE id = $1 AND kind = 'voucher' FOR UPDATE", [templateId]);
  if (!t) throw notFound('ไม่พบ Voucher');
  if (!t.is_active) throw bad('voucher_closed', 'Voucher นี้ปิดใช้งานอยู่');
  if (t.max_issue) {
    const have = await db.one('SELECT count(*)::int AS n FROM member_coupons WHERE template_id = $1', [t.id]);
    if (have.n + n > t.max_issue) throw conflict('coupon_sold_out', 'เกินจำนวนที่ตั้งไว้ (เหลือออกได้อีก ' + Math.max(0, t.max_issue - have.n) + ' ใบ)');
  }
  const byDays = new Date(Date.now() + t.valid_days * 864e5);
  const expires = t.validity === 'dates' && t.valid_to ? t.valid_to : (t.valid_to && t.valid_to < byDays ? t.valid_to : byDays);
  const batch = 'batch:' + Date.now().toString(36);
  const out = [];
  for (let i = 0; i < n; i++) {
    let row = null;
    for (let k = 0; k < 6 && !row; k++) {
      row = await db.one(`INSERT INTO member_coupons (code, template_id, member_id, brand_id, source, source_ref, expires_at)
        VALUES ($1,$2,NULL,$3,'voucher',$4,$5) ON CONFLICT (code) DO NOTHING RETURNING *`, ['VC-' + randomCode(4) + '-' + randomCode(4), t.id, t.brand_id, batch + ':' + (i + 1), expires]);
    }
    if (!row) throw new Error('could not allocate voucher code');
    out.push(row);
  }
  await audit(db, { type: 'staff', id: by.id, name: by.name }, 'issue_vouchers', { type: 'coupon', id: String(t.id) }, t.title + ' · ' + n + ' ใบ · ' + batch);
  return { batch, vouchers: out };
}
// POS: ตรวจ Voucher แล้วจองไว้กับบิลที่กำลังเปิด (ref) · ใช้จริงตอนบันทึกบิล
export async function checkVoucher(db, { brandId, code, ref, minutes = 30 }) {
  if (!ref) throw bad('ref_required', 'ต้องมีรหัสบิลที่กำลังเปิด');
  const raw = String(code || '').trim();
  if (!raw) throw bad('code_required', 'สแกน QR หรือพิมพ์รหัส Voucher');
  let c = null;
  if (raw.startsWith('CQ.')) {
    const cq = readCouponQr(raw);
    if (!cq) throw bad('qr_invalid', 'QR ไม่ถูกต้อง');
    if (cq.expired) throw new HttpError(410, 'qr_expired', 'QR หมดอายุ ให้ลูกค้ากด "ใช้" ในบัตรสมาชิกใหม่');
    c = await db.one(COUPON_CHECK_SQL + ' WHERE c.id = $1 FOR UPDATE OF c', [cq.couponId]);
    if (c && c.kind === 'voucher') {
      const once = await db.one('INSERT INTO coupon_qr_used (jti) VALUES ($1) ON CONFLICT DO NOTHING RETURNING jti', [cq.jti]);
      if (!once) throw conflict('qr_used', 'QR นี้ถูกสแกนไปแล้ว ให้ลูกค้ากด "ใช้" ในบัตรสมาชิกใหม่');
    }
  } else {
    c = await db.one(COUPON_CHECK_SQL + ' WHERE c.code = $1 FOR UPDATE OF c', [normVoucherCode(raw)]);
    if (c && c.member_id && c.kind === 'voucher') throw new HttpError(403, 'voucher_scan_required', 'Voucher นี้อยู่ในบัตรสมาชิก LINE ให้ลูกค้ากด "ใช้" ในบัตร แล้วสแกน QR');
  }
  if (!c) throw notFound('ไม่พบ Voucher นี้');
  const p = voucherProblem(c, { brandId, dow: await bangkokDow(db), ref });
  if (p) throw p.status === 409 ? conflict(p.code, p.msg) : bad(p.code, p.msg);
  await db.q('UPDATE member_coupons SET reserved_ref = $2, reserved_until = now() + make_interval(mins => $3::int), reserved_at = COALESCE(CASE WHEN reserved_ref = $2 THEN reserved_at END, clock_timestamp()) WHERE id = $1',
    [c.id, ref, Math.min(180, Math.max(5, parseInt(minutes, 10) || 30))]);
  const m = c.member_id ? await db.one('SELECT full_name FROM members WHERE id = $1', [c.member_id]) : null;
  return { ...voucherOut(c), memberName: m ? m.full_name : null };
}
// ตอนบันทึกบิล: ตัด Voucher เป็นใช้แล้ว · POS รับชำระไปแล้วจริง ถ้าใบมีปัญหา (เช่นส่งบิลช้าจนหมดอายุ) ยังบันทึกบิล แต่จดไว้ให้ตรวจ
async function useVouchers(db, { txn, brandId, branchId, staffId, terminalId, list, ref }) {
  const items = (Array.isArray(list) ? list : []).slice(0, MAX_VOUCHERS_PER_BILL)
    .map((v) => ({ id: parseInt(String(v && v.id).replace(/\D/g, ''), 10), amount: Math.max(0, Number(v && v.amount) || 0) })).filter((v) => Number.isFinite(v.id));
  if (!items.length) return [];
  const dow = await bangkokDow(db);
  const problems = []; const used = []; let total = 0;
  for (const v of items) {
    const c = await db.one(COUPON_CHECK_SQL + ' WHERE c.id = $1 FOR UPDATE OF c', [v.id]);
    if (!c) { problems.push('ไม่พบ Voucher #' + v.id); continue; }
    // ใช้ไปแล้ว/ถูกยกเลิก/ไม่ใช่ Voucher/ถูกบิลอื่นจองอยู่ = ไม่ตัดซ้ำ แค่จดไว้ · หมดอายุระหว่างรอส่งบิล = ตัดตามที่ใช้จริงที่หน้าร้าน
    const p = voucherProblem(c, { brandId, dow, ref: ref || c.reserved_ref });
    const lateOnly = p && (p.code === 'voucher_unusable' || p.code === 'voucher_wrong_day') && c.status !== 'void' && c.kind === 'voucher';
    if (p && !lateOnly) { problems.push(p.msg); continue; }
    if (p) problems.push(p.msg + ' (ใช้ที่หน้าร้านไปแล้ว จึงตัดเป็นใช้แล้ว)');
    const amount = Math.min(v.amount || Number(c.discount_value), Number(c.discount_value));
    await db.q("UPDATE member_coupons SET status = 'used', used_at = now(), used_txn_id = $2, used_branch_id = $3, used_by = $4, used_amount = $5, reserved_ref = NULL, reserved_until = NULL WHERE id = $1",
      [c.id, txn.id, branchId, staffId || null, amount]);
    total += amount; used.push(String(c.id));
  }
  total = Math.round(total * 100) / 100;
  if (total) await db.q('UPDATE sales_transactions SET voucher_total = $2 WHERE id = $1', [txn.id, total]);
  if (problems.length) await audit(db, { type: 'pos', id: terminalId }, 'voucher_problem', { type: 'bill', id: branchId + ':' + txn.pos_bill_id }, problems.join(' · '));
  return used;
}

/* ---------------- ขาย / คืนเงิน (POS) ---------------- */
export async function recordSale(db, s) {
  const br = await db.one('SELECT b.*, r.short_name FROM branches b JOIN brands r ON r.id = b.brand_id WHERE b.id = $1', [s.branchId]);
  if (!br) throw notFound('ไม่พบสาขา');
  const prev = await db.one('SELECT * FROM sales_transactions WHERE branch_id = $1 AND pos_bill_id = $2', [s.branchId, s.posBillId]);
  if (prev) return { duplicate: true, txn: prev };

  if (!Array.isArray(s.items) || !s.items.length) throw bad('items_required', 'บิลต้องมีรายการอย่างน้อย 1 รายการ');
  const items = s.items.map((i) => ({ id: String(i.id || ''), name: String(i.name || ''), price: Number(i.price), qty: Number(i.qty || 1) }));
  if (items.some((i) => !(i.price >= 0) || !(i.qty > 0))) throw bad('items_invalid', 'ราคาหรือจำนวนไม่ถูกต้อง');
  const subtotal = Math.round(items.reduce((a, i) => a + i.price * i.qty, 0) * 100) / 100;

  let member = null;
  if (s.memberId) {
    member = await db.one("SELECT * FROM members WHERE id = $1 AND status = 'active'", [s.memberId]);
    if (!member) throw notFound('ไม่พบสมาชิก');
  }
  // คูปอง: ตรวจกับ server ทุกครั้ง · ต้องเป็นของสมาชิกคนนี้ ยังไม่ใช้ ไม่หมดอายุ ใช้กับแบรนด์นี้ได้ และไม่ได้ถูกจองไว้กับบิลอื่น
  // lenient (POS ส่งยอดส่วนลดที่ให้ลูกค้าไปแล้วมาด้วย): ลูกค้าได้ส่วนลดไปแล้วจริง ถ้าคูปองใช้ไม่ได้ตอนบิลมาถึง (เช่นส่งช้าจนหมดอายุ)
  //   ยังบันทึกบิลและให้แต้มตามยอดที่จ่ายจริง แต่ไม่ตัดคูปอง และบันทึกไว้ให้ตรวจ
  let discount = 0; const used = [];
  const ids = (s.couponIds || []).map((x) => parseInt(String(x).replace(/\D/g, ''), 10)).filter(Number.isFinite);
  const lenient = s.couponDiscount !== undefined && s.couponDiscount !== null;
  const problems = [];
  if (ids.length) {
    if (!member) throw bad('coupon_needs_member', 'ต้องระบุสมาชิกก่อนใช้คูปอง');
    const dow = await bangkokDow(db);
    // ลำดับตามที่ POS ส่งมา (= ลำดับที่กดใช้) ชิ้นในบิลจึงถูกแบ่งให้คูปองแต่ละใบตรงกับตอนจอง
    const rows = await db.q(COUPON_CHECK_SQL + ' WHERE c.id = ANY($1::bigint[]) ORDER BY c.id FOR UPDATE OF c', [ids]);
    const cs = ids.map((id) => rows.find((x) => Number(x.id) === id)).filter(Boolean);
    // รายการในบิล: id ที่ POS ส่งมาเป็นลำดับแถว ไม่ใช่รหัสเมนู จึงใช้เฉพาะ menuId ที่ระบุมาชัด ๆ
    const cart = await loadCart(db, br.brand_id, s.items.map((i) => ({ menuId: i.menuId, name: i.name, price: i.price, qty: i.qty || 1, category: i.category, priceName: i.priceName, options: i.options })));
    const ctx = { memberId: member.id, brandId: br.brand_id, dow, ref: s.couponRef };
    const okList = [];
    for (const c of cs) {
      const err = couponProblem(c, ctx);
      if (err) { if (!lenient) throw err.status === 409 ? conflict(err.code, err.msg) : bad(err.code, err.msg); problems.push(c.code + ': ' + err.msg); } else okList.push(c);
    }
    for (const x of billCheck(okList, { subtotal, cart })) {
      if (x.err) { if (!lenient) throw x.err.status === 409 ? conflict(x.err.code, x.err.msg) : bad(x.err.code, x.err.msg); problems.push(x.c.code + ': ' + x.err.msg); continue; }
      discount += x.discount; used.push({ ...x.c, gave: x.discount });
    }
    if (cs.length < ids.length) problems.push('ไม่พบคูปองบางใบ');
  }
  if (lenient) {
    // ใช้ยอดส่วนลดที่ POS ให้ลูกค้าจริง (ไม่เกินยอดอาหาร) แทนยอดที่คำนวณใหม่
    discount = Math.min(Math.max(0, Number(s.couponDiscount) || 0), subtotal);
    if (problems.length) await audit(db, { type: 'pos', id: s.terminalId }, 'coupon_problem', { type: 'bill', id: s.branchId + ':' + s.posBillId }, problems.join(' · '));
  }
  // ส่วนลดอื่นของร้านที่ POS ให้เอง (ไม่ใช่คูปองสมาชิก) · แต้มคิดจากยอดหลังส่วนลด ก่อนค่าบริการและ VAT
  const storeDiscount = Math.min(Math.max(0, Number(s.storeDiscount) || 0), subtotal - discount);
  discount = Math.round((discount + storeDiscount) * 100) / 100;
  const net = Math.max(0, Math.round((subtotal - discount) * 100) / 100);
  // ยอดที่ลูกค้าจ่ายจริง (รวมค่าบริการ/VAT ถ้ามี) ใช้แสดงผลและรายงาน ถ้า POS ไม่ส่งมาใช้ยอดหลังส่วนลด
  const total = Number(s.paidTotal) >= 0 && s.paidTotal !== null && s.paidTotal !== undefined && s.paidTotal !== '' ? Math.round(Number(s.paidTotal) * 100) / 100 : net;
  const rule = await currentRule(db, br.brand_id);
  const points = member && br.earn_enabled ? calcPoints(rule, { subtotal, total: net }) : 0;

  const txn = await db.one(
    `INSERT INTO sales_transactions (pos_bill_id, branch_id, brand_id, member_id, channel, subtotal, discount, total, points_earned, rule_id, staff_id, items)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (branch_id, pos_bill_id) DO NOTHING RETURNING *`,
    [s.posBillId, s.branchId, br.brand_id, member?.id || null, s.channel || 'pos', subtotal, discount, total, points, rule?.id || null, s.staffId || null, JSON.stringify(items)]);
  if (!txn) return { duplicate: true, txn: await db.one('SELECT * FROM sales_transactions WHERE branch_id = $1 AND pos_bill_id = $2', [s.branchId, s.posBillId]) };

  // จดส่วนลดที่คูปองแต่ละใบให้ไป (ใช้ในหน้าประวัติการใช้คูปอง)
  for (const c of used) await db.q("UPDATE member_coupons SET status = 'used', used_at = now(), used_txn_id = $2, used_branch_id = $3, used_by = $4, used_amount = $5, reserved_ref = NULL, reserved_until = NULL WHERE id = $1", [c.id, txn.id, s.branchId, s.staffId || null, c.gave]);
  const vouchers = await useVouchers(db, { txn, brandId: br.brand_id, branchId: s.branchId, staffId: s.staffId, terminalId: s.terminalId, list: s.vouchers, ref: s.voucherRef });
  await db.q('UPDATE branches SET pos_last_seen = now() WHERE id = $1', [s.branchId]);

  let balance = null;
  if (member) {
    await db.q('INSERT INTO member_brand_links (member_id, brand_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [member.id, br.brand_id]);
    if (points > 0) {
      balance = (await credit(db, { memberId: member.id, brandId: br.brand_id, branchId: s.branchId, type: 'earn', points, refType: 'sale', refId: String(txn.id),
        key: 'sale:' + s.branchId + ':' + s.posBillId, note: 'ชำระบิล ' + s.posBillId, actorType: 'pos', actorId: s.staffId || s.terminalId })).balance;
    } else {
      balance = (await db.one('SELECT balance FROM wallets WHERE member_id = $1 AND brand_id = $2', [member.id, br.brand_id]))?.balance ?? 0;
    }
    // แจ้งแต้มทาง LINE ตามที่แบรนด์ตั้งไว้ (ข้อความ push นับโควต้า LINE OA) · ค่าเริ่มต้นไม่แจ้ง ลูกค้าดูแต้มในบัตรสมาชิกได้ตลอด
    const brand = await db.one('SELECT points_notify, points_notify_min FROM brands WHERE id = $1', [br.brand_id]);
    const notify = brand && (brand.points_notify === 'all' || (brand.points_notify === 'min' && total >= Number(brand.points_notify_min)));
    const ident = notify && await db.one('SELECT line_user_id FROM member_line_identities WHERE member_id = $1 ORDER BY linked_at DESC LIMIT 1', [member.id]);
    if (ident) await queueMessage(db, { brandId: br.brand_id, lineUserId: ident.line_user_id, kind: 'points',
      data: { billId: s.posBillId, branch: br.name, paidAt: txn.paid_at, total, discount, pts: points, bal: balance, memberId: member.id } });
  }
  return { txn, points, balance, discount, coupons: used.map((c) => c.id), vouchers };
}

export async function refundSale(db, { branchId, posBillId, posRefundId, amount, by, reason }) {
  const why = String(reason || '').trim().slice(0, 300) || null;
  const t = await db.one('SELECT * FROM sales_transactions WHERE branch_id = $1 AND pos_bill_id = $2 FOR UPDATE', [branchId, posBillId]);
  if (!t) throw notFound('ไม่พบบิลนี้');
  const rid = posRefundId || 'R-' + posBillId;
  const prev = await db.one('SELECT * FROM refunds WHERE pos_refund_id = $1', [rid]);
  if (prev) return { duplicate: true, refund: prev };
  if (t.status === 'refunded' || t.status === 'void') throw conflict('already_refunded', 'บิลนี้คืนเงินไปแล้ว');
  const done = await db.one('SELECT COALESCE(sum(amount),0) AS a, COALESCE(sum(points_reversed),0) AS p FROM refunds WHERE txn_id = $1', [t.id]);
  const remaining = t.total - done.a;
  const amt = amount == null ? remaining : Math.min(Number(amount), remaining);
  // ไม่ระบุยอด = ยกเลิกทั้งบิล ใช้ได้กับบิล 0 บาทด้วย (จ่ายด้วยคูปอง/Voucher ทั้งบิล) เพื่อคืนคูปอง/Voucher
  if (!(amt > 0) && !(amount == null && remaining <= 0.001)) throw bad('amount_invalid', 'ยอดคืนเงินไม่ถูกต้อง');
  const full = amt >= remaining - 0.001;
  // หักแต้มคืนตามสัดส่วนยอดที่คืนจริง
  const wantPts = full ? t.points_earned - done.p : Math.floor(t.points_earned * amt / t.total);
  let reversed = 0;
  if (t.member_id && wantPts > 0) {
    reversed = (await debit(db, { memberId: t.member_id, brandId: t.brand_id, branchId, type: 'refund', points: wantPts, refType: 'refund', refId: rid, key: 'refund:' + rid,
      note: 'คืนเงินบิล ' + posBillId + (why ? ' · ' + why : ''), actorType: 'pos', actorId: by, capAtBalance: true })).points;
  }
  const refund = await db.one('INSERT INTO refunds (txn_id, pos_refund_id, amount, points_reversed, created_by, reason) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [t.id, rid, Math.max(0, amt), reversed, by || null, why]);
  await db.q('UPDATE sales_transactions SET status = $2 WHERE id = $1', [t.id, full ? 'refunded' : 'partial_refund']);
  let returned = 0;
  if (full) returned = (await db.q("UPDATE member_coupons SET status = 'ready', used_at = NULL, used_txn_id = NULL, used_branch_id = NULL, used_amount = NULL WHERE used_txn_id = $1 AND expires_at > now() RETURNING id", [t.id])).length;
  await audit(db, { type: 'staff', id: by }, 'refund', { type: 'sale', id: posBillId }, 'คืนเงิน ' + Math.max(0, amt) + ' บาท · หักแต้ม ' + reversed + (why ? ' · ' + why : ''));
  return { refund, pointsReversed: reversed, couponsReturned: returned };
}

/* ---------------- ปรับแต้มด้วยมือ ---------------- */
export async function requestAdjust(db, r) {
  const m = await db.one('SELECT id FROM members WHERE id = $1', [r.memberId]);
  if (!m) throw notFound('ไม่พบสมาชิก');
  const row = await db.one(`INSERT INTO point_adjust_requests (member_id, brand_id, branch_id, points, reason, ref_pos_bill_id, requested_by)
                             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [r.memberId, r.brandId, r.branchId || null, r.points, r.reason, r.refPosBillId || null, r.by.id]);
  await audit(db, { type: 'staff', id: r.by.id, name: r.by.name }, 'request_adjust', { type: 'adjust_request', id: String(row.id) }, r.memberId + ' ' + (r.points > 0 ? '+' : '') + r.points + ' · ' + r.reason);
  return row;
}
export async function decideAdjust(db, { id, approve, by }) {
  const r = await db.one('SELECT * FROM point_adjust_requests WHERE id = $1 FOR UPDATE', [id]);
  if (!r) throw notFound('ไม่พบคำขอ');
  if (r.status !== 'pending') throw conflict('already_decided', 'คำขอนี้ตัดสินไปแล้ว');
  if (r.requested_by === by.id) throw conflict('same_person', 'ผู้ขอกับผู้อนุมัติต้องเป็นคนละคน');
  if (approve) {
    const e = { memberId: r.member_id, brandId: r.brand_id, branchId: r.branch_id, type: 'adjust', points: Math.abs(r.points), refType: 'adjust_request', refId: String(r.id),
      key: 'adjust:' + r.id, note: r.reason, actorType: 'staff', actorId: by.id };
    if (r.points > 0) await credit(db, e); else await debit(db, e);
  }
  await db.q('UPDATE point_adjust_requests SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1', [id, approve ? 'approved' : 'rejected', by.id]);
  await audit(db, { type: 'staff', id: by.id, name: by.name }, approve ? 'approve_adjust' : 'reject_adjust', { type: 'adjust_request', id: String(id) }, r.member_id + ' ' + r.points);
  return { ok: true };
}
