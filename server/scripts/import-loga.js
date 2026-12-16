// ย้ายสมาชิกและแต้มคงเหลือจาก LOGA เข้า CRM จากไฟล์ CSV (Excel → บันทึกเป็น "CSV UTF-8")
//   npm run db:import-loga -- <ไฟล์.csv> --brand humlai                       ตรวจไฟล์และบอกว่าจะนำเข้าอะไร (ยังไม่เขียนอะไร)
//   npm run db:import-loga -- <ไฟล์.csv> --brand humlai --yes                 นำเข้าจริง
// ตัวเลือก:
//   --branch HL01        สาขาประจำของสมาชิกใหม่ (ไม่ใส่ = สาขาแรกของแบรนด์ หรือคอลัมน์สาขาในไฟล์ถ้ามี)
//   --keep-level         ตั้งระดับจาก LOGA (Gold ขึ้นไป) เป็นระดับขั้นต่ำใน CRM · ไม่ใส่ = ระดับคิดจากแต้มที่ได้ใน CRM ตามปกติ
//   --link-line          ผูก LINE User ID ในไฟล์กับสมาชิก (ลูกค้าเปิดบัตรใน LINE ได้เลย ไม่ต้องยืนยันเบอร์ใหม่)
//                        ใช้เมื่อ LINE OA ของ CRM อยู่ Provider เดียวกับระบบเดิมเท่านั้น (ตอนตรวจไฟล์จะบอกว่ามี LINE ID ที่ตรงกับ CRM กี่คน)
//   --map ชื่อคอลัมน์=ช่อง  บอกเองว่าคอลัมน์ไหนคืออะไร ถ้าหาเองไม่เจอ เช่น --map "Mobile No=phone" --map "Total Point=points"
//                        ช่องที่มี: phone name fname lname linename line points birthday email gender address level uid created branch
//
// ทำอะไร:
//   - หาสมาชิกด้วยเบอร์โทร · เบอร์ที่มีใน CRM แล้ว (เช่นสมัครผ่าน LINE ไปก่อน) ไม่สร้างซ้ำ เติมเฉพาะช่องที่ยังว่าง แล้วบวกแต้มจาก LOGA เข้าไป
//   - เบอร์ใหม่ = สร้างสมาชิก (ไม่ให้แต้ม/คูปองต้อนรับ) ผูกกับแบรนด์ที่เลือก
//   - แต้มคงเหลือเข้าเป็นรายการ "ย้ายจาก LOGA" 1 รายการต่อคน วันหมดอายุนับใหม่ตามกฎแต้มของแบรนด์
//     ไม่นับเป็นแต้มสะสมสำหรับคิดระดับ (ใช้ --keep-level ถ้าจะคงระดับเดิม)
//   - รันซ้ำไฟล์เดิมได้ ไม่ได้แต้มซ้ำ (กันด้วยเบอร์ + แบรนด์)
//   - ทำทั้งไฟล์ใน transaction เดียว: ผิดพลาดตรงไหน = ไม่มีอะไรถูกเขียน
//   - อ่านไฟล์ส่งออกของระบบอื่นที่มีหัวข้อเหนือหัวตารางได้ (เช่น "Member information (exported: ...)") · วันที่แบบ 2024/11/08 ได้
//   - บันทึกผลทุกแถว (เลขสมาชิก LOGA → เลขสมาชิก CRM) เป็นไฟล์ใน backups/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, tx, q, one } from '../src/db.js';
import { memberIdOf } from '../src/util.js';
import * as core from '../src/services/core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------- อ่านคำสั่ง ----------
export function parseArgs(argv) {
  const o = { file: null, brand: null, branch: null, yes: false, keepLevel: false, linkLine: false, map: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes') o.yes = true;
    else if (a === '--keep-level') o.keepLevel = true;
    else if (a === '--link-line') o.linkLine = true;
    else if (a === '--brand') o.brand = argv[++i];
    else if (a === '--branch') o.branch = argv[++i];
    else if (a === '--map') {
      const m = /^(.*)=(\w+)$/.exec(argv[++i] || '');
      if (!m) throw new Error('--map ต้องเป็น "ชื่อคอลัมน์=ช่อง"');
      o.map[norm(m[1])] = m[2];
    } else if (!a.startsWith('--') && !o.file) o.file = a;
    else throw new Error('ไม่รู้จักตัวเลือก ' + a);
  }
  return o;
}

