// ล้างแต้มและประวัติการซื้อของสมาชิกทุกคน — เก็บรายชื่อสมาชิกไว้ (ใช้ตอนจะเริ่มนับแต้มใหม่หลังช่วงทดลองขาย)
//   npm run db:clear-points                ดูว่าจะลบอะไรบ้าง (ยังไม่ลบ)
//   npm run db:clear-points -- --yes       ลบจริง (สำรองข้อมูลที่จะลบเป็นไฟล์ไว้ในโฟลเดอร์ backups ก่อนเสมอ)
//
// ลบ:    บิลขายทุกบิล (ประวัติซื้อ ยอดซื้อสะสม) · คืนเงิน · คำขอใบกำกับภาษี · รายการแต้มทั้งหมด · คำขอปรับแต้ม
//        แต้มคงเหลือของทุกคนเป็น 0 · ระดับสมาชิก (คิดจากแต้มที่ได้ใน 12 เดือน) กลับไปเริ่มต้นเอง
// เก็บ:  สมาชิกและการผูก LINE · คูปองที่มีอยู่ (คูปองที่ใช้แล้วยังเป็น "ใช้แล้ว" แค่ไม่ชี้ไปที่บิลที่ลบ)
//        ของรางวัล คูปอง แคมเปญ สาขา กฎแต้ม พนักงาน กุญแจ POS
//
// ล้างยอดขายฝั่ง POS (db/reset-sales.sql) ก่อน — ไม่งั้นบิลที่ค้างรอส่งเข้า CRM จะส่งเข้ามาให้แต้มอีกหลังล้าง
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, tx, q } from '../src/db.js';

const yes = process.argv.includes('--yes');
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ตารางที่ลบทั้งตาราง (เรียงลูกก่อนแม่ตาม foreign key)
const WIPE = ['tax_invoice_requests', 'refunds', 'point_lot_uses', 'point_lots', 'point_ledger', 'point_adjust_requests', 'sales_transactions'];

async function counts() {
  const one = async (sql) => (await q(sql))[0].n;
  return [
    ['สมาชิก (เก็บไว้)', await one('SELECT count(*)::int AS n FROM members')],
    ['บิลขาย / ประวัติซื้อ', await one('SELECT count(*)::int AS n FROM sales_transactions')],
    ['ยอดซื้อรวมของบิลเหล่านั้น (บาท)', await one('SELECT COALESCE(sum(total), 0)::numeric AS n FROM sales_transactions')],
    ['คืนเงิน', await one('SELECT count(*)::int AS n FROM refunds')],
    ['คำขอใบกำกับภาษี', await one('SELECT count(*)::int AS n FROM tax_invoice_requests')],
    ['รายการแต้ม (ได้/ใช้/ปรับ/หมดอายุ)', await one('SELECT count(*)::int AS n FROM point_ledger')],
    ['คำขอปรับแต้ม', await one('SELECT count(*)::int AS n FROM point_adjust_requests')],
    ['สมาชิกที่มีแต้มคงเหลือ → 0', await one('SELECT count(*)::int AS n FROM wallets WHERE balance <> 0')],
    ['แต้มคงเหลือรวมที่จะหายไป', await one('SELECT COALESCE(sum(balance), 0)::int AS n FROM wallets')],
    ['คูปองที่ใช้กับบิลเหล่านี้ (ยังเป็น "ใช้แล้ว")', await one('SELECT count(*)::int AS n FROM member_coupons WHERE used_txn_id IS NOT NULL')]
  ];
}

async function backup() {
  const dir = path.join(HERE, '..', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `clear-points-${stamp}.json`);
  const data = { createdAt: new Date().toISOString(), tables: {} };
  for (const t of [...WIPE, 'wallets']) data.tables[t] = await q(`SELECT * FROM ${t}`);
  data.tables.member_coupons_used_txn = await q('SELECT id, used_txn_id FROM member_coupons WHERE used_txn_id IS NOT NULL');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

try {
  const before = await counts();
  console.log(yes ? 'กำลังล้างแต้มและประวัติซื้อ:' : 'จะล้างแต้มและประวัติซื้อ (ยังไม่ลบ):');
  for (const [k, n] of before) console.log('  - ' + k + ': ' + n);
  if (!yes) {
    console.log('\nยังไม่ได้ลบอะไร ถ้าตัวเลขถูกต้องให้รันซ้ำ:  npm run db:clear-points -- --yes');
    console.log('ล้างยอดขายฝั่ง POS (db/reset-sales.sql) ให้เสร็จก่อน ไม่งั้นบิลที่ค้างส่งจะเข้ามาให้แต้มอีก');
  } else {
    const file = await backup();
    console.log('\nสำรองข้อมูลที่จะลบไว้ที่: ' + file);
    await tx(async (db) => {
      await db.q('UPDATE member_coupons SET used_txn_id = NULL WHERE used_txn_id IS NOT NULL');
      for (const t of WIPE) await db.q(`DELETE FROM ${t}`);
      await db.q('UPDATE wallets SET balance = 0, updated_at = now() WHERE balance <> 0');
      await db.q(`INSERT INTO audit_logs (actor_type, actor_id, actor_name, action, detail) VALUES ('system', 'clear-points', 'สคริปต์ล้างแต้มและประวัติซื้อ', 'clear_points', $1)`,
        [before.map(([k, n]) => k + ' ' + n).join(' · ') + ' · สำรองที่ ' + path.basename(file)]);
    });
    const after = await counts();
    console.log('\nล้างเรียบร้อย — ตอนนี้:');
    for (const [k, n] of after) console.log('  - ' + k + ': ' + n);
  }
} catch (e) {
  console.error('ล้างไม่สำเร็จ (ยังไม่มีอะไรถูกลบ): ' + e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
