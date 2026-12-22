// ทดสอบทั้ง flow กับ PostgreSQL จริง · ใช้ฐานข้อมูลแยก TEST_DATABASE_URL (จะถูกล้างทุกครั้ง)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const TEST_DB = process.env.TEST_DATABASE_URL;
if (TEST_DB) { process.env.DATABASE_URL = TEST_DB; process.env.DEV_MODE = '1'; process.env.LINE_HUMLAI_SECRET = 'test-secret-humlai'; }

let base; let server; let mods;
const base_url = () => base;
const USER = 'Utest000000000000000000000000001';
async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json();
  return { status: res.status, data };
}
const asUser = { 'x-dev-line-user': USER };
const posHL01 = { 'x-api-key': 'pos-hl01-demo-key' };

before(async () => {
  if (!TEST_DB) return;
  const { migrate } = await import('../scripts/migrate.js');
  const { seed } = await import('../scripts/seed.js');
  await migrate({ reset: true, quiet: true });
  await seed({ demo: true, quiet: true });
  const { buildServer } = await import('../src/index.js');
  mods = { worker: await import('../src/worker.js'), db: await import('../src/db.js') };
  server = buildServer();
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => { if (server) { server.closeAllConnections(); server.close(); await mods.db.pool.end(); } });

const t = (name, fn) => test(name, { skip: !TEST_DB && 'ตั้ง TEST_DATABASE_URL ก่อนรันทดสอบ' }, fn);

t('follow OA แล้วสมัครสมาชิกด้วย OTP ได้แต้มต้อนรับ', async () => {
  await call('POST', '/api/dev/line-event', { brand: 'humlai', type: 'follow', lineUserId: USER });
  assert.equal((await call('GET', '/api/liff/me', undefined, asUser)).data.member, null);
  const otp = await call('POST', '/api/liff/otp', { phone: '0899999999' }, asUser);
  assert.equal(otp.status, 200);
  const bad = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ทดสอบ', phone: '0899999999', otp: '000000x', privacy: true }, asUser);
  assert.equal(bad.status, 400);
  const reg = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ทดสอบ ระบบ', phone: '0899999999', otp: otp.data.devCode, privacy: true, marketing: true, branchId: 'HL01' }, asUser);
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  assert.equal(reg.data.welcomePoints, 50);
  const me = await call('GET', '/api/liff/me', undefined, asUser);
  assert.equal(me.data.member.id, reg.data.memberId);
  assert.equal(me.data.wallets.humlai.balance, 50);
  assert.equal(me.data.wallets.narai.balance, 0);
});

t('สมัครด้วยเบอร์อย่างเดียว (ไม่มี OTP) ได้ · เบอร์ที่เป็นสมาชิกอยู่แล้วต้องให้พนักงานผูก', async () => {
  const u2 = { 'x-dev-line-user': 'Utest000000000000000000000000002' };
  const dup = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'คนอื่น', phone: '0812345678', privacy: true }, u2);
  assert.equal(dup.status, 409);
  assert.equal((await call('GET', '/api/liff/me', undefined, u2)).data.member, null);
  const reg = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ไม่ใช้ OTP', phone: '0877777777', privacy: true, branchId: 'HL01' }, u2);
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  assert.equal(reg.data.linked, false);
  assert.equal(reg.data.welcomePoints, 50);
  assert.equal((await call('GET', '/api/config')).data.requireOtp, false);
});

t('POS: สแกน QR → ปิดบิล → แต้มเข้า · ส่งบิลซ้ำไม่ได้แต้มซ้ำ', async () => {
  const qr = await call('GET', '/api/liff/qr', undefined, asUser);
  const who = await call('POST', '/api/pos/members/resolve', { qrToken: qr.data.token }, posHL01);
  assert.equal(who.status, 200);
  const items = [{ id: 'h1', name: 'ข้าวมันไก่', price: 70, qty: 4 }, { id: 'h5', name: 'ไก่ต้มสับ', price: 220, qty: 1 }];
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'T-1', memberId: who.data.member.id, items }, posHL01);
  assert.equal(sale.data.points, 20);                     // 500 บาท / 25 = 20
  assert.equal(sale.data.balance, 70);
  const again = await call('POST', '/api/pos/transactions', { posBillId: 'T-1', memberId: who.data.member.id, items }, posHL01);
  assert.equal(again.data.duplicate, true);
  const me = await call('GET', '/api/liff/me', undefined, asUser);
  assert.equal(me.data.wallets.humlai.balance, 70);
  const forged = await call('POST', '/api/pos/members/resolve', { qrToken: qr.data.token.slice(0, -2) + 'xx' }, posHL01);
  assert.equal(forged.status, 400);
  assert.equal((await call('POST', '/api/pos/transactions', { posBillId: 'T-2', items }, { 'x-api-key': 'wrong' })).status, 401);
});

t('ใช้คูปองต้อนรับ 10% แล้วคืนเงิน: หักแต้มคืนและคืนคูปอง', async () => {
  const me = (await call('GET', '/api/liff/me', undefined, asUser)).data.member;
  const cps = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data;
  const welcome = cps.find((c) => c.title.includes('10%'));
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'T-3', memberId: me.id, items: [{ id: 'h1', name: 'x', price: 100, qty: 3 }], couponIds: [welcome.id] }, posHL01);
  assert.equal(sale.data.discount, 30);
  assert.equal(sale.data.points, 10);                     // 270 / 25 = 10
  const reuse = await call('POST', '/api/pos/transactions', { posBillId: 'T-4', memberId: me.id, items: [{ id: 'h1', name: 'x', price: 100, qty: 1 }], couponIds: [welcome.id] }, posHL01);
  assert.equal(reuse.status, 409);
  const ref = await call('POST', '/api/pos/refunds', { posBillId: 'T-3', reason: 'ลูกค้ายกเลิก สั่งผิดโต๊ะ' }, posHL01);
  assert.equal(ref.data.pointsReversed, 10);
  assert.equal(ref.data.couponsReturned, 1);
  assert.equal((await call('GET', '/api/liff/me', undefined, asUser)).data.wallets.humlai.balance, 70);
  // เก็บเหตุผลไว้กับการคืนเงิน และในประวัติแต้มของลูกค้า
  assert.equal((await mods.db.one("SELECT r.reason FROM refunds r JOIN sales_transactions t ON t.id = r.txn_id WHERE t.pos_bill_id = 'T-3'")).reason, 'ลูกค้ายกเลิก สั่งผิดโต๊ะ');
  assert.match((await mods.db.one("SELECT note FROM point_ledger WHERE entry_type = 'refund' ORDER BY id DESC LIMIT 1")).note, /T-3 · ลูกค้ายกเลิก/);
  // บิล 0 บาท (ส่วนลดเต็มบิล) ยกเลิกทั้งบิลได้ · ระบุยอดคืน 0 เองไม่ได้
  await call('POST', '/api/pos/transactions', { posBillId: 'T-ZERO', memberId: me.id, items: [{ id: 'h1', name: 'x', price: 100, qty: 1 }], storeDiscount: 100, paidTotal: 0 }, posHL01);
  assert.equal((await mods.db.one("SELECT total FROM sales_transactions WHERE pos_bill_id = 'T-ZERO'")).total, 0);
  const z = await call('POST', '/api/pos/refunds', { posBillId: 'T-ZERO', reason: 'ทดสอบ' }, posHL01);
  assert.equal(z.status, 200, JSON.stringify(z.data));
  assert.equal((await mods.db.one("SELECT status FROM sales_transactions WHERE pos_bill_id = 'T-ZERO'")).status, 'refunded');
  assert.equal((await call('POST', '/api/pos/refunds', { posBillId: 'T-ZERO' }, posHL01)).status, 200);   // ส่งซ้ำ (เลขคืนเงินเดิม) ไม่ error
  // POS แก้ไขบิล (คืนส่วนต่าง) แล้วค่อยยกเลิกทั้งบิล: แต้มหักตามสัดส่วนแล้วหักส่วนที่เหลือ · ส่งซ้ำไม่หักซ้ำ
  const pe = await call('POST', '/api/pos/transactions', { posBillId: 'T-EDIT', memberId: me.id, items: [{ id: 'h1', name: 'x', price: 100, qty: 2 }] }, posHL01);
  assert.equal(pe.data.points, 8);
  const p1 = await call('POST', '/api/pos/refunds', { posBillId: 'T-EDIT', posRefundId: 'EDIT-T-EDIT-1', amount: 50, reason: 'ลบรายการ' }, posHL01);
  assert.equal(p1.data.pointsReversed, 2);
  assert.equal((await call('POST', '/api/pos/refunds', { posBillId: 'T-EDIT', posRefundId: 'EDIT-T-EDIT-1', amount: 50 }, posHL01)).data.duplicate, true);
  assert.equal((await mods.db.one("SELECT status FROM sales_transactions WHERE pos_bill_id = 'T-EDIT'")).status, 'partial_refund');
  const p2 = await call('POST', '/api/pos/refunds', { posBillId: 'T-EDIT', posRefundId: 'VOID-T-EDIT', reason: 'ยกเลิก' }, posHL01);
  assert.equal(p2.data.pointsReversed, 6);
  assert.equal((await mods.db.one("SELECT status FROM sales_transactions WHERE pos_bill_id = 'T-EDIT'")).status, 'refunded');
  assert.equal((await call('POST', '/api/pos/refunds', { posBillId: 'T-EDIT', posRefundId: 'EDIT-T-EDIT-2', amount: 10 }, posHL01)).data.error, 'already_refunded');
});

t('หน้ารายละเอียดคูปอง: แจกให้ใคร · ประวัติการใช้ (ส่วนลดที่ให้ไป สาขา บิล) · ความเคลื่อนไหว · ค้นหา/กรอง · สิทธิ์', async () => {
  const me = (await call('GET', '/api/liff/me', undefined, asUser)).data.member;
  const welcome = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data.find((c) => c.title.includes('10%'));
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'T-CD1', memberId: me.id, items: [{ id: 'h1', name: 'x', price: 100, qty: 2 }], couponIds: [welcome.id], staffId: 'C01' }, posHL01);
  assert.equal(sale.data.discount, 20);
  const tplId = (await mods.db.one("SELECT welcome_template_id AS id FROM brands WHERE id = 'humlai'")).id;
  const mgr = { 'x-dev-staff': 'S003' };
  const sum = (await call('GET', '/api/admin/coupon-templates/' + tplId + '/summary', undefined, mgr)).data;
  assert.equal(sum.template.id, tplId);
  assert.ok(sum.kpi.issued >= 1);
  assert.equal(sum.kpi.used, 1);
  assert.equal(sum.kpi.discount, 20);                     // จดส่วนลดของคูปองใบนี้ไว้ตอนใช้
  assert.equal(sum.kpi.bill_total, 180);
  assert.deepEqual(sum.branches.map((b) => [b.id, b.used, b.discount]), [['HL01', 1, 20]]);
  assert.ok(sum.sources.some((x) => x.source === 'welcome'));
  // สมาชิกที่ได้รับ: กรองสถานะ + ค้นหาด้วยเลขสมาชิก
  const holders = (await call('GET', '/api/admin/coupon-templates/' + tplId + '/coupons?tab=members&status=used&q=' + me.id, undefined, mgr)).data;
  assert.equal(holders.total, 1);
  assert.equal(holders.rows[0].member_id, me.id);
  assert.match(holders.rows[0].phone, /\*/);               // ไม่ใช่ผู้ดูแลระบบ เห็นเบอร์แบบซ่อน
  // ประวัติการใช้: บิล สาขา ยอดบิล ส่วนลด ใครทำรายการ · กรองสาขา/ช่วงเวลา
  const use = (await call('GET', '/api/admin/coupon-templates/' + tplId + '/coupons?tab=usage&period=today', undefined, mgr)).data;
  assert.equal(use.total, 1);
  assert.deepEqual([use.rows[0].bill, use.rows[0].branch_name, use.rows[0].bill_total, use.rows[0].amount, use.rows[0].used_by], ['T-CD1', 'หำไหล สาขา 1', 180, 20, 'C01']);
  assert.equal((await call('GET', '/api/admin/coupon-templates/' + tplId + '/coupons?tab=usage&branch=HL02', undefined, mgr)).data.total, 0);
  assert.equal((await call('GET', '/api/admin/coupon-templates/' + tplId + '/coupons?tab=usage&q=T-CD1', undefined, mgr)).data.total, 1);
  // ความเคลื่อนไหว: ใบเดียวมีทั้ง "แจก" และ "ใช้" เรียงล่าสุดก่อน
  const log = (await call('GET', '/api/admin/coupon-templates/' + tplId + '/coupons?tab=log&q=' + welcome.code, undefined, mgr)).data;
  assert.deepEqual(log.rows.map((r) => r.ev), ['use', 'issue']);
  // แคชเชียร์ไม่มีสิทธิ์ · คูปองไม่มีจริง
  assert.equal((await call('GET', '/api/admin/coupon-templates/' + tplId + '/summary', undefined, { 'x-dev-staff': 'S005' })).status, 403);
  assert.equal((await call('GET', '/api/admin/coupon-templates/999999/coupons', undefined, mgr)).status, 404);
  await call('POST', '/api/pos/refunds', { posBillId: 'T-CD1', reason: 'ทดสอบ' }, posHL01);   // คืนคูปองให้การทดสอบถัดไป
});

t('แลกแต้มพร้อมกันหลายคำขอ แต้มไม่ติดลบ', async () => {
  const rewards = (await call('GET', '/api/liff/rewards?brand=humlai', undefined, asUser)).data;
  const r50 = rewards.find((r) => r.points_cost === 50);
  const tries = await Promise.all([1, 2, 3].map((i) => call('POST', '/api/liff/redemptions', { rewardId: r50.id }, { ...asUser, 'idempotency-key': 'k' + i })));
  assert.equal(tries.filter((x) => x.status === 200).length, 1);   // 70 แต้ม แลก 50 ได้ครั้งเดียว
  assert.equal(tries.filter((x) => x.status === 409).length, 2);
  const again = await call('POST', '/api/liff/redemptions', { rewardId: r50.id }, { ...asUser, 'idempotency-key': 'k' + (tries.findIndex((x) => x.status === 200) + 1) });
  assert.equal(again.data.duplicate, true);
  assert.equal((await call('GET', '/api/liff/me', undefined, asUser)).data.wallets.humlai.balance, 20);
});

t('เปิด OA แบรนด์ที่สอง: ใช้สมาชิกเดิม แต้มแยกกระเป๋า', async () => {
  await call('POST', '/api/dev/line-event', { brand: 'wakame', type: 'follow', lineUserId: USER });
  const me = (await call('GET', '/api/liff/me', undefined, asUser)).data;
  assert.equal(me.links.find((l) => l.brand_id === 'wakame').follow_status, 'follow');
  const wk = await call('POST', '/api/pos/transactions', { posBillId: 'W-1', memberId: me.member.id, items: [{ id: 'w1', name: 'ราเมน', price: 189, qty: 2 }] }, { 'x-dev-branch': 'WK01' });
  assert.equal(wk.data.points, 3);
  const w = (await call('GET', '/api/liff/me', undefined, asUser)).data.wallets;
  assert.equal(w.wakame.balance, 3);
  assert.equal(w.humlai.balance, 20);
});

t('หลังบ้าน: ล็อกอิน · สิทธิ์ตามแบรนด์ · ผู้ขอกับผู้อนุมัติต้องคนละคน', async () => {
  assert.equal((await call('POST', '/api/admin/login', { username: 'S002', password: 'wrong' })).status, 401);
  const login = await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' });
  const brandMgr = { authorization: 'Bearer ' + login.data.token };
  assert.equal((await call('GET', '/api/admin/dashboard?brand=narai', undefined, brandMgr)).status, 403);
  const dash = await call('GET', '/api/admin/dashboard', undefined, brandMgr);
  assert.ok(dash.data.kpi.total > 0);
  assert.equal((await call('GET', '/api/admin/audit-logs', undefined, brandMgr)).status, 403);

  const memberId = (await call('GET', '/api/liff/me', undefined, asUser)).data.member.id;
  const req = await call('POST', '/api/admin/point-adjustments', { memberId, brand: 'humlai', points: 15, reason: 'ทดสอบ' }, brandMgr);
  assert.equal((await call('POST', '/api/admin/point-adjustments/' + req.data.requestId + '/approve', {}, brandMgr)).status, 409);
  const mgr = { 'x-dev-staff': 'S004' };
  assert.equal((await call('POST', '/api/admin/point-adjustments/' + req.data.requestId + '/approve', {}, mgr)).status, 200);
  assert.equal((await call('GET', '/api/liff/me', undefined, asUser)).data.wallets.humlai.balance, 35);
  assert.equal((await call('GET', '/api/admin/dashboard', undefined, { 'x-dev-staff': 'S005' })).status, 403);   // แคชเชียร์
});

t('แก้กฎแต้มมีผลกับบิลถัดไปทันที และเก็บประวัติกฎเดิม', async () => {
  const admin = { 'x-dev-staff': 'S002' };
  const cur = (await call('GET', '/api/admin/earn-rules', undefined, admin)).data.find((r) => r.brand_id === 'humlai');
  await call('PUT', '/api/admin/earn-rules/humlai', { baht: 10, pts: 1, base: 'net', rounding: 'floor', expiryMonths: 12, welcome: 50, backdays: 3, tiers: { gold: cur.gold_at, platinum: cur.platinum_at }, promo: { on: false } }, admin);
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'T-5', items: [{ id: 'h1', name: 'x', price: 100, qty: 1 }], memberId: (await call('GET', '/api/liff/me', undefined, asUser)).data.member.id }, posHL01);
  assert.equal(sale.data.points, 10);
});