// ---------- CSV ----------
export function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  // เดาตัวคั่นจากบรรทัดแรก ๆ (บรรทัดแรกอาจเป็นหัวข้อไฟล์ที่ไม่มีตัวคั่น)
  const head = text.split(/\r?\n/, 5);
  const delim = [',', '\t', ';'].map((d) => [d, Math.max(...head.map((l) => l.split(d).length))]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

// ---------- หาคอลัมน์จากหัวตาราง (ไทย/อังกฤษ ตัวพิมพ์/ช่องว่าง/ขีดไม่สำคัญ) ----------
const norm = (s) => String(s || '').toLowerCase().replace(/[\s_\-./()]+/g, '');
const ALIASES = {
  phone: ['tel', 'telno', 'phone', 'mobile', 'mobileno', 'phoneno', 'telephone', 'เบอร์', 'เบอร์โทร', 'เบอร์โทรศัพท์', 'โทรศัพท์', 'มือถือ', 'เบอร์มือถือ'],
  name: ['name', 'fullname', 'customername', 'membername', 'ชื่อ', 'ชื่อนามสกุล', 'ชื่อสกุล', 'ชื่อลูกค้า', 'ชื่อสมาชิก'],
  fname: ['fname', 'firstname', 'ชื่อจริง'],
  lname: ['lname', 'lastname', 'surname', 'นามสกุล'],
  linename: ['linename', 'linedisplayname', 'displayname', 'ชื่อไลน์'],
  line: ['lineuserid', 'lineid', 'lineuid'],
  points: ['point', 'points', 'pointnow', 'currentpoint', 'currentpoints', 'remainpoints', 'totalpoints', 'balance', 'totalpoint', 'remainpoint', 'แต้ม', 'แต้มคงเหลือ', 'คะแนน', 'คะแนนคงเหลือ', 'พอยท์', 'พ้อยท์'],
  birthday: ['birthday', 'birthdate', 'dob', 'dateofbirth', 'วันเกิด', 'วันเดือนปีเกิด'],
  email: ['mail', 'email', 'อีเมล', 'อีเมล์'],
  gender: ['gender', 'sex', 'เพศ'],
  address: ['address', 'ที่อยู่'],
  level: ['level', 'leveltext', 'tier', 'membertype', 'ระดับ', 'ระดับสมาชิก'],
  uid: ['uid', 'cuid', 'userid', 'memberid', 'memberno', 'cardno', 'cardid', 'pcardno', 'customerid', 'รหัสสมาชิก', 'เลขสมาชิก', 'เลขบัตร', 'รหัสลูกค้า'],
  created: ['created', 'createdat', 'createddate', 'registerdate', 'joindate', 'subscribeddate', 'registereddate', 'วันที่สมัคร', 'วันสมัคร'],
  branch: ['storeid', 'store', 'branch', 'branchid', 'สาขา', 'สาขาที่สมัคร']
};
export const FIELDS = Object.keys(ALIASES);
export function mapHeader(header, override = {}) {
  const cols = {};
  header.forEach((h, i) => {
    const k = norm(h);
    const f = override[k] || FIELDS.find((x) => ALIASES[x].includes(k));
    if (f && !(f in cols)) cols[f] = i;
  });
  // มีคอลัมน์ "ชื่อ" คู่กับ "นามสกุล" = ชื่อจริง + นามสกุล
  if ('lname' in cols && 'name' in cols && !('fname' in cols)) { cols.fname = cols.name; delete cols.name; }
  return cols;
}

// หัวตาราง = แถวแรก (ใน 10 แถวแรก) ที่หาคอลัมน์เบอร์โทรเจอ · แถวก่อนหน้าคือหัวข้อไฟล์ ข้ามไป
export function splitHeader(rows, override = {}) {
  const i = rows.slice(0, 10).findIndex((r) => 'phone' in mapHeader(r, override));
  const at = i < 0 ? 0 : i;
  return { header: rows[at], rows: rows.slice(at + 1), headerLine: at + 1 };
}

// ---------- แปลงค่า ----------
export function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('66') && d.length === 11) d = '0' + d.slice(2);
  if (d.length === 9 && /^[689]/.test(d)) d = '0' + d;        // Excel ตัด 0 หน้าเบอร์ทิ้ง
  return /^0[689]\d{8}$/.test(d) || /^0[2-7]\d{7}$/.test(d) ? d : null;
}
export function parseDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let y; let mo; let d; let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) [, y, mo, d] = m;
  else if ((m = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})/.exec(s))) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s))) [, d, mo, y] = m;
  else return undefined;
  y = +y; mo = +mo; d = +d;
  if (y > 2400) y -= 543;                                      // ปี พ.ศ.
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1900 || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || dt > new Date()) return undefined;
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
export function parseGender(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s || ['-', 'ไม่ระบุ', 'n/a', 'na', 'unknown', 'none', '0'].includes(s)) return null;
  if (['m', 'male', 'man', 'ชาย', 'ผู้ชาย', 'นาย', '1'].includes(s)) return 'male';
  if (['f', 'female', 'woman', 'หญิง', 'ผู้หญิง', 'นาง', 'นางสาว', '2'].includes(s)) return 'female';
  return 'other';
}
export function parseLevel(v) {
  const s = String(v || '').trim().toUpperCase();
  const by = { 2: 'GOLD', 3: 'PLATINUM', 4: 'DIAMOND', GOLD: 'GOLD', PLATINUM: 'PLATINUM', DIAMOND: 'DIAMOND', 'โกลด์': 'GOLD', 'แพลทินัม': 'PLATINUM', 'ไดมอนด์': 'DIAMOND' };
  return by[s] || null;                                         // Silver / ระดับเริ่มต้น = ไม่ตั้ง
}
export function parsePoints(v) {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.floor(n) : NaN;
}

