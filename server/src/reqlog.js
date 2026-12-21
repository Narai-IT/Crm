// LOG คำขอที่ระบบภายนอกยิงเข้ามา (POS, ระบบที่เคยต่อ LOGA, endpoint ที่ไม่มี) → ตาราง api_request_logs + บรรทัดใน console
// ไม่บันทึกกุญแจ/รหัสผ่าน (เก็บแค่ 4 ตัวท้าย) · เบอร์โทรเก็บแค่ 4 ตัวท้าย · ค่ายาว ๆ ตัดทิ้ง
import { q } from './db.js';
import { sha256, verifyToken } from './util.js';

const INTERNAL = /^\/api\/(admin|liff|dev|public|health|config)(\/|$)/;
export const shouldLog = (path) => path === '/api' || (path.startsWith('/api/') && !INTERNAL.test(path));

const SECRET = /^(token|access_token|id_?token|qr_?token|key|api_?key|secret|pass|password|passwd|otp|pin)$/i;
const tail = (s) => (s ? '…' + String(s).slice(-4) : null);
const isPhone = (s) => /^\+?[\d\s-]{9,15}$/.test(s) && s.replace(/\D/g, '').length >= 9;

export function maskParams(p) {
  const out = {}; let n = 0;
  for (const [k, v] of Object.entries(p || {})) {
    if (++n > 40) { out['…'] = 'ตัดที่ 40 ช่อง'; break; }
    if (SECRET.test(k)) { out[k] = /^pass/i.test(k) ? '***' : tail(v); continue; }
    let s = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
    if (isPhone(s)) s = '***' + s.replace(/\D/g, '').slice(-4);
    out[k] = s.length > 200 ? s.slice(0, 200) + '…' : s;
  }
  return out;
}

export function keyOf(req, p) {
  const auth = String(req.headers.authorization || '');
  return req.headers['x-api-key'] || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '') || (p && typeof p.token === 'string' ? p.token : '') || '';
}

export function clientIp(req) {
  const f = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (f || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

// e: { req, method, path, params, status, msg, started }
export function logRequest(e) {
  const key = keyOf(e.req, e.params);
  const row = {
    ip: clientIp(e.req), ua: String(e.req.headers['user-agent'] || '').slice(0, 200), method: e.method, path: e.path.slice(0, 300),
    params: maskParams(e.params), status: e.status, msg: e.msg ? String(e.msg).slice(0, 300) : null, ms: Date.now() - e.started,
    key_tail: key ? tail(key) : null, key_hash: key ? sha256(String(key)) : null
  };
  // token จาก main/login (ไม่ใช่กุญแจ POS) → บันทึกชื่อบัญชีไว้ ให้หน้า LOG API บอกว่าเป็นบัญชีไหน แทน "กุญแจ (ไม่รู้จัก)"
  const lt = key && key.includes('.') ? verifyToken(key) : null;
  if (lt && lt.lg) { row.params._account = lt.lg; row.key_hash = null; }
  console.log(`[API] ${new Date().toISOString()} ${row.ip} ${row.method} ${row.path} → ${row.status}${row.msg ? ' ' + row.msg : ''} (${row.ms}ms)` +
    (row.key_tail ? ' key ' + row.key_tail : '') + ' ' + JSON.stringify(row.params));
  q(`INSERT INTO api_request_logs (ip, ua, method, path, params, status, msg, ms, key_tail, key_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [row.ip, row.ua, row.method, row.path, JSON.stringify(row.params), row.status, row.msg, row.ms, row.key_tail, row.key_hash])
    .catch((err) => console.error('บันทึก LOG API ไม่สำเร็จ:', err.message));
}