t('แคมเปญส่งเฉพาะคนที่ติดตาม OA และยินยอม พร้อมแจกคูปอง', async () => {
  const admin = { 'x-dev-staff': 'S002' };
  const pre = await call('POST', '/api/admin/campaigns/preview', { brand: 'humlai', segment: 'all' }, admin);
  const sent = await call('POST', '/api/admin/campaigns', { brand: 'humlai', segment: 'all', text: 'ทดสอบ', coupon: true, couponTitle: 'ส่วนลด 30 บาท', couponValue: 30 }, admin);
  assert.equal(sent.data.recipients, pre.data.recipients);
  const cps = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data;
  assert.ok(cps.some((c) => c.title === 'ส่วนลด 30 บาท'));
  // worker ส่งข้อความหลัง commit (ไม่มี channel token ในการทดสอบ จึงบันทึกเป็น skipped)
  let left = 1;
  for (let i = 0; i < 40 && left; i++) { await mods.worker.drainOutbox(); left = (await mods.db.one('SELECT count(*)::int AS n FROM outbox WHERE done_at IS NULL')).n; if (left) await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(left, 0);
});

t('Webhook จริง: ต้องมีลายเซ็นถูกต้อง และ event ซ้ำไม่ถูกทำสองครั้ง', async () => {
  const body = JSON.stringify({ destination: 'U0', events: [{ type: 'message', webhookEventId: 'EV1', replyToken: 'r', source: { type: 'user', userId: USER }, message: { type: 'text', text: 'สาขา' } }] });
  const sig = crypto.createHmac('sha256', 'test-secret-humlai').update(body).digest('base64');
  const post = (s) => fetch(base + '/webhooks/line/humlai', { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': s }, body }).then((r) => r.json().then((d) => ({ status: r.status, d })));
  assert.equal((await post('bad')).status, 401);
  assert.equal((await post(sig)).d.processed, 1);
  await post(sig);
  const n = await mods.db.one("SELECT count(*)::int AS n FROM line_messages WHERE line_user_id = $1 AND kind = 'branches'", [USER]);
  assert.equal(n.n, 1);
});

t('หลังบ้าน: แก้ของรางวัล (คูปองที่แลกไปแล้วไม่เปลี่ยน)', async () => {
  const login = await call('POST', '/api/admin/login', { username: 'S001', password: 'demo1234' });
  const adm = { authorization: 'Bearer ' + login.data.token };
  const add = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ไข่ต้มฟรี', cat: 'side', cost: 30, value: 10, stock: 5 }, adm);
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const red = await call('POST', '/api/liff/redemptions', { rewardId: add.data.id }, { ...asUser, 'idempotency-key': 'k-egg-1' });
  assert.equal(red.status, 200, JSON.stringify(red.data));
  const ed = await call('PATCH', '/api/admin/rewards/' + add.data.id, { name: 'ไข่ต้ม 2 ฟอง', value: 20, stock: null }, adm);
  assert.equal(ed.status, 200, JSON.stringify(ed.data));
  assert.equal(ed.data.stock, null);
  assert.notEqual(ed.data.coupon_template_id, add.data.coupon_template_id);
  const list = (await call('GET', '/api/admin/rewards', undefined, adm)).data.find((r) => r.id === add.data.id);
  assert.equal(list.redeemed, 1);
  assert.equal(Number(list.discount_value), 20);
  const mine = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data.find((c) => c.title === 'ไข่ต้มฟรี');
  assert.equal(Number(mine.cp.value), 10);

});

t('ผู้ใช้หลังบ้าน: admin/admin ต้องเปลี่ยนรหัสก่อน · เพิ่มผู้ใช้ตามแบรนด์ · ปิดใช้งาน · ต้องเหลือผู้ดูแลอย่างน้อย 1 คน', async () => {
  const { ensureDefaultAdmin } = await import('../src/auth.js');
  assert.equal(await ensureDefaultAdmin(), false);   // migrate สร้างไว้แล้ว
  const login = await call('POST', '/api/admin/login', { username: 'Admin ', password: 'admin' });   // มือถือพิมพ์ตัวใหญ่ให้เอง
  assert.equal(login.status, 200);
  assert.equal(login.data.staff.mustChange, true);
  const adm = { authorization: 'Bearer ' + login.data.token };
  assert.equal((await call('GET', '/api/admin/rewards', undefined, adm)).status, 403);
  assert.equal((await call('POST', '/api/admin/password', { current: 'admin', password: 'admin' }, adm)).status, 400);
  assert.equal((await call('POST', '/api/admin/password', { current: 'admin', password: 'Humlai-2026' }, adm)).status, 200);
  assert.equal((await call('GET', '/api/admin/rewards', undefined, adm)).status, 200);
  assert.equal((await call('POST', '/api/admin/login', { username: 'admin', password: 'admin' })).status, 401);

  const add = await call('POST', '/api/admin/staff', { id: 'hl.manager', name: 'ผจก หำไหล', role: 'brand', scopeIds: ['humlai'], password: 'Temp-pass-1' }, adm);
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.equal((await call('POST', '/api/admin/staff', { id: 'x1', name: 'x', role: 'brand', scopeIds: [], password: 'Temp-pass-1' }, adm)).status, 400);
  const hl = await call('POST', '/api/admin/login', { username: 'hl.manager', password: 'Temp-pass-1' });
  assert.equal(hl.data.staff.mustChange, true);
  assert.deepEqual(hl.data.staff.brands, ['humlai']);
  const hlh = { authorization: 'Bearer ' + hl.data.token };
  await call('POST', '/api/admin/password', { current: 'Temp-pass-1', password: 'My-own-pass-9' }, hlh);
  assert.equal((await call('GET', '/api/admin/staff', undefined, hlh)).status, 403);
  assert.equal((await call('PATCH', '/api/admin/staff/hl.manager', { active: false }, adm)).status, 200);
  assert.equal((await call('GET', '/api/admin/rewards', undefined, hlh)).status, 401);

  assert.equal((await call('PATCH', '/api/admin/staff/admin', { active: false }, adm)).status, 400);
  for (const id of ['S001']) assert.equal((await call('PATCH', '/api/admin/staff/' + id, { active: false }, adm)).status, 200);
  const list = (await call('GET', '/api/admin/staff', undefined, adm)).data;
  assert.ok(list.roles.find((r) => r.id === 'cashier'));
});

t('จัดการคูปอง: แจกอัตโนมัติตามเงื่อนไข · จำกัดจำนวน · วันที่ใช้ได้ · โค้ด · ของขวัญ · รูป · แก้หลังแจก', async () => {
  const login = await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' });
  const adm = { authorization: 'Bearer ' + login.data.token };
  const pos = (b) => call('POST', '/api/pos/transactions', b, posHL01);
  const today = new Date(Date.now() + 7 * 3600e3);
  const iso = (d) => d.toISOString().slice(0, 10);
  const notToday = 127 & ~(1 << today.getUTCDay());
  const base = { brand: 'humlai', validity: 'days', days: 7, useDays: 127 };

  // รูป: PNG 1x1
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const up = await call('POST', '/api/admin/coupon-images', { dataUrl: png, brand: 'humlai' }, adm);
  assert.equal(up.status, 200, JSON.stringify(up.data));
  const imgRes = await fetch(base_url() + up.data.url);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal((await call('POST', '/api/admin/coupon-images', { dataUrl: 'data:image/png;base64,' + Buffer.from('<svg>').toString('base64') }, adm)).status, 400);

  // ทั่วไป: แจกอัตโนมัติ 1 ใบ (จำกัด 1 ใบทั้งระบบ) · ใช้ได้ทุกวันยกเว้นวันนี้
  const g = await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'general', title: 'ลด 20 ทุกเมนู', description: 'ทดสอบ', imageId: up.data.id, type: 'baht', value: 20, maxIssue: 1, useDays: notToday }, adm);
  assert.equal(g.status, 200, JSON.stringify(g.data));
  const mine = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data.filter((c) => c.title === 'ลด 20 ทุกเมนู');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].image, up.data.url);
  assert.equal((await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data.filter((c) => c.title === 'ลด 20 ทุกเมนู').length, 1);
  const u2 = { 'x-dev-line-user': 'Utest000000000000000000000000002' };
  assert.equal((await call('GET', '/api/liff/coupons?brand=humlai', undefined, u2)).data.filter((c) => c.title === 'ลด 20 ทุกเมนู').length, 0);
  const me = (await call('GET', '/api/liff/me', undefined, asUser)).data.member.id;
  const wrongDay = await pos({ posBillId: 'CP-1', memberId: me, couponIds: [mine[0].id], items: [{ id: 'h1', name: 'ข้าวมันไก่', price: 70, qty: 2 }] });
  assert.equal(wrongDay.data.error, 'coupon_wrong_day');

  // แจกแล้วก็แก้ได้: มูลค่าใหม่มีผลกับใบที่ลูกค้าถืออยู่ทันที · จำนวนจำกัดต่ำกว่าที่แจกไปแล้วไม่ได้
  assert.equal((await call('PATCH', '/api/admin/coupon-templates/' + g.data.id, { ...base, kind: 'general', title: 'ลด 20 ทุกเมนู', type: 'baht', value: 30, maxIssue: 0, useDays: 127 }, adm)).status, 200);
  assert.equal((await call('PATCH', '/api/admin/coupon-templates/' + g.data.id, { ...base, kind: 'general', title: 'ลด 30 ทุกเมนู', description: 'แก้แล้ว', type: 'baht', value: 30, maxIssue: 1, useDays: 127 }, adm)).status, 200);
  assert.equal((await call('GET', '/api/liff/coupons?brand=humlai', undefined, asUser)).data.find((c) => c.id === mine[0].id).big, '-30');
  const ok = await pos({ posBillId: 'CP-2', memberId: me, couponIds: [mine[0].id], items: [{ id: 'h1', name: 'ข้าวมันไก่', price: 70, qty: 2 }] });
  assert.equal(ok.data.discount, 30, JSON.stringify(ok.data));

  // ทั่วไปเฉพาะ Platinum: สมาชิกใหม่ไม่ได้
  await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'general', title: 'เฉพาะแพลทินัม', type: 'pct', value: 10, maxDiscount: 50, tier: 'PLATINUM' }, adm);
  assert.equal((await call('GET', '/api/liff/coupons?brand=humlai', undefined, u2)).data.some((c) => c.title === 'เฉพาะแพลทินัม'), false);

  // ช่วงวันที่: ยังไม่ถึงวันเริ่ม → ได้คูปองแต่ใช้ไม่ได้
  const tmr = iso(new Date(today.getTime() + 864e5)); const nextw = iso(new Date(today.getTime() + 7 * 864e5));
  await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'general', title: 'เริ่มพรุ่งนี้', type: 'free', value: 25, validity: 'dates', validFrom: tmr, validTo: nextw }, adm);
  const fut = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, u2)).data.find((c) => c.title === 'เริ่มพรุ่งนี้');
  assert.equal(fut.big, 'ฟรี');
  assert.ok(Math.abs(fut.expiresAt - new Date(nextw + 'T23:59:59+07:00')) < 1000);
  const u2id = (await call('GET', '/api/liff/me', undefined, u2)).data.member.id;
  assert.equal((await pos({ posBillId: 'CP-3', memberId: u2id, couponIds: [fut.id], items: [{ id: 'h6', name: 'น้ำ', price: 25, qty: 1 }] })).data.error, 'coupon_not_started');

  // หมดช่วงแจก → ไม่แจก
  const yday = iso(new Date(today.getTime() - 864e5));
  await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'general', title: 'หมดช่วงแจก', type: 'baht', value: 5, issueFrom: yday, issueTo: yday }, adm);
  assert.equal((await call('GET', '/api/liff/coupons?brand=humlai', undefined, u2)).data.some((c) => c.title === 'หมดช่วงแจก'), false);

  // โค้ด: กรอกได้ครั้งเดียว · ปิดคูปองแล้วโค้ดใช้ไม่ได้
  const cc = await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'code', code: 'hlsummer', title: 'โค้ดหน้าร้อน', type: 'baht', value: 15 }, adm);
  assert.equal(cc.status, 200, JSON.stringify(cc.data));
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER' }, asUser)).status, 200);
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER' }, asUser)).status, 409);
  // เปลี่ยนโค้ดหลังมีคนกรอกแล้ว: โค้ดเดิมใช้ไม่ได้ · คนที่ได้คูปองไปแล้วกรอกโค้ดใหม่ซ้ำไม่ได้ · คนอื่นกรอกโค้ดใหม่ได้
  assert.equal((await call('PATCH', '/api/admin/coupon-templates/' + cc.data.id, { ...base, kind: 'code', code: 'HLSUMMER2', title: 'โค้ดหน้าร้อน', type: 'baht', value: 20 }, adm)).status, 200);
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER' }, u2)).status, 400);
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER2' }, asUser)).status, 409);
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER2' }, u2)).status, 200);
  assert.equal((await call('PATCH', '/api/admin/coupon-templates/' + cc.data.id, { active: false }, adm)).status, 200);
  assert.equal((await call('POST', '/api/liff/coupons/claim', { brand: 'humlai', code: 'HLSUMMER2' }, u2)).status, 400);   // ปิดคูปองแล้วโค้ดใช้ไม่ได้

  // ของขวัญ: พนักงานมอบให้รายคน
  const gift = await call('POST', '/api/admin/coupon-templates', { ...base, kind: 'gift', title: 'ขอโทษที่รอนาน', type: 'free', value: 40 }, adm);
  const gv = await call('POST', '/api/admin/members/' + u2id + '/coupons', { templateId: gift.data.id }, adm);
  assert.equal(gv.status, 200, JSON.stringify(gv.data));
  assert.ok((await call('GET', '/api/liff/coupons?brand=humlai', undefined, u2)).data.some((c) => c.title === 'ขอโทษที่รอนาน'));

  const list = (await call('GET', '/api/admin/coupon-templates?brand=humlai', undefined, adm)).data;
  assert.equal(list.find((x) => x.id === g.data.id).used, 1);
  assert.ok(list.some((x) => x.kind === 'welcome'));
});

t('คูปองต้อนรับแยกตามสาขาที่สมัคร', async () => {
  const login = await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' });
  const adm = { authorization: 'Bearer ' + login.data.token };
  const base = { brand: 'humlai', kind: 'welcome', validity: 'days', days: 30, useDays: 127, type: 'baht' };
  assert.equal((await call('POST', '/api/admin/coupon-templates', { ...base, title: 'x', value: 1, branchIds: [] }, adm)).data.error, 'branch_required');
  assert.equal((await call('POST', '/api/admin/coupon-templates', { ...base, title: 'x', value: 1, branchIds: ['NR01'] }, adm)).data.error, 'branch_invalid');
  assert.equal((await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ต้อนรับสาขา 2', value: 30, branchIds: ['HL02'] }, adm)).status, 200);
  const reg = async (n, branchId) => {
    const u = { 'x-dev-line-user': 'Uwelcome' + n };
    const r = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'สาขา ' + branchId, phone: '08000000' + n, privacy: true, branchId }, u);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return (await call('GET', '/api/liff/coupons?brand=humlai', undefined, u)).data.map((c) => c.title);
  };
  const at2 = await reg('11', 'HL02'); const at1 = await reg('12', 'HL01');
  assert.ok(at2.includes('ต้อนรับสาขา 2'));
  assert.ok(!at1.includes('ต้อนรับสาขา 2'));
  assert.ok(at1.includes('ส่วนลด 10% บิลแรก') && at2.includes('ส่วนลด 10% บิลแรก'));   // ใบเดิมตั้งเป็นทุกสาขา
});

t('ลบข้อมูล: คูปอง · ของรางวัล · สมาชิก (บิลยังอยู่) · ผู้ใช้ · สาขา (ลบได้เฉพาะที่ยังไม่มีประวัติ)', async () => {
  const sup = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S002', password: 'demo1234' })).data.token };
  const login = await call('POST', '/api/admin/login', { username: 'admin', password: 'Humlai-2026' });
  const adm = { authorization: 'Bearer ' + login.data.token };

  const c = await call('POST', '/api/admin/coupon-templates', { brand: 'humlai', kind: 'general', title: 'จะลบ', type: 'baht', value: 9, validity: 'days', days: 7, useDays: 127 }, adm);
  const u = { 'x-dev-line-user': 'Udelete01' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'คนจะถูกลบ', phone: '0811110000', privacy: true, branchId: 'HL01' }, u);
  assert.ok((await call('GET', '/api/liff/coupons?brand=humlai', undefined, u)).data.some((x) => x.title === 'จะลบ'));
  const dc = await call('DELETE', '/api/admin/coupon-templates/' + c.data.id, undefined, adm);
  assert.equal(dc.status, 200, JSON.stringify(dc.data));
  assert.equal(dc.data.removedCoupons, 1);
  assert.ok(!(await call('GET', '/api/liff/coupons?brand=humlai', undefined, u)).data.some((x) => x.title === 'จะลบ'));

  const rw = (await call('GET', '/api/admin/rewards', undefined, adm)).data.find((r) => r.brand_id === 'humlai');
  assert.equal((await call('DELETE', '/api/admin/rewards/' + rw.id, undefined, adm)).status, 200);

  // สมาชิก: มีบิลแล้วลบได้ บิลยังอยู่แต่ไม่ผูกสมาชิก · ไม่ใช่ผู้ดูแลระบบลบไม่ได้
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  await call('POST', '/api/pos/transactions', { posBillId: 'DEL-1', memberId: mid, items: [{ id: 'h1', name: 'ข้าวมันไก่', price: 70, qty: 1 }] }, posHL01);
  assert.equal((await call('DELETE', '/api/admin/members/' + mid, undefined, sup)).status, 403);
  const dm = await call('DELETE', '/api/admin/members/' + mid, undefined, adm);
  assert.equal(dm.status, 200, JSON.stringify(dm.data));
  assert.equal((await call('GET', '/api/liff/me', undefined, u)).data.member, null);
  const bill = await mods.db.one("SELECT member_id FROM sales_transactions WHERE pos_bill_id = 'DEL-1'");
  assert.equal(bill.member_id, null);

  // ผู้ใช้
  await call('POST', '/api/admin/staff', { id: 'temp.user', name: 'ชั่วคราว', role: 'marketing', password: 'Temp-pass-1' }, adm);
  assert.equal((await call('DELETE', '/api/admin/staff/temp.user', undefined, adm)).status, 200);
  assert.equal((await call('DELETE', '/api/admin/staff/admin', undefined, adm)).status, 400);

  // สาขา: ใหม่ลบได้ · มีบิลแล้วลบไม่ได้ (ให้ปิดแทน)
  assert.equal((await call('POST', '/api/admin/branches', { brand: 'humlai', id: 'hl09', name: 'สาขาทดลอง', open: '08:00', close: '20:00' }, adm)).status, 200);
  assert.ok((await call('GET', '/api/public/brands')).data.find((b) => b.id === 'humlai').branches.some((b) => b.id === 'HL09'));
  assert.equal((await call('PATCH', '/api/admin/branches/HL09', { name: 'สาขาทดลอง', active: false }, adm)).status, 200);
  assert.ok(!(await call('GET', '/api/public/brands')).data.find((b) => b.id === 'humlai').branches.some((b) => b.id === 'HL09'));
  assert.equal((await call('DELETE', '/api/admin/branches/HL09', undefined, adm)).status, 200);
  assert.equal((await call('DELETE', '/api/admin/branches/HL01', undefined, adm)).data.error, 'branch_in_use');
});

t('POS ส่งส่วนลดร้าน + ยอดจ่ายจริง: แต้มคิดจากยอดหลังส่วนลด ก่อนค่าบริการ/VAT · บิลไม่ใช่สมาชิกก็บันทึก', async () => {
  const u = { 'x-dev-line-user': 'Upossum01' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ทดสอบยอด', phone: '0822220000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  // ราคา 300 ส่วนลดร้าน 50 → 250 · จ่ายจริงรวมค่าบริการ+VAT 294.25
  const r = await call('POST', '/api/pos/transactions', { posBillId: 'XUM-#901', memberId: mid, items: [{ id: 'a', name: 'ข้าวมันไก่', price: 100, qty: 3 }], storeDiscount: 50, paidTotal: 294.25 }, posHL01);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rule = await mods.db.one("SELECT * FROM earn_rules WHERE brand_id = 'humlai' AND effective_to IS NULL");
  assert.equal(r.data.points, Math.floor(250 / Number(rule.baht_per_unit)) * rule.points_per_unit);   // คิดจาก 250 ไม่ใช่ 294.25
  assert.equal(Number(r.data.total), 294.25);
  assert.equal(Number(r.data.discount), 50);
  const again = await call('POST', '/api/pos/transactions', { posBillId: 'XUM-#901', memberId: mid, items: [{ id: 'a', name: 'ข้าวมันไก่', price: 100, qty: 3 }], storeDiscount: 50, paidTotal: 294.25 }, posHL01);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.memberId, mid);
  const anon = await call('POST', '/api/pos/transactions', { posBillId: 'XUM-#902', items: [{ id: 'a', name: 'ข้าวมันไก่', price: 70, qty: 1 }], paidTotal: 70, channel: 'kiosk' }, posHL01);
  assert.equal(anon.status, 200);
  assert.equal(anon.data.points, 0);
});

t('หน้าร้าน: ดูคูปอง/รางวัล · จองคูปองกันใช้ซ้ำสองบิล · แลกแต้มเป็นคูปองแล้วใช้ทันที · หน้าลูกค้าต้องยืนยันรหัส LINE', async () => {
  const u = { 'x-dev-line-user': 'Upospay01' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'คูปองหน้าร้าน', phone: '0833330000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  await mods.db.q("UPDATE member_line_identities SET line_user_id = 'Upospay01' WHERE member_id = $1", [mid]);
  // ให้แต้มพอแลก
  await call('POST', '/api/pos/transactions', { posBillId: 'CPN-0', memberId: mid, items: [{ id: 'a', name: 'ชุดใหญ่', price: 5000, qty: 1 }] }, posHL01);

  const w = await call('POST', '/api/pos/members/wallet', { memberId: mid, subtotal: 300, ref: 'R1' }, posHL01);
  assert.equal(w.status, 200, JSON.stringify(w.data));
  const welcome = w.data.coupons.find((c) => c.usable);
  assert.ok(welcome, 'ควรมีคูปองต้อนรับที่ใช้ได้');
  assert.ok(w.data.rewards.some((r) => r.affordable));

  // จองกับบิล R1 แล้ว บิล R2 จองซ้ำไม่ได้ · บิลที่ไม่ได้จองใช้ใบนี้ไม่ได้
  const res1 = await call('POST', '/api/pos/coupons/reserve', { memberId: mid, couponId: welcome.id, ref: 'R1', subtotal: 300 }, posHL01);
  assert.equal(res1.status, 200, JSON.stringify(res1.data));
  assert.equal(res1.data.coupon.discount, welcome.discount);
  assert.equal((await call('POST', '/api/pos/coupons/reserve', { memberId: mid, couponId: welcome.id, ref: 'R2', subtotal: 300 }, posHL01)).data.error, 'coupon_reserved');
  assert.equal((await call('POST', '/api/pos/transactions', { posBillId: 'CPN-X', memberId: mid, couponIds: [welcome.id], couponRef: 'R2', items: [{ id: 'a', name: 'x', price: 300, qty: 1 }] }, posHL01)).data.error, 'coupon_reserved');
  // ปิดบิล R1 ด้วยคูปอง
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'CPN-1', memberId: mid, couponIds: [welcome.id], couponRef: 'R1', couponDiscount: res1.data.coupon.discount, paidTotal: 300 - res1.data.coupon.discount, items: [{ id: 'a', name: 'x', price: 300, qty: 1 }] }, posHL01);
  assert.equal(sale.status, 200, JSON.stringify(sale.data));
  assert.equal(Number(sale.data.discount), res1.data.coupon.discount);
  assert.deepEqual(sale.data.coupons, [welcome.id]);

  // แลกแต้มที่หน้าร้าน → ได้คูปองจองกับบิล R3 · กดซ้ำไม่ตัดแต้มซ้ำ
  const rw = w.data.rewards.find((r) => r.affordable);
  const before = (await call('GET', '/api/liff/me', undefined, u)).data.wallets.humlai.balance;
  const red = await call('POST', '/api/pos/redeem', { memberId: mid, rewardId: rw.id, ref: 'R3', subtotal: 500 }, posHL01);
  assert.equal(red.status, 200, JSON.stringify(red.data));
  assert.equal(red.data.balance, before - rw.cost);
  const red2 = await call('POST', '/api/pos/redeem', { memberId: mid, rewardId: rw.id, ref: 'R3', subtotal: 500 }, posHL01);
  assert.equal(red2.data.balance, before - rw.cost);
  assert.equal((await call('POST', '/api/pos/coupons/release', { couponId: red.data.coupon.id, ref: 'R3' }, posHL01)).data.released, true);

  // หน้าลูกค้าสั่งเอง: ต้องมีรหัสยืนยันจาก LINE
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: mid, requireVerify: true }, posHL01)).status, 401);
  // รหัส 6 หลักจากบัตรสมาชิก (ไม่ส่งข้อความ LINE)
  const msgsBefore = (await mods.db.one("SELECT count(*)::int AS n FROM line_messages WHERE line_user_id = 'Upospay01'")).n;
  const sendRes = await call('POST', '/api/pos/members/verify/send', { memberId: mid }, posHL01);
  assert.equal(sendRes.data.mode, 'card');
  assert.equal((await mods.db.one("SELECT count(*)::int AS n FROM line_messages WHERE line_user_id = 'Upospay01'")).n, msgsBefore);
  const code = (await call('GET', '/api/liff/qr', undefined, u)).data.pin;
  assert.match(code, /^\d{6}$/);
  assert.equal((await call('POST', '/api/pos/members/verify/check', { memberId: mid, code: code === '000000' ? '111111' : '000000' }, posHL01)).status, 400);
  const ok = await call('POST', '/api/pos/members/verify/check', { memberId: mid, code }, posHL01);
  assert.equal(ok.data.expiresIn, 3600);
  const lng = await call('POST', '/api/pos/members/verify/check', { memberId: mid, code, days: 30 }, posHL01);
  assert.equal(lng.data.expiresIn, 30 * 86400);
  assert.equal((await call('POST', '/api/pos/members/verify/check', { memberId: mid, code, days: 999 }, posHL01)).data.expiresIn, 90 * 86400);
  assert.ok(ok.data.verifyToken);
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: mid, requireVerify: true, verifyToken: ok.data.verifyToken }, posHL01)).status, 200);
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: 'MB-0000001', requireVerify: true, verifyToken: ok.data.verifyToken }, posHL01)).status, 401);
  // ล้างข้อมูลแล้วเลขสมาชิกเดิมถูกใช้ซ้ำ (คนละคน สมัครคนละเวลา) → token เก่าในมือถือใช้ไม่ได้ ต้องยืนยันใหม่
  await mods.db.q("UPDATE members SET created_at = created_at - interval '1 day' WHERE id = $1", [mid]);
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: mid, requireVerify: true, verifyToken: ok.data.verifyToken }, posHL01)).status, 401);
  await mods.db.q("UPDATE members SET created_at = created_at + interval '1 day' WHERE id = $1", [mid]);
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: mid, requireVerify: true, verifyToken: ok.data.verifyToken }, posHL01)).status, 200);
  // token แบบเก่า (ไม่มีเวลาสมัครผูกไว้) ใช้ไม่ได้แล้ว
  const { signToken } = await import('../src/util.js');
  assert.equal((await call('POST', '/api/pos/members/wallet', { memberId: mid, requireVerify: true, verifyToken: signToken({ vm: mid }, 3600) }, posHL01)).status, 401);

  // บิลมาถึงช้า คูปองใช้ไม่ได้แล้ว: ยังบันทึกบิล ใช้ส่วนลดที่ POS ให้ไป ไม่ตัดคูปอง
  const late = await call('POST', '/api/pos/transactions', { posBillId: 'CPN-2', memberId: mid, couponIds: [welcome.id], couponRef: 'R9', couponDiscount: 30, paidTotal: 270, items: [{ id: 'a', name: 'x', price: 300, qty: 1 }] }, posHL01);
  assert.equal(late.status, 200, JSON.stringify(late.data));
  assert.equal(Number(late.data.discount), 30);
  assert.deepEqual(late.data.coupons, []);
});