// ---------- ตรวจทุกแถว ----------
export function readRows(rows, cols, { headerLine = 1, width = 0 } = {}) {
  const get = (r, f) => (f in cols ? String(r[cols[f]] ?? '').trim() : '');
  const out = []; const seen = new Map(); const seenLine = new Map();
  rows.forEach((r, i) => {
    const line = i + headerLine + 1;                            // นับแถวตามไฟล์ (หัวตาราง = แถว headerLine)
    const raw = get(r, 'phone');
    const phone = normPhone(raw);
    const lineId = /^U[0-9a-f]{32}$/.test(get(r, 'line')) ? get(r, 'line') : null;
    const name = get(r, 'name') || [get(r, 'fname'), get(r, 'lname')].filter(Boolean).join(' ') || get(r, 'linename');
    const points = parsePoints(get(r, 'points'));
    const birthday = parseDate(get(r, 'birthday'));
    const created = parseDate(get(r, 'created'));
    let email = get(r, 'email').toLowerCase();
    if (/@no-?email\./.test(email)) email = '';  // อีเมลปลอมที่ระบบเดิมสร้างให้
    const rec = { line, uid: get(r, 'uid'), phone, name, points, birthday: birthday || null, created: created || null,
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null, gender: parseGender(get(r, 'gender')),
      address: get(r, 'address') || null, level: parseLevel(get(r, 'level')), branch: get(r, 'branch') || null,
      lineId, lineName: get(r, 'linename') || null, warn: [], skip: null };
    if (width && r.length !== width) rec.skip = 'แถวเสียรูป (มี ' + r.length + ' คอลัมน์ หัวตารางมี ' + width + ') อาจมีเครื่องหมาย " ในชื่อ';
    else if (!phone) rec.skip = raw ? 'เบอร์ไม่ถูกต้อง (' + raw + ')' : 'ไม่มีเบอร์';
    else if (Number.isNaN(points) || points < 0) rec.skip = 'แต้มไม่ถูกต้อง (' + get(r, 'points') + ')';
    else if (seen.has(phone)) rec.skip = 'เบอร์ซ้ำกับแถว ' + seen.get(phone);
    else seen.set(phone, line);
    if (!rec.skip && lineId) {
      if (seenLine.has(lineId)) { rec.warn.push('LINE ID ซ้ำกับแถว ' + seenLine.get(lineId) + ' ไม่ผูก LINE'); rec.lineId = null; } else seenLine.set(lineId, line);
    }
    if (birthday === undefined) rec.warn.push('วันเกิดอ่านไม่ได้');
    if (email && !rec.email) rec.warn.push('อีเมลไม่ถูกต้อง');
    out.push(rec);
  });
  return out;
}