t('แจ้งแต้มทาง LINE: ค่าเริ่มต้นไม่แจ้ง · เปิดทุกบิล · เฉพาะบิลยอดถึงขั้นต่ำ', async () => {
  const u = { 'x-dev-line-user': 'Unotify01' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'แจ้งเตือน', phone: '0844440000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  const pts = () => mods.db.one("SELECT count(*)::int AS n FROM line_messages WHERE line_user_id = 'Unotify01' AND kind = 'points'").then((r) => r.n);
  const bill = (no, price) => call('POST', '/api/pos/transactions', { posBillId: no, memberId: mid, items: [{ id: 'a', name: 'x', price, qty: 1 }] }, posHL01);
  await mods.db.q("UPDATE brands SET points_notify = 'off' WHERE id = 'humlai'");
  await bill('NT-1', 100);
  assert.equal(await pts(), 0);
  const adm = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' })).data.token };
  assert.equal((await call('PATCH', '/api/admin/brands/humlai/notify', { pointsNotify: 'min', pointsNotifyMin: 200 }, adm)).status, 200);
  await bill('NT-2', 100);
  assert.equal(await pts(), 0);
  await bill('NT-3', 250);
  assert.equal(await pts(), 1);
  assert.equal((await call('PATCH', '/api/admin/brands/humlai/notify', { pointsNotify: 'all' }, adm)).status, 200);
  await bill('NT-4', 50);
  assert.equal(await pts(), 2);
  // ข้อความแจ้งแต้มมีวันเวลาของบิล (เวลาไทย พ.ศ.)
  const msg = await mods.db.one("SELECT data FROM line_messages WHERE line_user_id = 'Unotify01' AND kind = 'points' ORDER BY id DESC LIMIT 1");
  const paid = await mods.db.one("SELECT to_char(paid_at AT TIME ZONE 'Asia/Bangkok', 'DD/MM/') || (extract(year FROM paid_at AT TIME ZONE 'Asia/Bangkok')::int + 543) || to_char(paid_at AT TIME ZONE 'Asia/Bangkok', ' HH24:MI') AS s FROM sales_transactions WHERE pos_bill_id = 'NT-4'");
  const { buildMessages } = await import('../src/services/line.js');
  const flex = buildMessages('points', msg.data, { id: 'humlai', short_name: 'หำไหล', theme_color: '#C7481A', ink_color: '#8A3A16' });
  assert.ok(JSON.stringify(flex).includes(paid.s), JSON.stringify(flex));
  // ปุ่มในข้อความแจ้งแต้ม: ดูใบเสร็จ (ไม่มีคำว่าขอใบกำกับภาษีแล้ว)
  assert.ok(JSON.stringify(flex).includes('"label":"ดูใบเสร็จ"'));
  assert.ok(!JSON.stringify(flex).includes('ใบกำกับ'));

  // สำเนาใบเสร็จในบัตรสมาชิก + PDF
  const bills = (await call('GET', '/api/liff/bills?brand=humlai', undefined, u)).data;
  const b4 = bills.find((x) => x.pos_bill_id === 'NT-4');
  const rc = await call('POST', '/api/liff/bills/' + b4.id + '/receipt', {}, u);
  assert.equal(rc.status, 200, JSON.stringify(rc.data));
  assert.equal(rc.data.receipt.billNo, 'NT-4'); assert.equal(rc.data.receipt.total, 50); assert.equal(rc.data.receipt.memberId, mid);
  assert.deepEqual(rc.data.receipt.items, [{ name: 'x', qty: 1, amount: 50 }]);
  assert.equal(rc.data.receipt.paidAtText, paid.s);
  assert.equal(typeof rc.data.receipt.balance, 'number');
  // บิลของคนอื่นดูไม่ได้
  assert.equal((await call('POST', '/api/liff/bills/' + b4.id + '/receipt', {}, asUser)).status, 404);
  const pdf = await fetch(base_url() + rc.data.pdfUrl);
  assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition'), /inline; filename="receipt-NT-4\.pdf"/);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-'); assert.ok(bytes.length > 5000);
  // ลิงก์ปลอม/แก้ไข = ใช้ไม่ได้
  const forged = await fetch(base_url() + rc.data.pdfUrl.replace(/receipts\/(.)/, 'receipts/X$1'));
  assert.equal(forged.status, 410);
  const rule = (await call('GET', '/api/admin/earn-rules', undefined, adm)).data.find((r) => r.brand_id === 'humlai');
  assert.equal(rule.points_notify, 'all');
});

test('ลิงก์สมัครสมาชิกจากหน้าลูกค้าสั่งเอง: เลือกแบรนด์และสาขาของเครื่อง POS', { skip: !TEST_DB }, async () => {
  assert.equal((await call('POST', '/api/pos/join-link', {}, { 'x-api-key': 'wrong' })).status, 401);
  const old = process.env.LIFF_ID;
  process.env.LIFF_ID = '1234567890-abcdEFGH';
  try {
    const r = await call('POST', '/api/pos/join-link', {}, posHL01);
    assert.equal(r.status, 200);
    const u = new URL(r.data.url);
    assert.equal(u.origin + u.pathname, 'https://liff.line.me/1234567890-abcdEFGH');
    assert.equal(u.searchParams.get('brand'), 'humlai');
    assert.equal(u.searchParams.get('branch'), 'HL01');
    assert.equal(u.searchParams.get('from'), 'kiosk');
  } finally { if (old === undefined) delete process.env.LIFF_ID; else process.env.LIFF_ID = old; }
});