// ---------- นำเข้า ----------
export async function importRows(db, recs, { brandId, branchId, keepLevel, linkLine, progress }) {
  // ทั้งไฟล์อยู่ใน transaction เดียว สถิติตารางยังไม่รู้ว่ามีแถวใหม่เป็นแสน → ฐานข้อมูลเลือกอ่านทั้งตาราง ยิ่งนำเข้ายิ่งช้า · บังคับใช้ index
  await db.q('SET LOCAL enable_seqscan = off');
  const branches = await db.q('SELECT id FROM branches WHERE brand_id = $1', [brandId]);
  const ids = new Set(branches.map((b) => b.id));
  const fallback = branchId || (await db.one('SELECT id FROM branches WHERE brand_id = $1 AND is_active ORDER BY id LIMIT 1', [brandId]))?.id || null;
  const sum = { created: 0, existing: 0, points: 0, pointsRows: 0, already: 0, levels: 0, lines: 0, skipped: 0 };
  let n = 0;
  for (const r of recs) {
    if (progress && ++n % 10000 === 0) progress(n, recs.length);
    if (r.skip) { sum.skipped++; continue; }
    let m = await db.one("SELECT * FROM members WHERE phone = $1 AND status = 'active' FOR UPDATE", [r.phone]);
    if (m) {
      r.result = 'มีอยู่แล้ว'; sum.existing++;
      // เติมเฉพาะช่องที่ยังว่าง ไม่ทับข้อมูลที่สมาชิกกรอกเองใน CRM
      await db.q(`UPDATE members SET birth_date = COALESCE(birth_date, $2), email = COALESCE(email, $3), gender = COALESCE(gender, $4),
        address = COALESCE(address, $5), updated_at = now() WHERE id = $1`, [m.id, r.birthday, r.email, r.gender, r.address]);
    } else {
      const home = r.branch && ids.has(r.branch) ? r.branch : fallback;
      const id = memberIdOf((await db.one("SELECT nextval('member_no') AS n")).n);
      m = await db.one(`INSERT INTO members (id, full_name, phone, birth_date, home_branch_id, joined_brand_id, privacy_accepted_at, privacy_version,
          email, gender, address, created_at)
        VALUES ($1,$2,$3,$4,$5,$6, now(), 'loga-import', $7,$8,$9, COALESCE($10::date::timestamptz, now())) RETURNING *`,
        [id, r.name || 'ลูกค้า ' + r.phone.slice(-4), r.phone, r.birthday, home, brandId, r.email, r.gender, r.address, r.created]);
      r.result = 'สร้างใหม่'; sum.created++;
    }
    r.memberId = m.id;
    await db.q('INSERT INTO member_brand_links (member_id, brand_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [m.id, brandId]);
    if (r.points > 0) {
      // entry_type 'merge' = ย้ายแต้มมาจากที่อื่น ไม่นับเป็นแต้มสะสมสำหรับคิดระดับ
      const c = await core.credit(db, { memberId: m.id, brandId, branchId: m.home_branch_id, type: 'merge', points: r.points, refType: 'loga_import', refId: r.uid || r.phone,
        key: 'loga-import:' + brandId + ':' + r.phone, note: 'ย้ายแต้มจากระบบเดิม' + (r.uid ? ' (' + r.uid + ')' : ''), actorType: 'system', actorId: 'import-loga' });
      if (c.duplicate) { r.result += ' · แต้มเคยย้ายแล้ว'; sum.already++; } else { sum.points += r.points; sum.pointsRows++; }
    }
    if (linkLine && r.lineId) {
      // LINE ID ที่ผูกกับสมาชิกคนอื่นใน CRM แล้วไม่แตะ (คนนั้นยืนยันเองผ่าน LINE)
      const ins = await db.q(`INSERT INTO member_line_identities (line_user_id, member_id, display_name) VALUES ($1,$2,$3)
        ON CONFLICT (line_user_id) DO NOTHING RETURNING line_user_id`, [r.lineId, m.id, r.lineName]);
      if (ins.length) {
        sum.lines++;
        await db.q(`INSERT INTO member_brand_links (member_id, brand_id, follow_status, follow_changed_at)
          SELECT $1, brand_id, status, changed_at FROM line_followers WHERE line_user_id = $2
          ON CONFLICT (member_id, brand_id) DO UPDATE SET follow_status = EXCLUDED.follow_status, follow_changed_at = EXCLUDED.follow_changed_at`, [m.id, r.lineId]);
      } else r.result += ' · LINE นี้ผูกกับสมาชิกอื่นแล้ว';
    }
    if (keepLevel && r.level) {
      await db.q(`INSERT INTO member_tier_overrides (member_id, brand_id, tier, set_by) VALUES ($1,$2,$3,'import-loga')
        ON CONFLICT (member_id, brand_id) DO NOTHING`, [m.id, brandId, r.level]);
      sum.levels++;
    }
  }
  await core.audit(db, { type: 'system', id: 'import-loga', name: 'สคริปต์ย้ายสมาชิกจาก LOGA' }, 'import_loga', { type: 'brand', id: brandId },
    `สร้างใหม่ ${sum.created} · มีอยู่แล้ว ${sum.existing} · ย้ายแต้ม ${sum.points} แต้ม (${sum.pointsRows} คน)` + (linkLine ? ` · ผูก LINE ${sum.lines}` : '') + ` · ข้าม ${sum.skipped}`);
  return sum;
}

function report(recs) {
  const dir = path.join(HERE, '..', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'import-loga-' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv');
  const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const lines = [['แถว', 'เลขสมาชิกเดิม', 'เบอร์', 'ชื่อ', 'แต้ม', 'เลขสมาชิก CRM', 'ผล', 'หมายเหตุ'].map(esc).join(',')];
  for (const r of recs) lines.push([r.line, r.uid, r.phone, r.name, r.points, r.memberId, r.skip ? 'ข้าม' : r.result, [r.skip, ...r.warn].filter(Boolean).join(' · ')].map(esc).join(','));
  fs.writeFileSync(out, '﻿' + lines.join('\r\n'));
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.file || !o.brand) throw new Error('ใช้: npm run db:import-loga -- <ไฟล์.csv> --brand <แบรนด์> [--branch <สาขา>] [--keep-level] [--link-line] [--yes]');
  if (/\.xlsx?$/i.test(o.file)) throw new Error('เปิดไฟล์ใน Excel แล้วบันทึกเป็น "CSV UTF-8 (Comma delimited)" ก่อน');
  const brand = await one('SELECT id FROM brands WHERE id = $1', [o.brand]);
  if (!brand) throw new Error('ไม่พบแบรนด์ ' + o.brand + ' (มี: ' + (await q('SELECT id FROM brands ORDER BY id')).map((b) => b.id).join(', ') + ')');
  if (o.branch && !(await one('SELECT id FROM branches WHERE id = $1 AND brand_id = $2', [o.branch, o.brand]))) throw new Error('สาขา ' + o.branch + ' ไม่ใช่ของแบรนด์ ' + o.brand);

  const { header, rows, headerLine } = splitHeader(parseCsv(fs.readFileSync(o.file, 'utf8')), o.map);
  const cols = mapHeader(header, o.map);
  if (headerLine > 1) console.log('ข้าม ' + (headerLine - 1) + ' แถวแรก (หัวข้อไฟล์) · หัวตารางอยู่แถว ' + headerLine);
  console.log('คอลัมน์ในไฟล์: ' + header.join(' | '));
  console.log('ใช้คอลัมน์: ' + FIELDS.filter((f) => f in cols).map((f) => f + ' ← "' + header[cols[f]] + '"').join(' · '));
  if (!('phone' in cols)) throw new Error('หาคอลัมน์เบอร์โทรไม่เจอ ใช้ --map "ชื่อคอลัมน์=phone"');
  if (!('points' in cols)) console.log('⚠️  ไม่พบคอลัมน์แต้ม จะย้ายแค่รายชื่อ (ใช้ --map "ชื่อคอลัมน์=points" ถ้ามี)');

  const recs = readRows(rows, cols, { headerLine, width: header.length });
  const ok = recs.filter((r) => !r.skip);
  const exist = new Set((await q("SELECT phone FROM members WHERE status = 'active' AND phone = ANY($1)", [ok.map((r) => r.phone)])).map((m) => m.phone));
  console.log(`\n${o.yes ? 'กำลังนำเข้า' : 'จะนำเข้า (ยังไม่เขียนอะไร)'} → แบรนด์ ${o.brand}`);
  console.log(`  - แถวทั้งหมด: ${recs.length}`);
  console.log(`  - สมาชิกใหม่: ${ok.filter((r) => !exist.has(r.phone)).length}`);
  console.log(`  - เบอร์ที่มีใน CRM แล้ว (บวกแต้มให้ เติมช่องที่ว่าง): ${ok.filter((r) => exist.has(r.phone)).length}`);
  console.log(`  - แต้มรวมที่จะย้าย: ${ok.reduce((a, r) => a + r.points, 0)} แต้ม (${ok.filter((r) => r.points > 0).length} คน)`);
  if (o.keepLevel) console.log(`  - คงระดับ Gold ขึ้นไป: ${ok.filter((r) => r.level).length} คน`);
  const lineIds = ok.filter((r) => r.lineId).map((r) => r.lineId);
  if (lineIds.length) {
    // LINE ID เป็นค่าเฉพาะต่อ Provider · ถ้าตรงกับคนที่แอด OA/ผูกบัญชีใน CRM อยู่แล้ว = Provider เดียวกัน ผูกได้
    const known = (await one(`SELECT count(DISTINCT u)::int AS n FROM (SELECT line_user_id AS u FROM line_followers UNION ALL SELECT line_user_id FROM member_line_identities) x
      WHERE u = ANY($1)`, [lineIds])).n;
    console.log(`  - มี LINE User ID: ${lineIds.length} คน · ตรงกับคนที่แอด OA หรือผูก LINE ใน CRM แล้ว: ${known} คน` +
      (o.linkLine ? ' → จะผูก LINE ให้' : known ? ' → ใส่ --link-line เพื่อผูก LINE ให้ด้วย' : ' → ไม่ตรงเลย อาจเป็นคนละ Provider อย่าใส่ --link-line'));
  }
  console.log(`  - ข้าม: ${recs.length - ok.length}`);
  for (const r of recs.filter((x) => x.skip).slice(0, 15)) console.log(`      แถว ${r.line}: ${r.skip}`);
  const warns = recs.filter((r) => r.warn.length);
  if (warns.length) console.log(`  - คำเตือน ${warns.length} แถว (นำเข้าได้ แต่ช่องนั้นเว้นว่าง) เช่น แถว ${warns[0].line}: ${warns[0].warn.join(', ')}`);

  if (!o.yes) {
    const file = report(recs);
    console.log('\nรายละเอียดทุกแถว: ' + file);
    console.log('ยังไม่ได้นำเข้า ถ้าตัวเลขถูกต้องให้รันคำสั่งเดิมแล้วเติม --yes');
    return;
  }
  const t0 = Date.now();
  const sum = await tx((db) => importRows(db, recs, { brandId: o.brand, branchId: o.branch, keepLevel: o.keepLevel, linkLine: o.linkLine,
    progress: (n, all) => console.log(`  ... ${n}/${all} แถว (${Math.round((Date.now() - t0) / 1000)} วินาที)`) }));
  const file = report(recs);
  console.log(`\nนำเข้าเรียบร้อย: สร้างใหม่ ${sum.created} · มีอยู่แล้ว ${sum.existing} · ย้ายแต้ม ${sum.points} แต้ม (${sum.pointsRows} คน)` +
    (sum.already ? ` · เคยย้ายแต้มแล้ว ${sum.already} คน (ไม่บวกซ้ำ)` : '') + (o.keepLevel ? ` · ตั้งระดับ ${sum.levels} คน` : '') + (o.linkLine ? ` · ผูก LINE ${sum.lines} คน` : '') + ` · ข้าม ${sum.skipped}`);
  console.log('ผลทุกแถว (เลขสมาชิก LOGA → CRM): ' + file);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { await main(); } catch (e) {
    console.error('นำเข้าไม่สำเร็จ (ยังไม่มีอะไรถูกเขียน): ' + e.message);
    process.exitCode = 1;
  } finally { await pool.end(); }
}