t('แต้มรีวิวร้านในแชท LINE: ตั้งค่าในหลังบ้าน · ได้เฉพาะวันที่มีบิล · วันละครั้ง', async () => {
  const uid = 'Ureview0000000000000000000000001';
  const u = { 'x-dev-line-user': uid };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'รีวิว', phone: '0855550000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  let ev = 0;
  const rate = () => {
    const body = JSON.stringify({ destination: 'U0', events: [{ type: 'message', webhookEventId: 'EVR' + (++ev), replyToken: 'r', source: { type: 'user', userId: uid }, message: { type: 'text', text: 'อร่อยมาก' } }] });
    const sig = crypto.createHmac('sha256', 'test-secret-humlai').update(body).digest('base64');
    return fetch(base + '/webhooks/line/humlai', { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': sig }, body });
  };
  const bonus = () => mods.db.one("SELECT COALESCE(sum(points),0)::int AS n FROM point_ledger WHERE member_id = $1 AND entry_type = 'bonus'", [mid]).then((r) => r.n);
  const adm = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' })).data.token };
  assert.equal((await call('PATCH', '/api/admin/brands/humlai/review', { reviewPoints: -1 }, adm)).status, 400);
  assert.equal((await call('PATCH', '/api/admin/brands/humlai/review', { reviewPoints: 3 }, adm)).data.review_points, 3);
  assert.equal((await call('GET', '/api/admin/earn-rules', undefined, adm)).data.find((r) => r.brand_id === 'humlai').review_points, 3);

  // ยังไม่มีบิลวันนี้ → ไม่ได้แต้ม (บอกวิธีได้แต้มแทน)
  await rate();
  assert.equal(await bonus(), 0);
  // มีบิลวันนี้ → ได้ 3 แต้ม ครั้งเดียวต่อวัน
  await call('POST', '/api/pos/transactions', { posBillId: 'RV-1', memberId: mid, items: [{ id: 'a', name: 'x', price: 60, qty: 1 }] }, posHL01);
  await rate();
  assert.equal(await bonus(), 3);
  await rate();
  assert.equal(await bonus(), 3);
  // ปิด (0)
  assert.equal((await call('PATCH', '/api/admin/brands/humlai/review', { reviewPoints: 0 }, adm)).data.review_points, 0);
  await call('PATCH', '/api/admin/brands/humlai/review', { reviewPoints: 5 }, adm);
});

t('POS สแกน QR คูปอง (ใช้ได้ครั้งเดียว): ได้สมาชิกและคูปองในครั้งเดียว · หน้าพนักงานต้องสแกนถึงจองได้', async () => {
  const u = { 'x-dev-line-user': 'Ucpscan000000000000000000000001' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'สแกนคูปอง', phone: '0866660000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  const tpl = await mods.db.one(`SELECT id FROM coupon_templates t WHERE brand_id = 'humlai' AND t.is_active AND (t.issue_from IS NULL OR t.issue_from <= now())
    AND (t.issue_to IS NULL OR t.issue_to >= now()) AND (t.valid_to IS NULL OR t.valid_to > now()) ORDER BY id LIMIT 1`);
  const adm = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' })).data.token };
  const gift = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: tpl.id }, adm);
  assert.equal(gift.status, 200, JSON.stringify(gift.data));
  const code = gift.data.code;
  const qr = async () => (await call('GET', '/api/liff/coupons/' + gift.data.couponId + '/qr', undefined, u)).data.token;

  // QR คูปองแบบใหม่: เปลี่ยนทุก 30 วิ · สแกนได้ครั้งเดียว
  const tok = await qr();
  assert.match(tok, /^CQ\./);
  const r = await call('POST', '/api/pos/members/resolve', { query: tok }, posHL01);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.member.id, mid);
  assert.equal(r.data.scannedCoupon.id, gift.data.couponId); assert.ok(r.data.scannedCoupon.scanProof);
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: tok }, posHL01)).status, 409);          // แคปหน้าจอไปสแกนซ้ำไม่ได้
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: tok.slice(0, -1) + (tok.endsWith('A') ? 'B' : 'A') }, posHL01)).status, 400);
  // QR แบบเก่า / พิมพ์รหัสคูปอง ใช้ไม่ได้แล้ว
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: 'CP.' + code }, posHL01)).data.error, 'coupon_qr_old');
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: code.toLowerCase() }, posHL01)).data.error, 'coupon_qr_old');
  // หน้าพนักงาน: จองคูปองได้เฉพาะที่สแกนมา · แลกแต้มไม่ได้
  const resv = (extra) => call('POST', '/api/pos/coupons/reserve', { memberId: mid, couponId: gift.data.couponId, ref: 'scan-1', subtotal: 500, items: [{ name: 'ข้าวมันไก่', price: 500, qty: 1 }], mode: 'staff', ...extra }, posHL01);
  assert.equal((await resv({})).status, 403);
  assert.equal((await resv({ scanProof: r.data.scannedCoupon.scanProof })).status, 200);
  assert.equal((await call('POST', '/api/pos/redeem', { memberId: mid, rewardId: 1, ref: 'scan-1', subtotal: 100, mode: 'staff' }, posHL01)).status, 403);
  await call('POST', '/api/pos/coupons/release', { couponId: gift.data.couponId, ref: 'scan-1' }, posHL01);
  // ใช้แล้ว → ยังได้สมาชิก แต่บอกว่าใช้ไม่ได้ · เปิด QR ใหม่ไม่ได้
  const tok2 = await qr();
  await mods.db.q("UPDATE member_coupons SET status = 'used', used_at = now() WHERE id = $1", [gift.data.couponId]);
  const r3 = await call('POST', '/api/pos/members/resolve', { query: tok2 }, posHL01);
  assert.equal(r3.data.member.id, mid);
  assert.equal(r3.data.scannedCoupon.usable, false);
  assert.equal(r3.data.scannedCoupon.reason, 'คูปองนี้ใช้ไปแล้ว');
  assert.equal((await call('GET', '/api/liff/coupons/' + gift.data.couponId + '/qr', undefined, u)).status, 404);
  // QR บัตรสมาชิก / เบอร์โทร ไม่มี scannedCoupon
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: '0866660000' }, posHL01)).data.scannedCoupon, null);
});

t('ของรางวัล: แบบคูปอง · จำกัดระดับ · จำกัดต่อคน · ช่วงวันที่', async () => {
  const u = { 'x-dev-line-user': 'Urewardset00000000000000000000001' };
  await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ของรางวัล', phone: '0877770000', privacy: true }, u);
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  await mods.db.q(`INSERT INTO point_ledger (member_id, brand_id, entry_type, points, balance_after, idempotency_key, note, actor_type)
    VALUES ($1, 'humlai', 'adjust', 500, 500, 'test-rw-' || $1, 'ทดสอบ', 'system')`, [mid]).catch(() => {});
  await mods.db.q("INSERT INTO wallets (member_id, brand_id, balance) VALUES ($1, 'humlai', 500) ON CONFLICT (member_id, brand_id) DO UPDATE SET balance = 500", [mid]);
  const adm = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' })).data.token };
  const tpl = await mods.db.one(`SELECT id FROM coupon_templates t WHERE brand_id = 'humlai' AND kind <> 'internal' AND t.is_active AND (t.issue_from IS NULL OR t.issue_from <= now())
    AND (t.issue_to IS NULL OR t.issue_to >= now()) AND (t.valid_to IS NULL OR t.valid_to > now()) ORDER BY id LIMIT 1`);
  const redeem = (id, k) => call('POST', '/api/liff/redemptions', { rewardId: id }, { ...u, 'idempotency-key': k });
  const list = async () => (await call('GET', '/api/liff/rewards?brand=humlai', undefined, u)).data;

  // แบบคูปอง: ต้องเลือกคูปอง · แลกแล้วได้คูปองใบนั้น · จำกัด 1 ครั้งต่อวัน
  assert.equal((await call('POST', '/api/admin/rewards', { brand: 'humlai', kind: 'coupon', name: 'แลกคูปอง', cost: 10 }, adm)).status, 400);
  const cp = await call('POST', '/api/admin/rewards', { brand: 'humlai', kind: 'coupon', templateId: tpl.id, name: 'แลกคูปอง', cost: 10, description: 'รายละเอียด', limitCount: 1, limitPeriod: 'day' }, adm);
  assert.equal(cp.status, 200, JSON.stringify(cp.data));
  assert.equal(cp.data.coupon_template_id, tpl.id);
  const r1 = await redeem(cp.data.id, 'rw-cp-1');
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal((await mods.db.one('SELECT template_id FROM member_coupons WHERE id = $1', [r1.data.couponId])).template_id, tpl.id);
  assert.equal((await redeem(cp.data.id, 'rw-cp-2')).status, 409);
  assert.equal((await list()).find((r) => r.id === cp.data.id).why, 'แลกครบ 1 ครั้งในวันนี้');
  // หน้าบัตรสมาชิกแสดง "แลกได้ 1 ครั้ง/คน/วัน" — API ต้องส่งค่าจำกัดมาด้วย
  const cpRow = (await list()).find((r) => r.id === cp.data.id);
  assert.equal(cpRow.limit_count, 1);
  assert.equal(cpRow.limit_period, 'day');
  assert.ok('stock' in cpRow);

  // เฉพาะ Gold/Platinum: สมาชิก Silver เห็นเหตุผล แลกไม่ได้
  const gold = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ของ Gold', cost: 10, value: 20, tiers: ['GOLD', 'PLATINUM'] }, adm);
  assert.equal(gold.status, 200, JSON.stringify(gold.data));
  assert.deepEqual(gold.data.tiers, ['GOLD', 'PLATINUM']);
  assert.match((await list()).find((r) => r.id === gold.data.id).why, /Gold/);
  assert.equal((await redeem(gold.data.id, 'rw-gold-1')).status, 400);
  // เลือกครบทุกระดับ = ไม่จำกัด (เก็บเป็น null)
  const all = await call('PATCH', '/api/admin/rewards/' + gold.data.id, { tiers: ['SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'] }, adm);
  assert.equal(all.data.tiers, null);
  assert.equal(all.data.name, 'ของ Gold');

  // ยังไม่ถึงวันเริ่ม: ไม่อยู่ในรายการ แลกไม่ได้ · แก้ให้เริ่มวันนี้แล้วแลกได้
  const future = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'อนาคต', cost: 10, value: 5, startDate: '2099-01-01' }, adm);
  assert.equal(future.status, 200, JSON.stringify(future.data));
  assert.ok(!(await list()).some((r) => r.id === future.data.id));
  assert.equal((await redeem(future.data.id, 'rw-fut-1')).status, 400);
  assert.equal((await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ผิด', cost: 10, startDate: '2099-02-01', endDate: '2099-01-01' }, adm)).status, 400);
  const adminRow = (await call('GET', '/api/admin/rewards', undefined, adm)).data.find((r) => r.id === future.data.id);
  assert.equal(adminRow.start_day, '2099-01-01');
  await call('PATCH', '/api/admin/rewards/' + future.data.id, { startDate: null }, adm);
  assert.equal((await redeem(future.data.id, 'rw-fut-2')).status, 200);
});

t('หลังบ้านสมาชิก: เพิ่มสมาชิกเอง · แท็ก (ติดเอง/อัตโนมัติ) · หมายเหตุ · กรอง/แบ่งหน้า', async () => {
  const adm = { authorization: 'Bearer ' + (await call('POST', '/api/admin/login', { username: 'S003', password: 'demo1234' })).data.token };
  // เพิ่มสมาชิก: ต้องยินยอม · เบอร์ซ้ำบอกเลขเดิม · ได้แต้มต้อนรับ
  assert.equal((await call('POST', '/api/admin/members', { brand: 'humlai', name: 'ลูกค้าหน้าร้าน', phone: '0811112222' }, adm)).status, 400);
  const add = await call('POST', '/api/admin/members', { brand: 'humlai', name: 'ลูกค้าหน้าร้าน', phone: '081-111-2222', birthday: '1990-05-01', branchId: 'HL01', consent: true }, adm);
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const mid = add.data.id;
  const dup = await call('POST', '/api/admin/members', { brand: 'humlai', name: 'ซ้ำ', phone: '0811112222', consent: true }, adm);
  assert.equal(dup.status, 409); assert.match(dup.data.message, new RegExp(mid));
  assert.equal((await mods.db.one('SELECT line_user_id FROM member_line_identities WHERE member_id = $1', [mid])), null);

  // ค้นหาเจอ · มีแท็กอัตโนมัติ "ยังไม่ผูก LINE" + "สมาชิกใหม่"
  const noLine = await call('POST', '/api/admin/tags', { brand: 'humlai', name: 'ยังไม่ผูก LINE', kind: 'auto', rule: { type: 'no_line' }, color: 'gray' }, adm);
  assert.equal(noLine.status, 200, JSON.stringify(noLine.data));
  const fresh = await call('POST', '/api/admin/tags', { brand: 'humlai', name: 'สมาชิกใหม่ 30 วัน', kind: 'auto', rule: { type: 'new', days: 30 } }, adm);
  assert.equal((await call('POST', '/api/admin/tags', { brand: 'humlai', name: 'อะไร', kind: 'auto', rule: { type: 'hack' } }, adm)).status, 400);
  const vip = await call('POST', '/api/admin/tags', { brand: 'humlai', name: 'VIP', color: 'purple' }, adm);
  assert.equal((await call('POST', '/api/admin/tags', { brand: 'humlai', name: 'vip' }, adm)).status, 409);
  const found = (await call('GET', '/api/admin/members?brand=humlai&q=0811112222', undefined, adm)).data;
  assert.equal(found.total, 1);
  const names = found.rows[0].tags.map((x) => x.name);
  assert.ok(names.includes('ยังไม่ผูก LINE') && names.includes('สมาชิกใหม่ 30 วัน'), JSON.stringify(names));
  assert.equal(found.rows[0].tier, 'SILVER');

  // ติดแท็กเอง · กรองด้วยแท็ก · ติดแท็กอัตโนมัติเองไม่ได้ · ถอดแท็ก
  assert.equal((await call('POST', '/api/admin/members/' + mid + '/tags', { tagId: vip.data.id }, adm)).status, 200);
  assert.equal((await call('POST', '/api/admin/members/' + mid + '/tags', { tagId: noLine.data.id }, adm)).status, 400);
  const byTag = (await call('GET', '/api/admin/members?brand=humlai&tag=' + vip.data.id, undefined, adm)).data;
  assert.deepEqual(byTag.rows.map((r) => r.id), [mid]);
  const tags = (await call('GET', '/api/admin/tags?brand=humlai', undefined, adm)).data;
  assert.equal(tags.find((x) => x.id === vip.data.id).members, 1);
  assert.ok(tags.find((x) => x.id === fresh.data.id).members >= 1);
  assert.equal((await call('DELETE', '/api/admin/members/' + mid + '/tags/' + vip.data.id, undefined, adm)).status, 200);
  assert.equal((await call('GET', '/api/admin/members?brand=humlai&tag=' + vip.data.id, undefined, adm)).data.total, 0);

  // หมายเหตุ + รายละเอียดเฉพาะแบรนด์
  await call('PUT', '/api/admin/members/' + mid + '/note', { brand: 'humlai', note: 'แพ้ถั่ว' }, adm);
  const det = (await call('GET', '/api/admin/members/' + mid + '?brand=humlai', undefined, adm)).data;
  assert.equal(det.extra.note, 'แพ้ถั่ว');
  assert.ok(det.extra.tags.some((x) => x.name === 'ยังไม่ผูก LINE'));

  // แบ่งหน้า · กรองระดับ · ดาวน์โหลดทั้งหมดบันทึกประวัติ
  const p1 = (await call('GET', '/api/admin/members?brand=humlai&size=5&page=1', undefined, adm)).data;
  const p2 = (await call('GET', '/api/admin/members?brand=humlai&size=5&page=2', undefined, adm)).data;
  assert.equal(p1.rows.length, 5); assert.ok(p1.total > 5);
  assert.ok(!p2.rows.some((r) => p1.rows.some((x) => x.id === r.id)));
  const gold = (await call('GET', '/api/admin/members?brand=humlai&tier=GOLD', undefined, adm)).data;
  assert.ok(gold.rows.every((r) => r.tier === 'GOLD'));
  const all = (await call('GET', '/api/admin/members?brand=humlai&all=1', undefined, adm)).data;
  assert.equal(all.rows.length, p1.total);
  assert.ok(await mods.db.one("SELECT 1 FROM audit_logs WHERE action = 'export_members'"));
  // ลบแท็ก
  assert.equal((await call('DELETE', '/api/admin/tags/' + fresh.data.id, undefined, adm)).status, 200);
});

t('ต้องเพิ่มเพื่อน OA ก่อนสมัคร: ตรวจจาก LINE แล้วผ่านเมื่อ follow', async () => {
  const U = { 'x-dev-line-user': 'Utest000000000000000000000000f01d' };
  const realFetch = globalThis.fetch; let asked = 0;
  globalThis.fetch = (url, opt) => String(url).startsWith('https://api.line.me/v2/bot/profile/') ? (asked++, Promise.resolve(new Response('{}', { status: 404 }))) : realFetch(url, opt);
  process.env.LINE_HUMLAI_TOKEN = 'test-token';
  try {
    const me = await call('GET', '/api/liff/me?brand=humlai', undefined, U);
    assert.equal(me.data.friend.required, true);
    assert.match(me.data.friend.oa, /^@/);
    const reg = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'ยังไม่แอด', phone: '0877777771', privacy: true, branchId: 'HL01' }, U);
    assert.equal(reg.status, 400); assert.equal(reg.data.error, 'friend_required');
    assert.ok(asked >= 2);
    await call('POST', '/api/dev/line-event', { brand: 'humlai', type: 'follow', lineUserId: U['x-dev-line-user'] });
    assert.equal((await call('GET', '/api/liff/me?brand=humlai', undefined, U)).data.friend.required, false);
    const ok = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'แอดแล้ว', phone: '0877777771', privacy: true, branchId: 'HL01' }, U);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  } finally { globalThis.fetch = realFetch; delete process.env.LINE_HUMLAI_TOKEN; }
});

t('ริชเมนู: ตรวจขนาดรูป ติดตั้งผ่าน LINE และย้อนกลับเมนูเดิม', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const png = (w, h) => { const b = Buffer.alloc(64); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return 'data:image/png;base64,' + b.toString('base64'); };
  const realFetch = globalThis.fetch; const calls = []; let n = 0;
  globalThis.fetch = (url, opt = {}) => {
    const u = String(url);
    if (!u.includes('/v2/bot/richmenu') && !u.includes('/v2/bot/user/all/richmenu')) return u.includes('line.me') ? Promise.resolve(new Response('{}', { status: 200 })) : realFetch(url, opt);
    calls.push((opt.method || 'GET') + ' ' + u.replace(/^https:\/\/api(-data)?\.line\.me\/v2\/bot/, ''));
    const body = u.endsWith('/richmenu/list') ? { richmenus: [{ richMenuId: 'old-1', name: 'crm-humlai' }, { richMenuId: 'other', name: 'manual' }] } : u.endsWith('/v2/bot/richmenu') ? { richMenuId: 'rm-' + (++n) } : {};
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  process.env.LINE_HUMLAI_TOKEN = 'test-token'; process.env.LIFF_ID = 'test-liff';
  const acts = [{ kind: 'card' }, { kind: 'message', value: 'โปรโมชั่น' }, { kind: 'coupons' }, { kind: 'uri', value: 'https://example.com/menu' }];
  try {
    const info = await call('GET', '/api/admin/richmenus?brand=humlai', undefined, adm);
    assert.equal(info.status, 200); assert.equal(info.data.configured, true); assert.equal(info.data.list.length, 0);
    const wrong = await call('POST', '/api/admin/richmenus', { brand: 'humlai', layout: 'l4', actions: acts, chatBar: 'เมนู', dataUrl: png(1200, 810) }, adm);
    assert.equal(wrong.status, 400); assert.match(wrong.data.message, /2500 × 1686/);
    const badUri = await call('POST', '/api/admin/richmenus', { brand: 'humlai', layout: 'l4', actions: [acts[0], acts[1], acts[2], { kind: 'uri', value: 'http://x.com' }], chatBar: 'เมนู', dataUrl: png(2500, 1686) }, adm);
    assert.equal(badUri.status, 400);
    assert.equal(calls.filter((c) => !c.startsWith('GET ')).length, 0);
    const a = await call('POST', '/api/admin/richmenus', { brand: 'humlai', layout: 'l4', actions: acts, chatBar: 'เมนูร้าน', dataUrl: png(2500, 1686) }, adm);
    assert.equal(a.status, 200, JSON.stringify(a.data)); assert.equal(a.data.is_active, true);
    assert.ok(calls.includes('DELETE /richmenu/old-1') && !calls.includes('DELETE /richmenu/other'));
    // เปลี่ยนแค่ปุ่ม ใช้รูปเดิม
    const b = await call('POST', '/api/admin/richmenus', { brand: 'humlai', layout: 'l4', actions: [acts[0], acts[1], acts[2], { kind: 'history' }], chatBar: 'เมนู', fromId: a.data.id }, adm);
    assert.equal(b.status, 200, JSON.stringify(b.data));
    let list = (await call('GET', '/api/admin/richmenus?brand=humlai', undefined, adm)).data.list;
    assert.deepEqual(list.filter((x) => x.is_active).map((x) => x.id), [b.data.id]);
    const r = await call('POST', '/api/admin/richmenus/' + a.data.id + '/restore', {}, adm);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    list = (await call('GET', '/api/admin/richmenus?brand=humlai', undefined, adm)).data.list;
    assert.equal(list[0].id, a.data.id); assert.equal(list[0].is_active, true); assert.equal(list[0].chat_bar, 'เมนูร้าน');
    assert.equal((await call('POST', '/api/admin/richmenus/' + a.data.id + '/restore', {}, adm)).status, 409);
    const img = await realFetch(base_url() + list[0].image);
    assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal((await call('GET', '/api/admin/richmenus?brand=humlai', undefined, { 'x-dev-staff': 'S005' })).status, 403);
  } finally { globalThis.fetch = realFetch; delete process.env.LINE_HUMLAI_TOKEN; delete process.env.LIFF_ID; }
});

t('ริชเมนู: ดึงเมนูที่ใช้อยู่ใน LINE มาแสดง (ตรงแบบ = เก็บเป็นเมนูปัจจุบัน · ไม่ตรง = แสดงอย่างเดียว)', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const pngBuf = (w, h) => { const b = Buffer.alloc(64); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
  const l4 = { size: { width: 2500, height: 1686 }, chatBarText: 'เมนูหลัก', areas: [
    { bounds: { x: 0, y: 0, width: 1250, height: 1686 }, action: { type: 'uri', uri: 'https://liff.line.me/abc?brand=narai' } },
    { bounds: { x: 1250, y: 0, width: 1250, height: 843 }, action: { type: 'message', text: 'โปรโมชั่น' } },
    { bounds: { x: 1250, y: 843, width: 625, height: 843 }, action: { type: 'uri', uri: 'https://liff.line.me/abc?brand=narai&tab=coupons' } },
    { bounds: { x: 1875, y: 843, width: 625, height: 843 }, action: { type: 'uri', uri: 'https://example.com/x' } }] };
  const one = { size: { width: 2500, height: 843 }, chatBarText: 'เมนู', areas: [{ bounds: { x: 0, y: 0, width: 2500, height: 843 }, action: { type: 'message', label: 'ทั้งหมด', text: 'ทั้งหมด' } }] };
  let live = 'live-1'; const menus = { 'live-1': l4, 'live-2': one }; let contentCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opt) => {
    const u = String(url);
    if (!u.includes('line.me/v2/bot')) return realFetch(url, opt);
    if (u.endsWith('/user/all/richmenu')) return Promise.resolve(live ? new Response(JSON.stringify({ richMenuId: live })) : new Response('{}', { status: 404 }));
    const c = /\/richmenu\/([^/]+)\/content$/.exec(u);
    if (c) { contentCalls++; const m = menus[c[1]]; return Promise.resolve(new Response(pngBuf(m.size.width, m.size.height), { headers: { 'content-type': 'image/png' } })); }
    const m = /\/richmenu\/([^/]+)$/.exec(u);
    return Promise.resolve(new Response(JSON.stringify(menus[m[1]] || {})));
  };
  process.env.LINE_NARAI_TOKEN = 'test-token'; process.env.LIFF_ID = 'test-liff';
  try {
    let r = (await call('GET', '/api/admin/richmenus?brand=narai', undefined, adm)).data;
    assert.equal(r.live, 'synced');
    assert.equal(r.list.length, 1); assert.equal(r.list[0].is_active, true); assert.equal(r.list[0].created_by, 'LINE');
    assert.equal(r.list[0].layout, 'l4'); assert.equal(r.list[0].chat_bar, 'เมนูหลัก');
    assert.deepEqual(r.list[0].actions, [{ kind: 'card' }, { kind: 'message', value: 'โปรโมชั่น' }, { kind: 'coupons' }, { kind: 'uri', value: 'https://example.com/x' }]);
    r = (await call('GET', '/api/admin/richmenus?brand=narai', undefined, adm)).data;    // id เดิม ไม่ดึงซ้ำ
    assert.equal(r.list.length, 1); assert.equal(contentCalls, 1);
    live = 'live-2';
    r = (await call('GET', '/api/admin/richmenus?brand=narai', undefined, adm)).data;
    assert.equal(r.live, 'other'); assert.equal(r.liveView.areas.length, 1); assert.match(r.liveView.image, /^data:image\/png;base64,/);
    live = null;
    r = (await call('GET', '/api/admin/richmenus?brand=narai', undefined, adm)).data;
    assert.equal(r.live, 'none'); assert.equal(r.liveView, null);
  } finally { globalThis.fetch = realFetch; delete process.env.LINE_NARAI_TOKEN; delete process.env.LIFF_ID; }
});

test('รอบส่งคูปอง: ทุกเดือน (วันที่เกินเดือน) · ทุกสัปดาห์ · ครั้งเดียว (เวลาไทย)', async () => {
  const { lastRound, nextRound } = await import('../src/services/rounds.js');
  const at = (s) => new Date(s);
  // 31 ทุกเดือน: ก.พ. 2027 มี 28 วัน → ส่ง 28 ก.พ. 09:00 น. ไทย (02:00Z)
  const m31 = { sched_kind: 'monthly', sched_day: 31, sched_time: '09:00' };
  assert.equal(lastRound(m31, at('2027-03-10T00:00:00Z')).at.toISOString(), '2027-02-28T02:00:00.000Z');
  assert.equal(lastRound(m31, at('2027-03-10T00:00:00Z')).key, '2027-02');
  assert.equal(nextRound(m31, at('2027-03-10T00:00:00Z')).at.toISOString(), '2027-03-31T02:00:00.000Z');
  // วันที่ 1 เวลา 09:00: ก่อนเวลาในวันที่ 1 ยังเป็นรอบเดือนก่อน
  const m1 = { sched_kind: 'monthly', sched_day: 1, sched_time: '09:00' };
  assert.equal(lastRound(m1, at('2026-11-01T01:59:00Z')).key, '2026-10');
  assert.equal(lastRound(m1, at('2026-11-01T02:00:00Z')).key, '2026-11');
  assert.equal(nextRound(m1, at('2026-12-15T00:00:00Z')).at.toISOString(), '2027-01-01T02:00:00.000Z');
  // ทุกวันจันทร์ 18:30 (2026-10-19 เป็นวันจันทร์)
  const w = { sched_kind: 'weekly', sched_day: 1, sched_time: '18:30' };
  assert.equal(lastRound(w, at('2026-10-21T05:00:00Z')).at.toISOString(), '2026-10-19T11:30:00.000Z');
  assert.equal(lastRound(w, at('2026-10-21T05:00:00Z')).key, 'W2026-10-19');
  assert.equal(nextRound(w, at('2026-10-21T05:00:00Z')).at.toISOString(), '2026-10-26T11:30:00.000Z');
  // ครั้งเดียว
  const o = { sched_kind: 'once', sched_date: '2026-12-25', sched_time: '10:00' };
  assert.equal(lastRound(o, at('2026-12-25T02:59:00Z')), null);
  assert.equal(lastRound(o, at('2026-12-25T03:00:00Z')).key, 'once');
  assert.equal(nextRound(o, at('2026-12-26T00:00:00Z')), null);
});

t('ระดับ Diamond + คูปองของขวัญส่งอัตโนมัติตามรอบ (จำกัดคนต่อรอบ · หลายใบต่อคน · ไม่ส่งซ้ำ)', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const rule = (await call('GET', '/api/admin/earn-rules', undefined, adm)).data.find((r) => r.brand_id === 'humlai');
  const put = (tiers) => call('PUT', '/api/admin/earn-rules/humlai', { baht: rule.baht_per_unit, pts: rule.points_per_unit, base: rule.base_amount, rounding: rule.rounding, welcome: rule.welcome_points,
    expiryMonths: rule.expiry_months, backdays: rule.backdate_days, tiers, promo: { on: rule.promo_on, day: rule.promo_day, mult: rule.promo_mult } }, adm);
  assert.equal((await put({ gold: 1, platinum: 2, diamond: 2 })).status, 400);              // Diamond ต้องมากกว่า Platinum
  assert.equal((await put({ gold: 1, platinum: 2, diamond: 3 })).status, 200);
  try {
    const list = (await call('GET', '/api/admin/members?brand=humlai&tier=DIAMOND&size=100', undefined, adm)).data;
    assert.ok(list.total >= 2, 'ต้องมีสมาชิก Diamond อย่างน้อย 2 คน');
    assert.ok(list.rows.every((m) => m.tier === 'DIAMOND' && m.earned >= 3));
    const base = { brand: 'humlai', kind: 'gift', title: 'ของขวัญรายเดือน Diamond', type: 'baht', value: 30, min: 0, validity: 'days', days: 30, useDays: 127, active: true, tiers: ['DIAMOND'] };
    assert.equal((await call('POST', '/api/admin/coupon-templates', { ...base, autoSend: true }, adm)).status, 400);   // ยังไม่เลือกรอบ
    const day = new Date(Date.now() + 7 * 3600e3).getUTCDate();
    const c = await call('POST', '/api/admin/coupon-templates', { ...base, autoSend: true, schedKind: 'monthly', schedDay: day, schedTime: '00:00', roundLimit: 2, roundPick: 'points', perMember: 2 }, adm);
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.equal(c.data.auto_send, true); assert.deepEqual(c.data.audience_tiers, ['DIAMOND']); assert.equal(c.data.sched_time, '00:00');
    // เพิ่งเปิดส่งอัตโนมัติ: รอบวันนี้ 00:00 ผ่านไปแล้ว ไม่ส่งย้อนหลัง
    assert.equal((await mods.worker.giftRounds()).filter((r) => r.templateId === c.data.id).length, 0);
    const pv = await call('POST', '/api/admin/coupon-rounds/preview', { brand: 'humlai', tiers: ['DIAMOND'], schedKind: 'monthly', schedDay: day, schedTime: '00:00', roundLimit: 2, perMember: 2 }, adm);
    assert.equal(pv.data.eligible, list.total); assert.equal(pv.data.members, 2); assert.ok(pv.data.next);
    // จำลองว่าตั้งไว้ก่อนรอบวันนี้
    await mods.db.q("UPDATE coupon_templates SET sched_since = now() - interval '40 days' WHERE id = $1", [c.data.id]);
    const run = (await mods.worker.giftRounds()).find((r) => r.templateId === c.data.id);
    assert.ok(run, 'ต้องส่งรอบนี้');
    assert.equal(run.eligible, list.total); assert.equal(run.members, 2); assert.equal(run.issued, 4);
    assert.equal((await mods.worker.giftRounds()).filter((r) => r.templateId === c.data.id).length, 0);   // รอบเดิมไม่ส่งซ้ำ
    const got = await mods.db.q('SELECT member_id, count(*)::int AS n FROM member_coupons WHERE template_id = $1 GROUP BY member_id', [c.data.id]);
    assert.equal(got.length, 2); assert.ok(got.every((g) => g.n === 2));
    const rounds = (await call('GET', '/api/admin/coupon-templates/' + c.data.id + '/rounds', undefined, adm)).data;
    assert.equal(rounds.length, 1); assert.equal(rounds[0].issued, 4); assert.equal(rounds[0].used, 0);
    const listed = (await call('GET', '/api/admin/coupon-templates?brand=humlai', undefined, adm)).data.find((x) => x.id === c.data.id);
    assert.equal(listed.last_round.issued, 4); assert.ok(listed.next_round);
  } finally { await put({ gold: rule.gold_at, platinum: rule.platinum_at, diamond: null }); }
});

t('เมนูจาก POS + คูปองของฟรี + เงื่อนไขสินค้าในบิล (หน้าร้านและตอนบันทึกบิล)', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const menu = [
    { id: 'M1', name: 'ข้าวมันไก่ต้ม', category: 'chicken', categoryName: 'ข้าวมันไก่', price: 55 },
    { id: 'M2', name: 'ข้าวมันไก่ทอด', category: 'chicken', categoryName: 'ข้าวมันไก่', price: 65 },
    { id: 'M3', name: 'น้ำเก๊กฮวย', category: 'drink', categoryName: 'เครื่องดื่ม', price: 25 },
    { id: 'M4', name: 'ซุปฟักตุ๋น', category: 'side', categoryName: 'ทานเล่น', price: 40 }];
  const sync = await call('POST', '/api/pos/menu', { items: menu }, posHL01);
  assert.equal(sync.status, 200, JSON.stringify(sync.data)); assert.equal(sync.data.count, 4);
  const pm = (await call('GET', '/api/admin/pos-menu?brand=humlai', undefined, adm)).data;
  assert.equal(pm.items.length, 4); assert.ok(pm.syncedAt); assert.deepEqual(pm.categories.map((c) => c.id).sort(), ['chicken', 'drink', 'side']);

  const base = { brand: 'humlai', kind: 'gift', validity: 'days', days: 30, useDays: 127, active: true, min: 0 };
  // ฟรีน้ำเก๊กฮวย เมื่อมีหมวดข้าวมันไก่รวม 2 จาน
  const free = await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ฟรีเก๊กฮวย', type: 'free', freeItems: [{ id: 'M3', name: 'น้ำเก๊กฮวย', price: 25 }],
    condMode: 'any', condItems: [{ type: 'cat', id: 'chicken', name: 'ข้าวมันไก่' }], condQty: 2 }, adm);
  assert.equal(free.status, 200, JSON.stringify(free.data));
  assert.equal(Number(free.data.discount_value), 25); assert.match(free.data.condition_text, /ฟรี น้ำเก๊กฮวย/); assert.match(free.data.condition_text, /หมวดข้าวมันไก่ รวม 2 ชิ้นขึ้นไป/);
  // ลด 20% เฉพาะซุปฟักตุ๋น
  const soup = await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ซุปลด 20%', type: 'pct', value: 20, condMode: 'all', condItems: [{ type: 'item', id: 'M4', name: 'ซุปฟักตุ๋น' }], condScope: 'items' }, adm);
  assert.equal(soup.status, 200, JSON.stringify(soup.data));
  assert.equal((await call('POST', '/api/admin/coupon-templates', { ...base, title: 'x', type: 'baht', value: 10, condMode: 'any', condItems: [] }, adm)).status, 400);

  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=5', undefined, adm)).data.rows[0].id;
  const give = async (tpl) => (await call('POST', '/api/admin/members/' + mem + '/coupons', { templateId: tpl }, adm)).data.couponId;
  const cFree = await give(free.data.id); const cSoup = await give(soup.data.id);
  const wallet = async (items, subtotal) => (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal, ref: 'cart-test', items }, posHL01)).data.coupons;
  const pick = (list, id) => list.find((c) => c.id === String(id));

  // POS เก่าไม่ส่งรายการ → ใช้ไม่ได้ บอกให้อัปเดต
  let w = await wallet(undefined, 200);
  assert.equal(pick(w, cFree).usable, false); assert.match(pick(w, cFree).reason, /อัปเดตเครื่อง POS/);
  // มีข้าวมันไก่จานเดียว + เก๊กฮวย → ยังไม่ครบ 2 จาน
  w = await wallet([{ name: 'ข้าวมันไก่ทอด', price: 65, qty: 1 }, { name: 'น้ำเก๊กฮวย', price: 25, qty: 1 }], 90);
  assert.equal(pick(w, cFree).usable, false); assert.match(pick(w, cFree).reason, /อย่างน้อย 2 ชิ้น/);
  // ข้าวมันไก่ 2 จาน (ชื่อเว้นวรรคต่างกันก็จับคู่ได้) แต่ไม่มีเก๊กฮวย
  w = await wallet([{ name: ' ข้าวมันไก่ทอด ', price: 65, qty: 1 }, { name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }], 120);
  assert.equal(pick(w, cFree).usable, false); assert.match(pick(w, cFree).reason, /น้ำเก๊กฮวย/);
  assert.equal(pick(w, cSoup).usable, false); assert.match(pick(w, cSoup).reason, /ซุปฟักตุ๋น/);
  const cart = [{ name: 'ข้าวมันไก่ทอด', price: 65, qty: 1 }, { name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'น้ำเก๊กฮวย', price: 25, qty: 2 }, { menuId: 'M4', name: 'ซุป (ถ้วยใหญ่)', price: 40, qty: 1 }];
  w = await wallet(cart, 210);
  assert.equal(pick(w, cFree).usable, true); assert.equal(pick(w, cFree).discount, 25);
  assert.equal(pick(w, cSoup).usable, true); assert.equal(pick(w, cSoup).discount, 8);            // 20% ของซุป 40 บาท ไม่ใช่ทั้งบิล
  const rs = await call('POST', '/api/pos/coupons/reserve', { memberId: mem, couponId: cFree, ref: 'cart-test', subtotal: 210, items: cart }, posHL01);
  assert.equal(rs.status, 200, JSON.stringify(rs.data)); assert.equal(rs.data.coupon.discount, 25);
  // บันทึกบิลแบบให้ CRM คิดส่วนลดเอง (ไม่ส่ง couponDiscount) · id ในบิลเป็นลำดับแถว ใช้ชื่อจับคู่
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'CART-1', memberId: mem, couponIds: [cFree], couponRef: 'cart-test',
    items: cart.map((i, n) => ({ id: String(n + 1), name: i.name, price: i.price, qty: i.qty })) }, posHL01);
  assert.equal(sale.status, 200, JSON.stringify(sale.data)); assert.equal(Number(sale.data.discount), 25);
  // เมนูที่หายไปจากรายการล่าสุดถูกปิด
  await call('POST', '/api/pos/menu', { items: menu.slice(0, 3) }, posHL01);
  assert.equal((await call('GET', '/api/admin/pos-menu?brand=humlai', undefined, adm)).data.items.length, 3);
});

t('ของฟรีหลายรายการ: ฟรี 1 ชิ้น · ฟรีรวม N ชิ้น (ถูกสุดก่อน) · ฟรีทุกเมนูในรายการ · ต้องมีครบ', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const free = [{ id: 'M3', name: 'น้ำเก๊กฮวย', price: 25 }, { id: 'M4', name: 'ซุปฟักตุ๋น', price: 40 }, { id: 'M2', name: 'ข้าวมันไก่ทอด', price: 65 }];
  const base = { brand: 'humlai', kind: 'gift', validity: 'days', days: 30, useDays: 127, active: true, min: 0, type: 'free', freeItems: free };
  const mk = async (title, extra) => { const r = await call('POST', '/api/admin/coupon-templates', { ...base, title, ...extra }, adm); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const one = await mk('ฟรี1', { freeMode: 'one' });
  const q2 = await mk('ฟรี2', { freeMode: 'qty', freeQty: 2 });
  const q3 = await mk('ฟรี3', { freeMode: 'qty', freeQty: 3 });
  const all = await mk('ฟรีหมด', { freeMode: 'all' });
  const need = await mk('ฟรีครบ', { freeMode: 'all', freeNeedAll: true });
  assert.equal(Number(q3.discount_value), 195); assert.equal(Number(all.discount_value), 130);
  assert.match(q2.condition_text, /รวม 2 ชิ้น/); assert.match(need.condition_text, /ต้องมีครบทุกอย่าง/);
  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=5', undefined, adm)).data.rows[1].id;
  const ids = {};
  for (const tp of [one, q2, q3, all, need]) ids[tp.title] = (await call('POST', '/api/admin/members/' + mem + '/coupons', { templateId: tp.id }, adm)).data.couponId;
  const cart = [{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'น้ำเก๊กฮวย', price: 25, qty: 2 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 1 }];
  const w = (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: 145, ref: 'free-modes', items: cart }, posHL01)).data.coupons;
  const c = (t) => w.find((x) => x.id === String(ids[t]));
  assert.equal(c('ฟรี1').discount, 25);
  assert.equal(c('ฟรี2').discount, 50);                        // เก๊กฮวย 2 แก้ว
  assert.equal(c('ฟรี3').discount, 90);                        // เก๊กฮวย 2 + ซุป 1
  assert.equal(c('ฟรีหมด').discount, 65);                      // เก๊กฮวย 1 + ซุป 1 (ไม่มีข้าวมันไก่ทอด ข้ามไป)
  assert.equal(c('ฟรีครบ').usable, false); assert.match(c('ฟรีครบ').reason, /ข้าวมันไก่ทอด/);
  const w2 = (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: 210, ref: 'free-modes', items: [...cart, { name: 'ข้าวมันไก่ทอด', price: 65, qty: 1 }] }, posHL01)).data.coupons;
  assert.equal(w2.find((x) => x.id === String(ids['ฟรีครบ'])).discount, 130);
});

t('แลกแต้มที่หน้าร้าน: บอกก่อนว่าของรางวัลใช้กับบิลนี้ได้ไหม · แลกแล้วจองคูปองกับบิลทันที', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const rw = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ลด 40 เมื่อครบ 300', cat: 'discount', type: 'baht', cost: 1, value: 40, min: 300 }, adm);
  assert.equal(rw.status, 200, JSON.stringify(rw.data));
  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=5', undefined, adm)).data.rows.find((m) => m.points > 0).id;
  const wallet = async (subtotal) => (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal, ref: 'rw-bill', items: [{ name: 'ข้าวมันไก่ทอด', price: subtotal, qty: 1 }] }, posHL01)).data.rewards.find((r) => r.id === rw.data.id);
  let r = await wallet(150);
  assert.equal(r.affordable, true); assert.equal(r.fits, false); assert.match(r.reason, /ขั้นต่ำ 300/);
  const fail = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: rw.data.id, ref: 'rw-bill', subtotal: 150 }, posHL01);
  assert.equal(fail.status, 400);
  assert.equal((await wallet(150)).affordable, true);                       // แลกไม่สำเร็จ แต้มไม่ถูกตัด
  r = await wallet(320);
  assert.equal(r.fits, true); assert.equal(r.discount, 40);
  const ok = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: rw.data.id, ref: 'rw-bill', subtotal: 320, items: [{ name: 'ข้าวมันไก่ทอด', price: 320, qty: 1 }] }, posHL01);
  assert.equal(ok.status, 200, JSON.stringify(ok.data)); assert.equal(ok.data.coupon.discount, 40);
});

t('หลายคูปองในบิลเดียว: ชิ้นในบิลใช้ได้กับคูปองใบเดียว · ใบที่บิลเปลี่ยนจนใช้ไม่ได้ถูกปล่อย · ของรางวัลมูลค่า 0 แลกได้', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const base = { brand: 'humlai', kind: 'gift', validity: 'days', days: 30, useDays: 127, active: true, min: 0 };
  const soup = (await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ฟรีซุป', type: 'free', freeItems: [{ id: 'M4', name: 'ซุปฟักตุ๋น', price: 40 }] }, adm)).data;
  const ten = (await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ลด 10 บาท', type: 'baht', value: 10 }, adm)).data;
  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=10', undefined, adm)).data.rows[2].id;
  const give = async (tpl) => (await call('POST', '/api/admin/members/' + mem + '/coupons', { templateId: tpl }, adm)).data.couponId;
  const s1 = await give(soup.id); const s2 = await give(soup.id); const t1 = await give(ten.id);
  const ref = 'multi-1';
  const one = [{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 1 }];
  const two = [{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 2 }];
  const wallet = async (items, subtotal) => (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal, ref, items }, posHL01)).data;
  const reserve = (id, items, subtotal) => call('POST', '/api/pos/coupons/reserve', { memberId: mem, couponId: id, ref, subtotal, items }, posHL01);
  assert.equal((await reserve(s1, one, 95)).data.coupon.discount, 40);
  let w = await wallet(one, 95);
  assert.deepEqual(w.applied.map((x) => x.id), [String(s1)]); assert.equal(w.appliedTotal, 40);
  const other = w.coupons.find((c) => c.id === String(s2));
  assert.equal(other.usable, false); assert.match(other.reason, /ถูกใช้กับคูปองอื่นแล้ว/);
  assert.equal((await reserve(s2, one, 95)).status, 400);
  assert.equal(w.coupons.find((c) => c.id === String(t1)).discount, 10);           // คูปองลดเงินใช้เพิ่มได้ คิดจากยอดที่เหลือ
  // ซุป 2 ถ้วย → ใช้คูปองฟรีซุปได้ 2 ใบ + ลด 10
  assert.equal((await reserve(s2, two, 135)).data.coupon.discount, 40);
  assert.equal((await reserve(t1, two, 135)).data.coupon.discount, 10);
  w = await wallet(two, 135);
  assert.deepEqual(w.applied.map((x) => x.id), [String(s1), String(s2), String(t1)]); assert.equal(w.appliedTotal, 90);
  // ลดซุปเหลือถ้วยเดียว → ใบที่สองถูกปล่อย
  w = await wallet(one, 95);
  assert.deepEqual(w.applied.map((x) => x.id), [String(s1), String(t1)]); assert.equal(w.dropped.length, 1); assert.equal(w.dropped[0].id, String(s2));
  // บันทึกบิลให้ CRM คิดเอง: ซุป 2 ถ้วย ใช้ 3 ใบ
  await reserve(s2, two, 135);
  const sale = await call('POST', '/api/pos/transactions', { posBillId: 'MULTI-1', memberId: mem, couponIds: [s1, s2, t1], couponRef: ref,
    items: two.map((i, n) => ({ id: String(n + 1), ...i })) }, posHL01);
  assert.equal(sale.status, 200, JSON.stringify(sale.data)); assert.equal(Number(sale.data.discount), 90);
  // ของรางวัลมูลค่า 0 (ของที่ระลึก): แลกได้ ไม่ลดเงิน
  const gift = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ถุงผ้า', cat: 'side', cost: 1, value: 0 }, adm);
  assert.equal(gift.status, 200, JSON.stringify(gift.data));
  const r = (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: 95, ref: 'multi-2', items: one }, posHL01)).data.rewards.find((x) => x.id === gift.data.id);
  assert.equal(r.fits, true, JSON.stringify(r)); assert.equal(r.discount, 0); assert.equal(r.voucher, true);
  const red = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: gift.data.id, ref: 'multi-2', subtotal: 95, items: one }, posHL01);
  assert.equal(red.status, 200, JSON.stringify(red.data)); assert.equal(red.data.coupon.discount, 0);
});

t('ของรางวัลแบบทั่วไป: เลือกของฟรีจากเมนู POS + เงื่อนไขสินค้า เหมือนคูปอง', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const rw = await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'แลกฟรีเก๊กฮวยหรือซุป', cat: 'drink', cost: 1, kind: 'general',
    freeItems: [{ id: 'M3', name: 'น้ำเก๊กฮวย', price: 25 }, { id: 'M4', name: 'ซุปฟักตุ๋น', price: 40 }], freeMode: 'one' }, adm);
  assert.equal(rw.status, 200, JSON.stringify(rw.data));
  let list = (await call('GET', '/api/admin/rewards', undefined, adm)).data.find((x) => x.id === rw.data.id);
  assert.equal(list.free_items.length, 2); assert.equal(Number(list.discount_value), 40);
  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=10', undefined, adm)).data.rows.find((m) => m.points > 0).id;
  const r = async (items, subtotal) => (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal, ref: 'rw-items', items }, posHL01)).data.rewards.find((x) => x.id === rw.data.id);
  let x = await r([{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }], 55);
  assert.equal(x.fits, false); assert.match(x.reason, /น้ำเก๊กฮวย หรือ ซุปฟักตุ๋น/);
  x = await r([{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 1 }], 95);
  assert.equal(x.fits, true); assert.equal(x.discount, 40);
  // แก้เป็นฟรีทุกเมนู + ต้องมีข้าวมันไก่ 2 จาน → สร้างแม่แบบใหม่
  const old = list.coupon_template_id;
  const up = await call('PATCH', '/api/admin/rewards/' + rw.data.id, { freeMode: 'all', condMode: 'any', condItems: [{ type: 'item', id: 'M1', name: 'ข้าวมันไก่ต้ม' }], condQty: 2 }, adm);
  assert.equal(up.status, 200, JSON.stringify(up.data)); assert.notEqual(up.data.coupon_template_id, old);
  x = await r([{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 1 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 1 }, { name: 'น้ำเก๊กฮวย', price: 25, qty: 1 }], 120);
  assert.equal(x.fits, false); assert.match(x.reason, /รวมอย่างน้อย 2 ชิ้น/);
  x = await r([{ name: 'ข้าวมันไก่ต้ม', price: 55, qty: 2 }, { name: 'ซุปฟักตุ๋น', price: 40, qty: 1 }, { name: 'น้ำเก๊กฮวย', price: 25, qty: 1 }], 175);
  assert.equal(x.fits, true); assert.equal(x.discount, 65);
  // แก้แค่ชื่อเล่น ๆ ไม่เปลี่ยนกฎ → ใช้แม่แบบเดิม (แต่ชื่อเปลี่ยนก็สร้างใหม่ตามเดิม) · ปิดแลกไม่สร้างแม่แบบใหม่
  const off = await call('PATCH', '/api/admin/rewards/' + rw.data.id, { active: false }, adm);
  assert.equal(off.data.coupon_template_id, up.data.coupon_template_id);
});

t('ยกเลิกการแลกแต้ม: คืนแต้มเข้าก้อนเดิม (วันหมดอายุเดิม) · ก้อนที่หมดอายุไม่คืน · คืนสต็อกและสิทธิ์แลก', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const rw = (await call('POST', '/api/admin/rewards', { brand: 'humlai', name: 'ถุงทดสอบยกเลิก', cat: 'side', cost: 30, value: 0, stock: 5, limitCount: 1, limitPeriod: 'day' }, adm)).data;
  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=20', undefined, adm)).data.rows.find((m) => m.points >= 60).id;
  const lotsOf = () => mods.db.q("SELECT id, remaining, expires_at FROM point_lots WHERE member_id = $1 AND brand_id = 'humlai' ORDER BY id", [mem]);
  const before = await lotsOf();
  const bal0 = (await call('GET', '/api/admin/members/' + mem + '?brand=humlai', undefined, adm)).data.wallets.humlai.balance;
  const red = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: rw.id, ref: 'cancel-1', subtotal: 100, items: [{ name: 'ข้าวมันไก่ต้ม', price: 100, qty: 1 }] }, posHL01);
  assert.equal(red.status, 200, JSON.stringify(red.data));
  const cid = red.data.coupon.id;
  // แลกได้วันละครั้ง · สต็อกลด
  let w = (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: 100, ref: 'cancel-1', items: [] }, posHL01)).data;
  assert.equal(w.rewards.find((r) => r.id === rw.id).why !== null, true);
  const ap = w.applied.find((x) => x.id === String(cid));
  assert.deepEqual(ap.cancel, { cost: 30, restore: 30, lost: 0 });
  // ยกเลิกที่ POS: คืน 30 แต้ม เข้าก้อนเดิม วันหมดอายุเดิม
  const can = await call('POST', '/api/pos/coupons/cancel-redeem', { memberId: mem, couponId: cid }, posHL01);
  assert.equal(can.status, 200, JSON.stringify(can.data)); assert.equal(can.data.restored, 30); assert.equal(can.data.balance, bal0);
  const after = await lotsOf();
  assert.deepEqual(after.map((l) => [l.id, l.remaining, String(l.expires_at)]), before.map((l) => [l.id, l.remaining, String(l.expires_at)]));
  w = (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: 100, ref: 'cancel-1', items: [] }, posHL01)).data;
  assert.equal(w.applied.length, 0);
  const again = w.rewards.find((r) => r.id === rw.id); assert.equal(again.why, null);            // สิทธิ์แลกวันละครั้งกลับมา
  assert.equal((await call('GET', '/api/admin/rewards', undefined, adm)).data.find((r) => r.id === rw.id).stock, 5);
  assert.equal((await call('POST', '/api/pos/coupons/cancel-redeem', { memberId: mem, couponId: cid }, posHL01)).status, 409);   // ยกเลิกซ้ำไม่ได้
  // แลกอีกครั้ง แล้วทำให้ก้อนแรกที่ถูกใช้หมดอายุ → คืนเฉพาะส่วนที่ยังไม่หมดอายุ (ยกเลิกจากหลังบ้าน)
  const red2 = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: rw.id, ref: 'cancel-2', subtotal: 100, items: [] }, posHL01);
  assert.equal(red2.status, 200, JSON.stringify(red2.data));
  const uses = await mods.db.q('SELECT u.lot_id, u.points FROM point_lot_uses u JOIN member_coupons c ON c.source_ref = u.ledger_id::text WHERE c.id = $1 ORDER BY u.lot_id', [red2.data.coupon.id]);
  assert.equal(uses.reduce((a, u) => a + u.points, 0), 30);
  await mods.db.q("UPDATE point_lots SET expires_at = now() - interval '1 day' WHERE id = $1", [uses[0].lot_id]);
  const det = (await call('GET', '/api/admin/members/' + mem + '?brand=humlai', undefined, adm)).data.coupons.find((c) => c.id === String(red2.data.coupon.id));
  assert.equal(det.cancel.restore, 30 - uses[0].points); assert.equal(det.cancel.lost, uses[0].points);
  const can2 = await call('POST', '/api/admin/members/' + mem + '/coupons/' + red2.data.coupon.id + '/cancel', {}, adm);
  assert.equal(can2.status, 200, JSON.stringify(can2.data)); assert.equal(can2.data.restored, 30 - uses[0].points); assert.equal(can2.data.lost, uses[0].points);
  // เลยวันที่แลกแล้วยกเลิกไม่ได้
  const red3 = await call('POST', '/api/pos/redeem', { memberId: mem, rewardId: rw.id, ref: 'cancel-3', subtotal: 100, items: [] }, posHL01);
  assert.equal(red3.status, 200, JSON.stringify(red3.data));
  await mods.db.q("UPDATE point_ledger SET created_at = now() - interval '1 day' WHERE id = (SELECT source_ref::bigint FROM member_coupons WHERE id = $1)", [red3.data.coupon.id]);
  const late = await call('POST', '/api/pos/coupons/cancel-redeem', { memberId: mem, couponId: red3.data.coupon.id }, posHL01);
  assert.equal(late.status, 400); assert.equal(late.data.error, 'cancel_closed');
  // คูปองที่ไม่ได้มาจากการแลก ยกเลิกไม่ได้
  const gift = (await call('POST', '/api/admin/coupon-templates', { brand: 'humlai', kind: 'gift', title: 'ของขวัญยกเลิกไม่ได้', type: 'baht', value: 5, validity: 'days', days: 30, useDays: 127, active: true }, adm)).data;
  const gid = (await call('POST', '/api/admin/members/' + mem + '/coupons', { templateId: gift.id }, adm)).data.couponId;
  assert.equal((await call('POST', '/api/pos/coupons/cancel-redeem', { memberId: mem, couponId: gid }, posHL01)).status, 400);
});

t('Voucher: กระดาษ (พิมพ์/ยิงรหัส ไม่ผูกสมาชิก) · ในบัตร LINE (สแกน QR เท่านั้น) · จองกับบิล · ตัดตอนบันทึกบิล · ไม่ใช่ส่วนลด', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const v = await call('POST', '/api/admin/coupon-templates', { brand: 'humlai', kind: 'voucher', title: 'Voucher 100 บาท', value: 100, validity: 'days', days: 30, useDays: 127, maxIssue: 5 }, adm);
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.badge_big, '฿100');
  // ออกเป็นชุด · จำกัดจำนวน
  assert.equal((await call('POST', '/api/admin/coupon-templates/' + v.data.id + '/vouchers', { count: 6 }, adm)).status, 409);
  const batch = await call('POST', '/api/admin/coupon-templates/' + v.data.id + '/vouchers', { count: 3 }, adm);
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.equal(batch.data.count, 3);
  const [p1, p2, p3] = batch.data.vouchers;
  assert.match(p1.code, /^VC-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  // ตรวจ + จอง: พิมพ์ตัวเล็ก/ไม่มีขีดก็ได้ · บิลอื่นใช้ใบเดียวกันไม่ได้ระหว่างจอง
  const chk = (code, ref) => call('POST', '/api/pos/vouchers/check', { code, ref }, posHL01);
  const c1 = await chk(p1.code.replace(/-/g, '').toLowerCase(), 'vbill-1');
  assert.equal(c1.status, 200, JSON.stringify(c1.data));
  assert.equal(c1.data.voucher.value, 100); assert.equal(c1.data.voucher.memberId, null);
  assert.equal((await chk(p1.code, 'vbill-2')).data.error, 'voucher_reserved');
  assert.equal((await chk('VC-0000-0000', 'vbill-1')).status, 404);
  // ยกเลิกใบหาย → ใช้ไม่ได้
  assert.equal((await call('POST', '/api/admin/vouchers/' + p3.id + '/void', {}, adm)).status, 200);
  assert.equal((await chk(p3.code, 'vbill-1')).data.error, 'voucher_unusable');
  // ปล่อยแล้วบิลอื่นใช้ได้
  await call('POST', '/api/pos/vouchers/release', { voucherId: c1.data.voucher.id, ref: 'vbill-1' }, posHL01);
  assert.equal((await chk(p1.code, 'vbill-2')).status, 200);
  assert.equal((await chk(p2.code, 'vbill-2')).status, 200);
  // บันทึกบิล 150 บาท จ่าย Voucher 2 ใบ (200) · เกินไม่ทอน · ไม่ใช่ส่วนลด (แต้ม/ยอดไม่ลด) · บิลไม่ใช่สมาชิกก็ใช้ได้
  const bill = await call('POST', '/api/pos/transactions', { posBillId: 'VBILL-1', items: [{ name: 'ข้าวมันไก่', price: 150, qty: 1 }], paidTotal: 150,
    vouchers: [{ id: p1.id, amount: 100 }, { id: p2.id, amount: 50 }], voucherRef: 'vbill-2' }, posHL01);
  assert.equal(bill.status, 200, JSON.stringify(bill.data));
  assert.deepEqual(bill.data.vouchers.sort(), [p1.id, p2.id].sort());
  assert.equal(Number(bill.data.discount), 0);
  const tx = await mods.db.one("SELECT voucher_total FROM sales_transactions WHERE pos_bill_id = 'VBILL-1'");
  assert.equal(Number(tx.voucher_total), 150);
  assert.equal((await chk(p1.code, 'vbill-3')).data.error, 'voucher_used');
  const list = (await call('GET', '/api/admin/coupon-templates/' + v.data.id + '/vouchers', undefined, adm)).data.vouchers;
  const u1 = list.find((x) => x.id === p1.id);
  assert.equal(u1.status, 'used'); assert.equal(u1.pos_bill_id, 'VBILL-1'); assert.equal(u1.used_amount, 100);
  assert.equal(list.find((x) => x.id === p3.id).status, 'void');
  // คืนเงินทั้งบิล → Voucher กลับมาใช้ได้
  await call('POST', '/api/pos/refunds', { posBillId: 'VBILL-1' }, posHL01);
  assert.equal((await chk(p1.code, 'vbill-4')).status, 200);
  await call('POST', '/api/pos/vouchers/release', { voucherId: p1.id, ref: 'vbill-4' }, posHL01);

  // Voucher ในบัตรสมาชิก: พิมพ์รหัสไม่ได้ ต้องสแกน QR จากบัตร (ใช้ได้ครั้งเดียว) · ช่องสมาชิกใช้เป็นคูปองส่วนลดไม่ได้
  const u = { 'x-dev-line-user': 'Uvoucher0000000000000000000000001' };
  await call('POST', '/api/dev/line-event', { brand: 'humlai', type: 'follow', lineUserId: 'Uvoucher0000000000000000000000001' });
  await mods.db.q("UPDATE brands SET require_follow = false WHERE id = 'humlai'");
  const rg = await call('POST', '/api/liff/register', { brand: 'humlai', name: 'สมาชิก Voucher', phone: '0861239876', privacy: true }, u);
  assert.equal(rg.status, 200, JSON.stringify(rg.data));
  const mid = (await call('GET', '/api/liff/me', undefined, u)).data.member.id;
  const g = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: v.data.id }, adm);
  assert.equal(g.status, 200, JSON.stringify(g.data));
  const mine = (await call('GET', '/api/liff/coupons?brand=humlai', undefined, u)).data.find((x) => x.id === g.data.couponId);
  assert.equal(mine.kind, 'voucher');
  assert.equal((await chk(g.data.code, 'vbill-5')).data.error, 'voucher_scan_required');
  const qr = async () => (await call('GET', '/api/liff/coupons/' + g.data.couponId + '/qr', undefined, u)).data.token;
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: await qr() }, posHL01)).data.error, 'is_voucher');
  const w = await call('POST', '/api/pos/members/wallet', { memberId: mid, subtotal: 300 }, posHL01);
  assert.ok(!w.data.coupons.some((x) => x.id === g.data.couponId));
  const tok = await qr();
  const c5 = await chk(tok, 'vbill-5');
  assert.equal(c5.status, 200, JSON.stringify(c5.data));
  assert.equal(c5.data.voucher.memberId, mid); assert.equal(c5.data.voucher.memberName, 'สมาชิก Voucher');
  assert.equal((await chk(tok, 'vbill-5')).status, 409);           // QR เดิมสแกนซ้ำไม่ได้
  // ใช้เป็นคูปองส่วนลดในบิลไม่ได้
  assert.equal((await call('POST', '/api/pos/transactions', { posBillId: 'VBILL-X', memberId: mid, items: [{ name: 'ข้าว', price: 300, qty: 1 }], couponIds: [g.data.couponId] }, posHL01)).data.error, 'is_voucher');
  const b2 = await call('POST', '/api/pos/transactions', { posBillId: 'VBILL-2', items: [{ name: 'ข้าว', price: 300, qty: 1 }], paidTotal: 300, vouchers: [{ id: g.data.couponId, amount: 100 }], voucherRef: 'vbill-5' }, posHL01);
  assert.deepEqual(b2.data.vouchers, [g.data.couponId]);
  // หลังบ้านเปลี่ยนประเภทหลังแจกแล้วไม่ได้
  assert.equal((await call('PATCH', '/api/admin/coupon-templates/' + v.data.id, { brand: 'humlai', kind: 'general', title: 'x', type: 'baht', value: 10, useDays: 127 }, adm)).data.error, 'kind_locked');
});

t('กุญแจ POS: ออกจากหลังบ้าน (แสดงครั้งเดียว) → whoami บอกสาขา → ยกเลิกแล้วใช้ไม่ได้ · เฉพาะผู้มีสิทธิ์หน้าสาขา', async () => {
  const adm = { 'x-dev-staff': 'admin' };                    // ผู้ดูแลระบบ (S001 ถูกปิดใช้ในทดสอบก่อนหน้า)
  const mkt = { 'x-dev-staff': 'S002' };
  assert.equal((await call('POST', '/api/admin/branches/HL02/pos-keys', {}, mkt)).status, 403);
  assert.equal((await call('POST', '/api/admin/branches/NOPE/pos-keys', {}, adm)).status, 404);
  const issued = await call('POST', '/api/admin/branches/HL02/pos-keys', {}, adm);
  assert.equal(issued.status, 200, JSON.stringify(issued.data));
  const key = issued.data.key;
  assert.match(key, /^crm_/);
  assert.equal(issued.data.terminal.key_tail, key.slice(-4));
  const list = await call('GET', '/api/admin/branches/HL02/pos-keys', undefined, adm);
  assert.ok(list.data.some((x) => x.id === issued.data.terminal.id));
  assert.ok(list.data.every((x) => !('api_key_hash' in x)));
  const br = (await call('GET', '/api/admin/branches', undefined, adm)).data.find((b) => b.id === 'HL02');
  assert.ok(br.pos_keys >= 1);
  const who = await call('POST', '/api/pos/whoami', {}, { 'x-api-key': key });
  assert.equal(who.status, 200, JSON.stringify(who.data));
  assert.equal(who.data.branchId, 'HL02');
  assert.equal(who.data.brandId, 'humlai');
  assert.equal((await call('POST', '/api/pos/whoami', {}, { 'x-api-key': 'crm_wrong' })).status, 401);
  assert.equal((await call('DELETE', '/api/admin/branches/HL01/pos-keys/' + issued.data.terminal.id, undefined, adm)).status, 404);
  assert.equal((await call('DELETE', '/api/admin/branches/HL02/pos-keys/' + issued.data.terminal.id, undefined, adm)).status, 200);
  assert.equal((await call('POST', '/api/pos/whoami', {}, { 'x-api-key': key })).status, 401);
  const audit = await mods.db.one("SELECT count(*)::int AS n FROM audit_logs WHERE action IN ('issue_pos_key','revoke_pos_key') AND entity_id = 'HL02'");
  assert.equal(audit.n, 2);
});

// ---------- ชั้นแปลง API แบบ LOGA (/api/loga/...) ----------
const form = async (path, params, headers = {}) => {
  const res = await fetch(base + '/api/loga/' + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(params).toString() });
  assert.equal(res.status, 200);
  return lg(await res.json());
};
// คำตอบแบบ LOGA = {code, msg, data} · ในเทสต์รวม data ขึ้นมาชั้นเดียวให้อ่านง่าย (point.now เป็นข้อความตาม LOGA → แปลงเป็นตัวเลข)
const lg = (r) => {
  const d = { code: r.code, msg: r.msg, ...(r.data && !Array.isArray(r.data) ? r.data : {}) };
  if (d.point && typeof d.point.now === 'string') d.point = { ...d.point, now: Number(d.point.now) };
  return d;
};
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

t('LOGA: สร้างบัญชีจากหลังบ้าน → main/login (MD5 + uuid) → token ใช้ได้กับ uuid เดิมเท่านั้น', async () => {
  const adm = { 'x-dev-staff': 'admin' };
  assert.equal((await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'pos1' }, { 'x-dev-staff': 'S002' })).status, 403);
  const made = await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'POS1', name: 'เครื่องหน้าร้าน', position: 'manager' }, adm);
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.passwordMd5, md5(made.data.password));
  assert.equal((await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'pos1' }, adm)).status, 409);
  await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'cashier1' }, adm).then((r) => { globalThis.__logaCashier = r.data.password; });
  // ชื่อผู้ใช้เป็นอีเมลได้ (แอป POS ตั้งค่าเริ่มต้นเป็นอีเมล) · ตัวพิมพ์ใหญ่ได้ (เก็บเป็นตัวเล็ก)
  const mail = await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'Shop.CRM+pos@Gmail.com', position: 'cashier' }, adm);
  assert.equal(mail.status, 200, JSON.stringify(mail.data)); assert.equal(mail.data.account.id, 'shop.crm+pos@gmail.com');
  const ml = await form('main/login', { user: 'Shop.CRM+pos@Gmail.com', pass: md5(mail.data.password), uuid: 'm-1' });
  assert.equal(ml.code, 200, JSON.stringify(ml)); assert.equal(ml.position, 'S');
  assert.equal((await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'bad user!' }, adm)).status, 400);
  // ตั้งรหัสผ่านเองได้ (ตอนสร้างและตอนตั้งรหัสใหม่) · สั้นเกิน / เหมือน MD5 / เหมือนชื่อผู้ใช้ ไม่ได้
  const own = await call('POST', '/api/admin/branches/HL01/loga-accounts', { user: 'own-pass', password: 'MyShop2026!' }, adm);
  assert.equal(own.status, 200, JSON.stringify(own.data)); assert.equal(own.data.password, 'MyShop2026!');
  assert.equal((await form('main/login', { user: 'own-pass', pass: md5('MyShop2026!'), uuid: 'o-1' })).code, 200);
  for (const pw of ['short1', md5('x'), 'own-pass1'.slice(0, 8), 'has space1']) {
    assert.equal((await call('POST', '/api/admin/branches/HL01/loga-accounts/own-pass/password', { password: pw }, adm)).status, 400, pw);
  }
  const rs = await call('POST', '/api/admin/branches/HL01/loga-accounts/own-pass/password', { password: 'NewPass-99' }, adm);
  assert.equal(rs.status, 200); assert.equal(rs.data.password, 'NewPass-99');
  assert.equal((await form('main/login', { user: 'own-pass', pass: 'MyShop2026!', uuid: 'o-1' })).code, 401);
  assert.equal((await form('main/login', { user: 'own-pass', pass: 'NewPass-99', uuid: 'o-1' })).code, 200);
  assert.equal((await call('POST', '/api/admin/branches/HL01/loga-accounts/own-pass/password', {}, adm)).data.password.length, 12);
  const fail = await form('main/login', { user: 'pos1', pass: md5('wrong'), uuid: 'dev-1' });
  assert.equal(fail.code, 401);
  const ok = await form('main/login', { user: 'pos1', pass: md5(made.data.password), uuid: 'dev-1' });
  assert.equal(ok.code, 200, JSON.stringify(ok));
  assert.match(ok.mid, /^\d+$/); assert.equal(ok.store_id, 'HL01'); assert.equal(ok.position, 'M'); assert.equal(ok.name, 'เครื่องหน้าร้าน');
  globalThis.__loga = { token: ok.token, uuid: 'dev-1' };
  // token ไม่หมดอายุแบบ LOGA (ยกเลิกได้ด้วยการปิดบัญชีหรือเปลี่ยนรหัสผ่าน)
  assert.equal(JSON.parse(Buffer.from(ok.token.split('.')[0], 'base64url').toString()).exp, undefined); assert.equal(ok.expires_in, undefined);
  // รหัสผ่านตรง ๆ ก็เข้าได้ (แปลงเป็น MD5 ให้) · JSON ก็ได้
  const json = await (await fetch(base + '/api/loga/main/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'pos1', pass: made.data.password, uuid: 'x' }) })).json();
  assert.equal(json.code, 200);
  assert.equal((await form('main/get_customer_info', { cuid: '0812345678', token: ok.token, uuid: 'other-device' })).code, 401);
  assert.equal((await form('main/get_customer_info', { cuid: '0812345678', token: 'bad', uuid: 'dev-1' })).code, 401);
});

t('LOGA: get_customer_info ด้วยเบอร์/เลขสมาชิก ได้ฟิลด์ตาม LOGA · card_id ของแบรนด์อื่นใช้ไม่ได้', async () => {
  const L = globalThis.__loga;
  const a = await form('main/get_customer_info', { cuid: '0812345678', card_id: 'humlai', ...L });
  assert.equal(a.code, 200, JSON.stringify(a));
  assert.equal(a.member_id, 'MB-0012845'); assert.equal(a.uid, '12845');
  // โครงสร้างเดียวกับคำตอบจริงของ LOGA (บัตร 6285): ข้อมูลลูกค้าอยู่ใน user_info · credits เป็น array · คูปองแยกประเภท
  for (const k of ['card', 'user', 'point', 'card_type', 'user_info', 'credits', 'available_coupon', 'available_coupon_type', 'level', 'level_text', 'remark', 'special_profile', 'tags']) assert.ok(k in a, k);
  for (const k of ['uid', 'name', 'mail', 'fname', 'lname', 'address', 'birthday', 'gender', 'social', 'tel_ctcode', 'tel_local', 'gender_abb', 'tel', 'level_id', 'level']) assert.ok(k in a.user_info, 'user_info.' + k);
  assert.equal(a.card_type, 'online'); assert.deepEqual(a.credits, []); assert.equal(a.user.uid, '12845'); assert.equal(a.user_info.uid, '12845');
  assert.equal(typeof a.card.accum_spending, 'number'); assert.equal(typeof a.card.visit, 'number'); assert.equal(a.card.level_id, a.level);
  assert.deepEqual(Object.keys(a.available_coupon_type), ['G', 'B', 'W', 'T', 'P', 'R']);
  assert.equal(a.available_coupon, Object.values(a.available_coupon_type).reduce((n, x) => n + x.count, 0));
  assert.deepEqual(a.point.history, []);                            // ประวัติแต้มเฉพาะเมื่อส่ง point_history=true (แบบ LOGA)
  assert.ok((await form('main/get_customer_info', { cuid: '12845', point_history: 'true', ...L })).point.history.length > 0);
  // รูปแบบ LOGA จริง: {"code":200,"msg":"ok","data":{"card":{"uid":...}}} · ตัวเลขเป็นข้อความ · เวลาเป็นวินาที
  const raw = await (await fetch(base + '/api/main/get_customer_info?cuid=12845&token=' + L.token + '&uuid=' + L.uuid)).json();
  assert.equal(raw.msg, 'ok'); assert.equal(raw.data.card.uid, '12845'); assert.equal(raw.data.card.status, 'A'); assert.equal(raw.data.card.mid, (await import('../src/routes/loga.js')).logaMid('humlai'));
  for (const k of ['ss_id', 'card_id', 'uid', 'created', 'create_by', 'updated', 'expired', 'status', 'mid', 'pcard_no']) assert.ok(k in raw.data.card, 'card.' + k);
  assert.match(raw.data.card.created, /^\d{10}$/); assert.equal(typeof raw.data.point.now, 'string'); assert.equal(typeof raw.data.level, 'string');
  // ทุกช่องใน card ที่ LOGA เป็นตัวเลข ต้องเป็นตัวเลขในรูปข้อความ (แอป POS แปลงเป็นตัวเลข · "humlai" แปลงไม่ได้ = จอว่าง)
  for (const k of ['ss_id', 'card_id', 'uid', 'created', 'create_by', 'updated', 'expired', 'mid', 'level']) assert.match(raw.data.card[k], /^\d+$/, 'card.' + k + '=' + raw.data.card[k]);
  // card_id ที่ POS ตั้งไว้ตอนใช้ LOGA (เช่น 6285) ส่งกลับไปตามเดิม
  const c6285 = await (await fetch(base + '/api/main/get_customer_info?card_id=6285&cuid=12845&token=' + L.token + '&uuid=' + L.uuid)).json();
  assert.equal(c6285.code, 200); assert.equal(c6285.data.card.card_id, '6285'); assert.equal(c6285.data.card.mid, raw.data.card.mid);
  assert.equal(raw.uid, undefined);
  assert.ok('now' in a.point && 'expiring' in a.point);
  assert.match(a.user_info.tel, /^\+66\*\*\*\d{4}$/); assert.equal(a.user_info.tel_ctcode, '+66');   // เบอร์ปิดบางหลัก
  const b = await form('main/get_customer_info', { cuid: '12845', ...L });
  assert.equal(b.member_id, 'MB-0012845');
  assert.equal((await form('main/get_customer_info', { cuid: '0800000001', ...L })).code, 404);
  assert.equal((await form('main/get_customer_info', { cuid: '0812345678', card_id: 'NR', ...L })).code, 400);
  // GET + Bearer ก็ได้
  const g = lg(await (await fetch(base + '/api/loga/main/get_customer_info?cuid=MB-0012845&uuid=dev-1', { headers: { authorization: 'Bearer ' + L.token } })).json());
  assert.equal(g.member_id, 'MB-0012845');
  // X-Api-Key ของเครื่อง POS ใช้แทน token ได้
  assert.equal((await form('main/get_customer_info', { cuid: 'MB-0012845' }, posHL01)).member_id, 'MB-0012845');
});

t('LOGA: add_customer_point กันเลขอ้างอิงซ้ำ · แทนที่ได้ · บิลที่ POS ส่งแล้วไม่ได้แต้มซ้ำ · use_customer_point ตัด/แทนที่/แต้มไม่พอ', async () => {
  const L = globalThis.__loga;
  const bal = async () => (await form('main/get_customer_info', { cuid: 'MB-0012845', ...L })).point.now;
  const b0 = await bal();
  const add = await form('points/add_customer_point', { cuid: 'MB-0012845', point: 30, cost: 300, reference: 'LG-1', remark: 'ทดสอบ', ...L });
  assert.equal(add.code, 200, JSON.stringify(add));
  assert.equal(add.point_added, 30); assert.equal(add.point.now, b0 + 30);
  const dup = await form('points/add_customer_point', { cuid: 'MB-0012845', point: 30, reference: 'LG-1', ...L });
  assert.equal(dup.code, 409); assert.equal(dup.duplicate, 1);
  const rep = await form('points/add_customer_point', { cuid: 'MB-0012845', point: 10, cost: 100, reference: 'LG-1', replace_duplicate: 1, ...L });
  assert.equal(rep.code, 200, JSON.stringify(rep));
  assert.equal(rep.point.now, b0 + 10);
  const bill = await mods.db.one("SELECT total, points_earned FROM sales_transactions WHERE branch_id = 'HL01' AND pos_bill_id = 'LG-1'");
  assert.equal(Number(bill.total), 100); assert.equal(bill.points_earned, 10);
  // POS ส่งบิลเดียวกันเข้ามาทีหลัง → ซ้ำ ไม่ได้แต้ม
  const pos = await call('POST', '/api/pos/transactions', { posBillId: 'LG-1', memberId: 'MB-0012845', items: [{ id: 'h1', name: 'x', price: 100, qty: 1 }] }, posHL01);
  assert.equal(pos.data.duplicate, true);
  // บิลจาก POS ก่อน → LOGA เพิ่มแต้มเลขเดียวกันไม่ได้
  await call('POST', '/api/pos/transactions', { posBillId: 'LG-2', memberId: 'MB-0012845', items: [{ id: 'h1', name: 'x', price: 100, qty: 1 }] }, posHL01);
  const b1 = await bal();
  assert.equal((await form('points/add_customer_point', { cuid: 'MB-0012845', point: 5, reference: 'LG-2', replace_duplicate: 1, ...L })).code, 409);
  // ไม่ส่ง point → คิดจาก cost ตามกฎแต้ม
  const rule = await mods.db.one("SELECT * FROM earn_rules WHERE brand_id = 'humlai' AND effective_to IS NULL");
  const byCost = await form('points/add_customer_point', { cuid: 'MB-0012845', cost: 250, reference: 'LG-3', ...L });
  assert.equal(byCost.point_added, Math.floor(250 / Number(rule.baht_per_unit)) * rule.points_per_unit);
  const b2 = b1 + byCost.point_added;
  assert.equal(await bal(), b2);

  const use = await form('points/use_customer_point', { cuid: 'MB-0012845', point: 7, reference: 'U-1', remark: 'แลกของที่ร้าน', ...L });
  assert.equal(use.code, 200, JSON.stringify(use)); assert.equal(use.point.now, b2 - 7);
  assert.equal((await form('points/use_customer_point', { cuid: 'MB-0012845', point: 7, reference: 'U-1', ...L })).code, 409);
  const use2 = await form('points/use_customer_point', { cuid: 'MB-0012845', point: 3, reference: 'U-1', replace_duplicate: 'true', ...L });
  assert.equal(use2.code, 200, JSON.stringify(use2)); assert.equal(use2.point.now, b2 - 3);
  assert.equal((await form('points/use_customer_point', { cuid: 'MB-0012845', point: 999999, ...L })).code, 409);
  // ตรวจเลขอ้างอิงที่ใช้แล้ว
  const chk = await form('activities/check_ref_code', { ref_code: 'LG-1', ...L });
  assert.equal(chk.type, 'reference'); assert.equal(chk.valid, 0); assert.equal(chk.amount, 10);
  // ประวัติและบันทึกการกระทำ
  const info = await form('main/get_customer_info', { cuid: 'MB-0012845', ...L });
  assert.ok(info.history.some((h) => h.amount === -3));
  assert.ok((await mods.db.one("SELECT count(*)::int AS n FROM audit_logs WHERE action IN ('loga_add_point','loga_use_point')")).n >= 5);
});

t('LOGA: แลกรางวัลด้วย pp_id · กิจกรรม · ตรวจรหัสคูปอง/โค้ด', async () => {
  const L = globalThis.__loga;
  const list = await form('activities/get_activity_detail', L);
  assert.equal(list.code, 200, JSON.stringify(list));
  const rw = list.activities.find((a) => a.type === 'reward' && a.status === 'open' && (a.remaining === null || a.remaining > 0));
  assert.ok(rw);
  assert.equal((await form('activities/get_activity_detail', { activity_id: rw.activity_id, ...L })).activity.name, rw.name);
  await form('points/add_customer_point', { cuid: 'MB-0012845', point: rw.point, reference: 'FOR-RW', ...L });
  const before = (await form('main/get_customer_info', { cuid: 'MB-0012845', ...L })).point.now;
  assert.equal((await form('points/use_customer_point', { cuid: 'MB-0012845', pp_id: rw.pp_id, point: rw.point + 1, ...L })).code, 400);
  const red = await form('points/use_customer_point', { cuid: 'MB-0012845', pp_id: rw.pp_id, reference: 'RW-1', ...L });
  assert.equal(red.code, 200, JSON.stringify(red));
  assert.equal(red.point.now, before - rw.point);
  assert.equal((await form('points/use_customer_point', { cuid: 'MB-0012845', pp_id: rw.pp_id, reference: 'RW-1', ...L })).code, 409);
  // คูปองจากการแลกถูกใช้ที่ร้านทันที ไม่ค้างในบัตร
  const c = await form('activities/check_ref_code', { ref_code: red.coupon_code, ...L });
  assert.equal(c.type, 'coupon'); assert.equal(c.status, 'used'); assert.equal(c.used_store_id, 'HL01'); assert.equal(c.valid, 0);
  const promo = await form('activities/check_ref_code', { ref_code: 'newmenu', ...L });
  assert.equal(promo.type, 'promo_code');
  assert.equal((await form('activities/check_ref_code', { ref_code: 'NOPE-123', ...L })).status, 'not_found');
});

t('LOGA: set_customer_profile ตั้งระดับขั้นต่ำ (เฉพาะ manager) → ระดับใน POS/LIFF/หลังบ้านเปลี่ยนตาม · 1 = กลับไปคิดตามแต้ม', async () => {
  const L = globalThis.__loga;
  const cashier = await form('main/login', { user: 'cashier1', pass: md5(globalThis.__logaCashier), uuid: 'c-1' });
  assert.equal(cashier.position, 'S');
  assert.equal((await form('main/set_customer_profile', { cuid: '0899999999', level: 3, token: cashier.token, uuid: 'c-1' })).code, 403);
  const cur = await form('main/get_customer_info', { cuid: '0899999999', ...L });
  assert.equal(cur.level_text, 'Silver');
  const up = await form('main/set_customer_profile', { cuid: '0899999999', level: 'PLATINUM', mail: 'A@Example.com', gender: 'หญิง', birthday: '15/08/2533', ...L });
  assert.equal(up.code, 200, JSON.stringify(up));
  assert.equal(up.level_text, 'Platinum'); assert.equal(up.level_fixed, '3');
  assert.equal(up.user_info.mail, 'a@example.com'); assert.equal(up.user_info.gender, 'female'); assert.equal(up.user_info.gender_abb, 'F');
  assert.deepEqual(up.user_info.birthday, { month: '8', day: '15', year: '1990' });
  assert.equal((await call('GET', '/api/liff/me', undefined, asUser)).data.wallets.humlai.tier.name, 'PLATINUM');
  const adm = { 'x-dev-staff': 'admin' };
  const rows = (await call('GET', '/api/admin/members?brand=humlai&tier=PLATINUM&size=100', undefined, adm)).data.rows;
  assert.ok(rows.some((m) => m.phone.endsWith('9999')));
  assert.equal((await form('main/set_customer_profile', { cuid: '0899999999', level: 'VIP', ...L })).code, 400);
  const back = await form('main/set_customer_profile', { cuid: '0899999999', level: 1, ...L });
  assert.equal(back.level_text, 'Silver'); assert.equal(back.level_fixed, '0');
  assert.equal((await form('main/set_customer_profile', { cuid: '0899999999', ...L })).code, 400);
});

t('LOGA: ใช้ /api/<คำสั่ง> ตรง ๆ ได้ · ที่อยู่หลักบอกรายการ endpoint · / ซ้ำใน URL ใช้ได้', async () => {
  for (const u of ['/api', '/api/', '/api/loga', '/api/loga/']) {
    const r = await (await fetch(base + u)).json();
    assert.equal(r.code, 200); assert.ok(r.data.endpoints.includes('/api/main/login'));
  }
  for (const u of ['/api/main/login', '/api//main/login', '/api/loga//main/login']) {
    const r = await (await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'user=x' })).json();
    assert.equal(r.code, 400, u);
  }
  // บัญชีเดียวกัน ใช้ที่อยู่ใหม่ได้ทั้งชุด
  const L = globalThis.__loga;
  const info = lg(await (await fetch(base + '/api/main/get_customer_info', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cuid: 'MB-0012845', ...L }).toString() })).json());
  assert.equal(info.member_id, 'MB-0012845');
  assert.equal((await (await fetch(base + '/api/activities/get_activity_detail?token=' + L.token + '&uuid=' + L.uuid)).json()).code, 200);
  assert.equal((await fetch(base + '/api/pos//whoami')).status, 404);
});

t('ย้ายสมาชิกจาก LOGA (CSV): อ่านหัวตารางไทย · สร้างใหม่/เติมของเดิม · ย้ายแต้มไม่นับระดับ · รันซ้ำไม่ได้แต้มซ้ำ', async () => {
  const imp = await import('../scripts/import-loga.js');
  const csv = '﻿รหัสสมาชิก,ชื่อ,นามสกุล,เบอร์โทร,แต้มคงเหลือ,วันเกิด,อีเมล,เพศ,ระดับ\r\n' +
    'L001,สมใจ,ทดสอบ,081-555-0001,"1,200",15/08/2533,SJ@Example.com,หญิง,Gold\r\n' +
    'L002,"มานะ, จริงใจ",,66815550002,0,,,ชาย,Silver\r\n' +
    'L003,ซ้ำ,,0815550001,5,,,,\r\n' +
    'L004,ไม่มีเบอร์,,,10,,,,\r\n' +
    'L005,ลูกค้าเดิม,,0812345678,40,32/13/2533,,,\r\n';
  const [header, ...rows] = imp.parseCsv(csv);
  const cols = imp.mapHeader(header);
  for (const f of ['uid', 'fname', 'lname', 'phone', 'points', 'birthday', 'email', 'gender', 'level']) assert.ok(f in cols, f);
  const recs = imp.readRows(rows, cols);
  assert.equal(recs[0].phone, '0815550001'); assert.equal(recs[0].points, 1200); assert.equal(recs[0].birthday, '1990-08-15');
  assert.equal(recs[0].name, 'สมใจ ทดสอบ'); assert.equal(recs[0].email, 'sj@example.com'); assert.equal(recs[0].level, 'GOLD');
  assert.equal(recs[1].phone, '0815550002'); assert.equal(recs[1].name, 'มานะ, จริงใจ'); assert.equal(recs[1].level, null);
  assert.match(recs[2].skip, /ซ้ำ/); assert.match(recs[3].skip, /ไม่มีเบอร์/);
  assert.equal(recs[4].birthday, null); assert.ok(recs[4].warn.length);

  const db = mods.db;
  const old = await db.one("SELECT id FROM members WHERE phone = '0812345678'");
  const bal = async (id) => (await db.one("SELECT balance FROM wallets WHERE member_id = $1 AND brand_id = 'humlai'", [id]))?.balance ?? 0;
  const oldBal = await bal(old.id);
  const tierBefore = (await call('GET', '/api/liff/me', undefined, asUser)).data;
  const sum = await db.tx((x) => imp.importRows(x, recs, { brandId: 'humlai', branchId: 'HL01', keepLevel: true }));
  assert.equal(sum.created, 2); assert.equal(sum.existing, 1); assert.equal(sum.skipped, 2); assert.equal(sum.points, 1240); assert.equal(sum.levels, 1);
  const a = await db.one("SELECT * FROM members WHERE phone = '0815550001'");
  assert.equal(a.full_name, 'สมใจ ทดสอบ'); assert.equal(a.gender, 'female'); assert.equal(a.home_branch_id, 'HL01'); assert.equal(a.privacy_version, 'loga-import');
  assert.equal(await bal(a.id), 1200);
  assert.equal(await bal(old.id), oldBal + 40);
  // ไม่ได้แต้ม/คูปองต้อนรับ · แต้มที่ย้ายไม่นับเป็นแต้มสะสม 12 เดือน · ระดับจาก --keep-level
  assert.equal((await db.one("SELECT count(*)::int AS n FROM member_coupons WHERE member_id = $1", [a.id])).n, 0);
  const w = (await (await import('../src/services/core.js')).walletsOf(db, a.id)).humlai;
  assert.equal(w.earned12m, 0); assert.equal(w.tier.name, 'GOLD');
  // รันซ้ำ: ไม่สร้างซ้ำ ไม่ได้แต้มซ้ำ
  const again = await db.tx((x) => imp.importRows(x, imp.readRows(rows, cols), { brandId: 'humlai', branchId: 'HL01', keepLevel: false }));
  assert.equal(again.created, 0); assert.equal(again.existing, 3); assert.equal(again.points, 0); assert.equal(again.already, 2);
  assert.equal(await bal(a.id), 1200);
  // หา get_customer_info แบบ LOGA ได้ด้วยเบอร์เดิม
  assert.equal(lg(await (await fetch(base + '/api/main/get_customer_info?cuid=0815550001', { headers: posHL01 })).json()).point.now, 1200);
  assert.ok(tierBefore);
});

t('ย้ายสมาชิกจากไฟล์ส่งออกระบบอื่น: ข้ามหัวข้อไฟล์ · วันที่ 2024/11/08 · อีเมลปลอม · แถวเสียรูป · ผูก LINE (--link-line)', async () => {
  const imp = await import('../scripts/import-loga.js');
  const U = (c) => 'U' + c.repeat(32);
  const csv = '\ufeff"Member information (exported: 2026/12/16 13:18)"\r\n' +
    'UserID,Username,Email,"First name","Last name","LINE name","LINE User ID",Tel,Birthday,Gender,Branch,Remark,"Subscribed Date",Level,"Current Points"\r\n' +
    `9001,U9001,U9001@noemail.longdo.com,ใจดี,มีสุข,jaidee,${U('a')},+66815559001,1998/01/14,ผู้หญิง,,,2024/11/08,0,17\r\n` +
    `9002,U9002,real@mail.com,,,แค่ชื่อไลน์,${U('b')},+66815559002,,-,,,2025/01/02,0,0\r\n` +
    `9003,U9003,x@noemail.longdo.com,"เสีย"รูป",,y,${U('c')},+66815559003,,-,,,2025/01/02,0\r\n` +
    `9004,U9004,x@noemail.longdo.com,ติดลบ,,z,${U('d')},+66815559004,,ผู้ชาย,,,2025/01/02,0,-5\r\n`;
  const parsed = imp.splitHeader(imp.parseCsv(csv));
  assert.equal(parsed.headerLine, 2);
  const cols = imp.mapHeader(parsed.header);
  for (const f of ['uid', 'fname', 'lname', 'linename', 'line', 'phone', 'points', 'birthday', 'email', 'gender', 'created']) assert.ok(f in cols, f);
  const recs = imp.readRows(parsed.rows, cols, { headerLine: parsed.headerLine, width: parsed.header.length });
  assert.equal(recs[0].line, 3); assert.equal(recs[0].phone, '0815559001'); assert.equal(recs[0].name, 'ใจดี มีสุข');
  assert.equal(recs[0].birthday, '1998-01-14'); assert.equal(recs[0].created, '2024-11-08'); assert.equal(recs[0].email, null);
  assert.equal(recs[0].gender, 'female'); assert.equal(recs[0].lineId, U('a'));
  assert.equal(recs[1].name, 'แค่ชื่อไลน์'); assert.equal(recs[1].gender, null); assert.equal(recs[1].email, 'real@mail.com');
  assert.match(recs[2].skip, /เสียรูป/); assert.match(recs[3].skip, /แต้ม/);

  const db = mods.db;
  const sum = await db.tx((x) => imp.importRows(x, recs, { brandId: 'narai', linkLine: true }));
  assert.equal(sum.created, 2); assert.equal(sum.skipped, 2); assert.equal(sum.points, 17); assert.equal(sum.lines, 2);
  const a = await db.one("SELECT * FROM members WHERE phone = '0815559001'");
  assert.equal(a.joined_brand_id, 'narai'); assert.equal(a.home_branch_id, 'NR01');
  assert.equal((await db.one('SELECT member_id FROM member_line_identities WHERE line_user_id = $1', [U('a')])).member_id, a.id);
  // LINE ID ที่ผูกแล้วไม่ถูกย้ายไปคนอื่นเมื่อรันซ้ำ
  const again = await db.tx((x) => imp.importRows(x, imp.readRows(parsed.rows, cols, { headerLine: 2, width: parsed.header.length }), { brandId: 'narai', linkLine: true }));
  assert.equal(again.created, 0); assert.equal(again.points, 0); assert.equal(again.lines, 0);
});

t('LOGA: ใช้กุญแจ POS เป็น token ได้เลย (ไม่ต้อง login/uuid) · สิทธิ์ cashier · ยกเลิกกุญแจแล้วใช้ไม่ได้', async () => {
  const adm = { 'x-dev-staff': 'admin' };
  const k = await call('POST', '/api/admin/branches/HL01/pos-keys', { kind: 'pos' }, adm);
  assert.equal(k.status, 200, JSON.stringify(k.data));
  const key = k.data.key;
  assert.ok(key);
  const g = lg(await (await fetch(base + '/api/main/get_customer_info?cuid=MB-0012845&token=' + encodeURIComponent(key))).json());
  assert.equal(g.code, 200, JSON.stringify(g)); assert.equal(g.member_id, 'MB-0012845');
  const b = await (await fetch(base + '/api/activities/get_activity_detail', { headers: { authorization: 'Bearer ' + key } })).json();
  assert.equal(b.code, 200);
  // กุญแจ = สิทธิ์ cashier: แก้ระดับไม่ได้
  assert.equal((await form('main/set_customer_profile', { cuid: 'MB-0012845', level: 3, token: key })).code, 403);
  // เพิ่มแต้มบันทึกเป็นของสาขา HL01
  const add = await form('points/add_customer_point', { cuid: 'MB-0012845', point: 1, reference: 'KEY-1', token: key });
  assert.equal(add.code, 200, JSON.stringify(add));
  assert.equal((await mods.db.one('SELECT branch_id FROM point_ledger WHERE id = $1', [Number(add.transaction_id)])).branch_id, 'HL01');
  // ยกเลิกกุญแจแล้วใช้ไม่ได้
  const tid = k.data.terminal.id;
  assert.equal((await call('DELETE', '/api/admin/branches/HL01/pos-keys/' + encodeURIComponent(tid), undefined, adm)).status, 200);
  assert.equal((await form('main/get_customer_info', { cuid: 'MB-0012845', token: key })).code, 401);
});

t('LOG API: บันทึกคำขอจากระบบภายนอก · รู้ว่าเครื่องไหน · ไม่เก็บกุญแจ/รหัสผ่าน · เบอร์เหลือ 4 ตัวท้าย · ไม่บันทึกหลังบ้าน', async () => {
  const adm = { 'x-dev-staff': 'admin' };
  await new Promise((r) => setTimeout(r, 150));                     // LOG ของเทสต์ก่อนหน้าบันทึกแบบไม่รอ ให้เสร็จก่อนล้าง
  await mods.db.q('DELETE FROM api_request_logs');
  await (await fetch(base + '/api/main/get_customer_info?cuid=0812345678', { headers: posHL01 })).json();
  await form('main/login', { user: 'nobody', pass: 'secret-pass-123', uuid: 'pos-1' });
  await fetch(base + '/api/coupon/get_customer_coupons?token=abcdefgh9999');
  await call('GET', '/api/admin/audit-logs', undefined, adm);
  await new Promise((r) => setTimeout(r, 100));                     // บันทึกแบบไม่รอ
  const res = await call('GET', '/api/admin/api-logs', undefined, adm);
  assert.equal(res.status, 200);
  const rows = res.data;
  assert.equal(rows.length, 3, JSON.stringify(rows.map((x) => x.path)));
  const [coupon, login, info] = rows;
  assert.equal(info.path, '/api/main/get_customer_info'); assert.equal(info.status, 200); assert.equal(info.branch_id, 'HL01');
  assert.equal(info.params.cuid, '***5678'); assert.equal(info.key_tail, '…-key');
  assert.equal(login.status, 401); assert.equal(login.params.pass, '***'); assert.equal(login.params.user, 'nobody');
  assert.equal(coupon.status, 404); assert.equal(coupon.params.token, '…9999');
  assert.ok(!JSON.stringify(rows).includes('secret-pass-123') && !JSON.stringify(rows).includes('pos-hl01-demo-key') && !JSON.stringify(rows).includes('abcdefgh9999'));
  // token จาก main/login → หน้า LOG บอกชื่อบัญชี (ไม่ใช่ "กุญแจไม่รู้จัก") และไม่เก็บ token เต็ม
  await mods.db.q('DELETE FROM api_request_logs');
  const L = globalThis.__loga;
  await form('main/get_customer_info', { cuid: '12845', ...L });
  await new Promise((r) => setTimeout(r, 100));
  const [byAcc] = (await call('GET', '/api/admin/api-logs', undefined, adm)).data;
  assert.equal(byAcc.loga_user, 'pos1'); assert.equal(byAcc.params._account, 'pos1'); assert.ok(!JSON.stringify(byAcc).includes(L.token));
  const errs = await call('GET', '/api/admin/api-logs?errors=1&q=coupon', undefined, adm);
  assert.equal(errs.data.length, 0);
});

t('เมนูหลายราคา: POS ซิงก์ราคา (ปกติ/พิเศษ) · คูปองเลือกได้ว่านับเฉพาะราคาไหน · จับคู่จากชื่อราคา ตัวเลือกในบรรทัด หรือยอดราคา', async () => {
  const adm = { 'x-dev-staff': 'S002' };
  const menu = [
    { id: 'P1', name: 'ข้าวมันไก่สิงคโปร์', category: 'chicken', categoryName: 'ข้าวมันไก่', price: 60, prices: [{ name: 'ปกติ', price: 60 }, { name: 'พิเศษ', price: 80 }, { name: 'พิเศษ', price: 99 }, { name: 'Grab', price: 75 }] },
    { id: 'P2', name: 'น้ำเก๊กฮวย', category: 'drink', categoryName: 'เครื่องดื่ม', price: 25 }];
  assert.equal((await call('POST', '/api/pos/menu', { items: menu }, posHL01)).status, 200);
  const pm = (await call('GET', '/api/admin/pos-menu?brand=humlai', undefined, adm)).data;
  assert.deepEqual(pm.items.find((x) => x.id === 'P1').prices, [{ name: 'ปกติ', price: 60 }, { name: 'พิเศษ', price: 80 }, { name: 'Grab', price: 75 }]);   // ชื่อซ้ำเก็บอันแรก
  assert.deepEqual(pm.items.find((x) => x.id === 'P2').prices, []);

  const base = { brand: 'humlai', kind: 'gift', validity: 'days', days: 30, useDays: 127, active: true, min: 0 };
  // ฟรีเก๊กฮวย เมื่อมีข้าวมันไก่สิงคโปร์ "พิเศษ" ในบิล · ของฟรีจำกัดราคาไม่ได้กับหมวด
  const t1 = await call('POST', '/api/admin/coupon-templates', { ...base, title: 'สั่งพิเศษรับเก๊กฮวย', type: 'free', freeItems: [{ id: 'P2', name: 'น้ำเก๊กฮวย', price: 25 }],
    condMode: 'any', condItems: [{ type: 'item', id: 'P1', name: 'ข้าวมันไก่สิงคโปร์', prices: ['พิเศษ', ' พิเศษ ', ''] }, { type: 'cat', id: 'drink', name: 'เครื่องดื่ม', prices: ['x'] }] }, adm);
  assert.equal(t1.status, 200, JSON.stringify(t1.data));
  const saved = (await mods.db.one('SELECT cond_items FROM coupon_templates WHERE id = $1', [t1.data.id])).cond_items;
  assert.deepEqual(saved.map((x) => x.prices), [['พิเศษ'], undefined]);
  assert.match(t1.data.condition_text, /ต้องมี ข้าวมันไก่สิงคโปร์ \(พิเศษ\) หรือ หมวดเครื่องดื่ม/);
  // ฟรีข้าวมันไก่สิงคโปร์ เฉพาะราคาปกติ
  const t2 = await call('POST', '/api/admin/coupon-templates', { ...base, title: 'ฟรีจานปกติ', type: 'free', freeItems: [{ id: 'P1', name: 'ข้าวมันไก่สิงคโปร์', price: 60, prices: ['ปกติ'] }] }, adm);
  assert.equal(t2.status, 200, JSON.stringify(t2.data));
  assert.match(t2.data.condition_text, /ฟรี ข้าวมันไก่สิงคโปร์ \(ปกติ\) 1 ชิ้น/);

  const mem = (await call('GET', '/api/admin/members?brand=humlai&size=5', undefined, adm)).data.rows[0].id;
  const give = async (tpl) => (await call('POST', '/api/admin/members/' + mem + '/coupons', { templateId: tpl }, adm)).data.couponId;
  const c1 = await give(t1.data.id); const c2 = await give(t2.data.id);
  const wallet = async (items) => (await call('POST', '/api/pos/members/wallet', { memberId: mem, subtotal: items.reduce((a, i) => a + i.price * i.qty, 0), ref: 'price-test', items }, posHL01)).data.coupons;
  const pick = (list, id) => list.find((c) => c.id === String(id));
  const soda = { name: 'น้ำเก๊กฮวย', price: 25, qty: 1 };
  // ชื่อราคาที่ POS ส่งมาตรง
  let w = await wallet([{ name: 'ข้าวมันไก่สิงคโปร์', price: 80, qty: 1, priceName: 'พิเศษ' }]);
  assert.equal(pick(w, c1).usable, false);                 // ไม่มีเก๊กฮวย (ไม่ใช่เพราะราคา)
  w = await wallet([{ name: 'ข้าวมันไก่สิงคโปร์', price: 60, qty: 1, priceName: 'ปกติ' }, soda]);
  assert.equal(pick(w, c1).usable, false); assert.match(pick(w, c1).reason, /ข้าวมันไก่สิงคโปร์ \(พิเศษ\)/);
  assert.equal(pick(w, c2).usable, true); assert.equal(pick(w, c2).discount, 60);
  // ไม่ส่งชื่อราคา: หาจากตัวเลือกในบรรทัด (ราคารวมท็อปปิ้งแล้วก็ได้)
  w = await wallet([{ name: 'ข้าวมันไก่สิงคโปร์', price: 95, qty: 1, options: 'พิเศษ, เพิ่มไข่' }, { name: 'อื่น', price: 10, qty: 1 }]);
  assert.equal(pick(w, c2).usable, false);
  // ไม่ส่งทั้งชื่อราคาและตัวเลือก: ราคาในบิลตรงกับราคาเดียว → รู้ว่าเป็นราคานั้น · ไม่ตรงราคาไหน = ไม่นับ (เมนูที่จำกัดราคา)
  w = await wallet([{ name: 'ข้าวมันไก่สิงคโปร์', price: 80, qty: 1 }, soda]);
  assert.equal(pick(w, c1).usable, true); assert.equal(pick(w, c1).discount, 25);
  w = await wallet([{ name: 'ข้าวมันไก่สิงคโปร์', price: 85, qty: 1 }, { name: 'อื่น', price: 10, qty: 1 }]);
  assert.equal(pick(w, c2).usable, false);
  // ตอนบันทึกบิลก็ตรวจแบบเดียวกัน
  const bad = await call('POST', '/api/pos/transactions', { posBillId: 'PR-1', memberId: mem, items: [{ name: 'ข้าวมันไก่สิงคโปร์', price: 80, qty: 1, priceName: 'พิเศษ' }], couponIds: [c2] }, posHL01);
  assert.equal(bad.data.error, 'coupon_items');
  const ok = await call('POST', '/api/pos/transactions', { posBillId: 'PR-2', memberId: mem, items: [{ name: 'ข้าวมันไก่สิงคโปร์', price: 80, qty: 1, priceName: 'พิเศษ' }, { name: 'ข้าวมันไก่สิงคโปร์', price: 60, qty: 1, priceName: 'ปกติ' }], couponIds: [c2] }, posHL01);
  assert.equal(ok.status, 200, JSON.stringify(ok.data)); assert.equal(ok.data.discount, 60);
});

t('หลังบ้าน: QR บัตรสมาชิก → POS สแกนได้ · บันทึกประวัติตอนเปิด · ไม่มีสมาชิก/ไม่ล็อกอินได้ error', async () => {
  const me = await call('GET', '/api/liff/me', undefined, asUser);
  const mid = me.data.member.id;
  const r = await call('GET', '/api/admin/members/' + mid + '/qr?open=1', undefined, { 'x-dev-staff': 'S002' });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.match(r.data.token, /^c1:\d+:\d+:[\w-]{10}$/); assert.ok(r.data.expiresIn > 0 && r.data.expiresIn <= 60);
  const who = await call('POST', '/api/pos/members/resolve', { qrToken: r.data.token }, posHL01);
  assert.equal(who.status, 200); assert.equal(who.data.member.id, mid);
  // QR แบบ LOGA: POS ที่เคยต่อ LOGA ตัดด้วย : แล้วเอาช่องที่ 2 เป็น cuid · หรือส่งทั้งข้อความมาก็ได้ · POS ของ CRM ส่งเป็น query ก็ได้
  const uid = r.data.token.split(':')[1];
  assert.equal('MB-' + uid.padStart(7, '0'), mid);
  const L = globalThis.__loga;
  const byUid = await form('main/get_customer_info', { cuid: uid, ...L });
  assert.equal(byUid.code, 200, JSON.stringify(byUid)); assert.equal(byUid.member_id, mid); assert.equal(byUid.card.uid, uid);
  assert.equal((await form('main/get_customer_info', { cuid: r.data.token, ...L })).member_id, mid);
  assert.equal((await form('main/get_customer_info', { cuid: r.data.token.slice(0, -2) + 'zz', ...L })).code, 400);
  assert.equal((await call('POST', '/api/pos/members/resolve', { query: r.data.token }, posHL01)).data.member.id, mid);
  // QR แบบเดิม (QR.) ที่เปิดค้างไว้ก่อนอัปเดตยังใช้ได้ · ช่วงเวลาเก่าเกินไม่ได้
  const { hmac } = await import('../src/util.js');
  const w = Math.floor(Date.now() / 60000);
  const legacy = 'QR.' + mid.slice(3) + '.' + w + '.' + hmac('qr:' + mid + ':' + w).slice(0, 10);
  assert.equal((await call('POST', '/api/pos/members/resolve', { qrToken: legacy }, posHL01)).data.member.id, mid);
  const old = 'c1:' + uid + ':' + (w - 5) + ':' + hmac('qr:' + mid + ':' + (w - 5)).slice(0, 10);
  assert.equal((await call('POST', '/api/pos/members/resolve', { qrToken: old }, posHL01)).status, 410);
  const { one: dbOne } = await import('../src/db.js');
  assert.ok(await dbOne("SELECT 1 FROM audit_logs WHERE action = 'view_member_qr' AND entity_id = $1 AND actor_id = 'S002'", [mid]));
  assert.equal((await call('GET', '/api/admin/members/MB-9999999/qr', undefined, { 'x-dev-staff': 'S002' })).status, 404);
  assert.equal((await call('GET', '/api/admin/members/' + mid + '/qr')).status, 401);
});

t('หลังบ้าน: QR คูปองแบบ LOGA (cp:…) → จำเลขบัตรจาก POS · check_ref_code อ่านได้ · POS สแกนได้ครั้งเดียว', async () => {
  const adm = { 'x-dev-staff': 'S002' }; const L = globalThis.__loga; const mid = 'MB-0012845';
  const tpl = await mods.db.one("SELECT id FROM coupon_templates WHERE (brand_id = 'humlai' OR brand_id IS NULL) AND kind <> 'voucher' AND is_active ORDER BY id LIMIT 1");
  const give = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: tpl.id }, adm);
  assert.equal(give.status, 200, JSON.stringify(give.data));
  // POS แบบ LOGA ส่ง card_id 6285 มา → จำไว้ที่แบรนด์
  assert.equal((await form('main/get_customer_info', { cuid: '12845', card_id: '6285', ...L })).code, 200);
  const r = await call('GET', '/api/admin/members/' + mid + '/coupons/' + give.data.couponId + '/qr?brand=humlai&open=1', undefined, adm);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const parts = r.data.token.split(':');
  assert.equal(parts.length, 6); assert.equal(parts[0], 'cp'); assert.equal(parts[1], '12845'); assert.equal(parts[3], '6285'); assert.equal(parts[4], String(tpl.id)); assert.equal(parts[5], give.data.couponId);   // ช่อง 5 = รหัสใน POS (ยังไม่ตั้ง = รหัสแม่แบบ)
  assert.ok(await mods.db.one("SELECT 1 FROM audit_logs WHERE action = 'view_coupon_qr' AND entity_id = $1", [mid]));
  // API แบบ LOGA ตรวจรหัสจาก QR ทั้งข้อความได้ · ลายเซ็นผิดใช้ไม่ได้
  const chk = await form('activities/check_ref_code', { ref_code: r.data.token, ...L });
  assert.equal(chk.valid, 1, JSON.stringify(chk)); assert.equal(chk.type, 'coupon'); assert.equal(chk.ref_code, give.data.code);
  assert.equal((await form('activities/check_ref_code', { ref_code: r.data.token.replace(/:(\d+)$/, ':999999'), ...L })).valid, 0);
  // POS ของ CRM สแกนได้ครั้งเดียว
  const s1 = await call('POST', '/api/pos/members/resolve', { qrToken: r.data.token }, posHL01);
  assert.equal(s1.status, 200, JSON.stringify(s1.data)); assert.equal(s1.data.member.id, mid); assert.equal(s1.data.scannedCoupon.id, give.data.couponId);
  assert.equal((await call('POST', '/api/pos/members/resolve', { qrToken: r.data.token }, posHL01)).status, 409);
  // แบรนด์อื่น / คูปองของคนอื่น ไม่ได้
  assert.equal((await call('GET', '/api/admin/members/MB-0000001/coupons/' + give.data.couponId + '/qr?brand=humlai', undefined, adm)).status, 404);
});

t('LOGA: POS สแกน QR คูปอง → get_activity_detail (transaction_id) ตัดคูปองที่สาขานี้ · ตอบแบบ LOGA จริง (detail บรรทัดแรก = รหัสโปรโมชันใน POS) · ยังไม่ตั้งรหัส = ไม่ตัด', async () => {
  const adm = { 'x-dev-staff': 'S002' }; const L = globalThis.__loga; const mid = 'MB-0012845';
  const tpl = await mods.db.one("SELECT id, title FROM coupon_templates WHERE (brand_id = 'humlai' OR brand_id IS NULL) AND kind <> 'voucher' AND is_active ORDER BY id LIMIT 1");
  await mods.db.q('UPDATE coupon_templates SET pos_code = NULL WHERE id = $1', [tpl.id]);
  const give = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: tpl.id }, adm);
  const qr = async (id) => (await call('GET', '/api/admin/members/' + mid + '/coupons/' + id + '/qr?brand=humlai', undefined, adm)).data.token;
  // QR แบบ LOGA ใช้ได้ 3 นาที (พนักงานสแกนแล้วกดตรวจสอบทีหลัง)
  const { readCouponQr } = await import('../src/util.js');
  const tq = await qr(give.data.couponId);
  assert.equal(readCouponQr(tq, Date.now() + 120e3).expired, false); assert.equal(readCouponQr(tq, Date.now() + 200e3).expired, true);
  // ยังไม่ตั้งรหัสโปรโมชันใน POS → error และไม่ตัดคูปอง
  const no = await form('activities/get_activity_detail', { transaction_id: tq, card_id: '6285', ...L });
  assert.equal(no.code, 400); assert.match(no.msg, /รหัสโปรโมชันใน POS/);
  assert.equal((await mods.db.one('SELECT status FROM member_coupons WHERE id = $1', [give.data.couponId])).status, 'ready');
  // ตั้งรหัส 528042 → ตัดคูปอง · คำตอบเหมือน LOGA จริง
  await mods.db.q("UPDATE coupon_templates SET pos_code = '528042' WHERE id = $1", [tpl.id]);
  const t1 = await qr(give.data.couponId);
  assert.equal(t1.split(':')[4], '528042');                          // QR ช่องที่ 5 = รหัสโปรโมชันใน POS
  const a = await form('activities/get_activity_detail', { transaction_id: t1, card_id: '6285', ...L });
  assert.equal(a.code, 200, JSON.stringify(a));
  for (const k of ['created', 'remark', 'create_by', 'source_id', 'read_by', 'fullname', 'mobile_no', 'detail', 'img']) assert.ok(k in a, k);
  assert.equal(a.create_by, 'Customer'); assert.equal(a.source_id, String(tpl.id)); assert.equal(a.read_by, null); assert.match(a.created, /^\d{10}$/);
  assert.equal(a.fullname, 'สมชาย ใจดี'); assert.equal(a.remark, 'สมชาย ใจดี use coupon'); assert.match(a.mobile_no, /^\+66\*\*\*\d{4}$/);
  assert.equal(a.detail[0], 'Description: '); assert.equal(a.detail[1].split('\r\n')[0], '528042'); assert.equal(a.detail[1].split('\r\n')[1], tpl.title);
  assert.equal(a.coupon_id, give.data.couponId);
  const c = await mods.db.one('SELECT status, used_branch_id FROM member_coupons WHERE id = $1', [give.data.couponId]);
  assert.equal(c.status, 'used'); assert.equal(c.used_branch_id, 'HL01');
  // กดตรวจสอบซ้ำ (QR เดิม) ได้คำตอบเดิม · QR ใหม่ของคูปองที่ใช้แล้ว เปิดไม่ได้
  assert.equal((await form('activities/get_activity_detail', { transaction_id: t1, ...L })).code, 200);
  assert.equal((await call('GET', '/api/admin/members/' + mid + '/coupons/' + give.data.couponId + '/qr?brand=humlai', undefined, adm)).status, 400);
  // ลายเซ็นผิด (เปลี่ยนรหัสคูปองช่องสุดท้าย) → 400 · ไม่ตัดคูปองใบอื่น
  const give2 = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: tpl.id }, adm);
  const give3 = await call('POST', '/api/admin/members/' + mid + '/coupons', { templateId: tpl.id }, adm);
  const t3 = await qr(give3.data.couponId);
  assert.equal((await form('activities/get_activity_detail', { transaction_id: t3.replace(/:(\d+)$/, ':' + give2.data.couponId), ...L })).code, 400);
  assert.equal((await mods.db.one('SELECT status FROM member_coupons WHERE id = $1', [give2.data.couponId])).status, 'ready');
  // ไม่มี transaction_id = รายการกิจกรรมเหมือนเดิม · เลขรายการแต้ม → รายละเอียดรายการ
  assert.ok((await form('activities/get_activity_detail', L)).total >= 1);
  const led = await mods.db.one("SELECT id FROM point_ledger WHERE member_id = $1 AND brand_id = 'humlai' ORDER BY id DESC LIMIT 1", [mid]);
  const d = await form('activities/get_activity_detail', { transaction_id: String(led.id), ...L });
  assert.equal(d.code, 200); assert.equal(d.source_id, String(led.id)); assert.equal(typeof d.balance, 'number');
});

t('หลังบ้าน: สมาชิกที่ยังไม่มีรายการแต้ม (เช่น ย้ายจาก LOGA แบบ 0 แต้ม) เปิดดูและเปิด QR ได้ · แบรนด์อื่นดูไม่ได้', async () => {
  const { memberIdOf } = await import('../src/util.js');
  const id = memberIdOf((await mods.db.one("SELECT nextval('member_no') AS n")).n);
  await mods.db.q(`INSERT INTO members (id, full_name, phone, joined_brand_id, privacy_accepted_at, privacy_version) VALUES ($1, 'ย้ายมา ศูนย์แต้ม', '0899990001', 'narai', now(), 'loga-import')`, [id]);
  await mods.db.q("INSERT INTO member_brand_links (member_id, brand_id) VALUES ($1, 'narai')", [id]);
  assert.equal((await mods.db.one('SELECT count(*)::int AS n FROM point_ledger WHERE member_id = $1', [id])).n, 0);
  const grp = { 'x-dev-staff': 'S002' }; const hl = { 'x-dev-staff': 'S003' };
  const d = await call('GET', '/api/admin/members/' + id + '?brand=narai', undefined, grp);
  assert.equal(d.status, 200, JSON.stringify(d.data)); assert.equal(d.data.member.id, id);
  assert.equal((await call('GET', '/api/admin/members/' + id + '/qr', undefined, grp)).status, 200);
  // พนักงานแบรนด์หำไหลอย่างเดียว ดูสมาชิกที่อยู่แค่ข้าน้อยขอชาบูไม่ได้ · ผูกกับหำไหลแล้วดูได้
  assert.equal((await call('GET', '/api/admin/members/' + id, undefined, hl)).status, 403);
  await mods.db.q("INSERT INTO member_brand_links (member_id, brand_id) VALUES ($1, 'humlai')", [id]);
  assert.equal((await call('GET', '/api/admin/members/' + id + '?brand=humlai', undefined, hl)).status, 200);
});
