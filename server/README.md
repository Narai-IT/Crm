# Group CRM · Server

Backend ของระบบสมาชิกหลายแบรนด์ หลายสาขา: REST API + LINE webhook + งานเบื้องหลัง บน **PostgreSQL**
เซิร์ฟเวอร์ตัวนี้เสิร์ฟหน้า `demo/` ให้ด้วย เมื่อเปิด `DEV_MODE=1` หน้าเดโมจะใช้ข้อมูลจริงจากฐานข้อมูลทันที

- Node.js 20.6 ขึ้นไป (แนะนำ 22 LTS) · ใช้ไลบรารีภายนอกตัวเดียวคือ `pg`
- PostgreSQL 14 ขึ้นไป (แนะนำ 16)

## ติดตั้งบนเครื่อง (ครั้งแรก)

### 1. ติดตั้ง PostgreSQL

**Windows**
1. ดาวน์โหลดตัวติดตั้ง PostgreSQL 16 จาก https://www.postgresql.org/download/windows/ (EDB installer)
2. ติดตั้งตามค่าเริ่มต้น ตั้งรหัสผ่านของผู้ใช้ `postgres` แล้วจดไว้ · พอร์ต `5432`
3. เปิด **SQL Shell (psql)** จากเมนู Start แล้วกด Enter ผ่านค่าเริ่มต้น ใส่รหัสผ่าน `postgres`

**macOS**: `brew install postgresql@16 && brew services start postgresql@16`

**ทางเลือก Docker**: ในโฟลเดอร์ `server/` รัน `docker compose up -d` แล้วข้ามไปข้อ 3 (ใช้ `DATABASE_URL=postgres://crm_app:crm_dev_password@localhost:5432/crm`)

### 2. สร้างฐานข้อมูลและผู้ใช้ของแอป

แก้รหัสผ่าน `change-me` ใน `db/setup-local.sql` ก่อน แล้วรัน

```bash
psql -U postgres -f db/setup-local.sql
```

(Windows ใน SQL Shell: `\i 'C:/path/to/Crm/server/db/setup-local.sql'`)

ได้ฐานข้อมูล `crm` (ใช้งาน) และ `crm_test` (สำหรับทดสอบอัตโนมัติ) โดยแอปใช้ผู้ใช้ `crm_app` ที่ไม่ใช่ superuser

### 3. ตั้งค่าและติดตั้ง

```bash
cd server
cp .env.example .env          # Windows: copy .env.example .env
```

เปิด `.env` แก้ `DATABASE_URL` / `TEST_DATABASE_URL` ให้รหัสผ่านตรงกับข้อ 2 และสุ่ม `APP_SECRET` ใหม่

```bash
npm install
npm run db:migrate            # สร้างตาราง (schema crm)
npm run db:seed               # แบรนด์ สาขา กฎแต้ม รางวัล พนักงาน + สมาชิกตัวอย่าง (เมื่อ DEV_MODE=1)
npm start
```

เปิด http://localhost:3000 จะเห็นหน้าเดโมเดิม แต่หัวเว็บขึ้นว่า **"เชื่อมฐานข้อมูล PostgreSQL จริง"** ทุกปุ่มบันทึกลงฐานข้อมูลจริง

> ให้ลูกค้าลองบนมือถือ: เปิด `http://<IP เครื่องนี้>:3000` จากมือถือในวง Wi-Fi เดียวกัน แล้วเปิดแท็บ POS บนโน้ตบุ๊ก หน้าจอทั้งสองดึงข้อมูลชุดเดียวกัน (อัปเดตทุก 4 วินาที)

## คำสั่งที่ใช้บ่อย

| คำสั่ง | ทำอะไร |
|---|---|
| `npm run dev` | รันแบบรีสตาร์ตอัตโนมัติเมื่อแก้โค้ด |
| `npm test` | ทดสอบทั้ง flow กับ `TEST_DATABASE_URL` (ฐานข้อมูลนี้ถูกล้างทุกครั้ง) |
| `npm run db:clear-demo` | ดูว่าจะลบข้อมูลตัวอย่างอะไรบ้าง · เพิ่ม `-- --yes` เพื่อลบจริง · `-- --settings --yes` ลบของรางวัล คูปอง สาขาตัวอย่างด้วย · `-- --reset-number --yes` ให้เลขสมาชิกเริ่มที่ MB-0000001 (ต้องล้างข้อมูลสมาชิกฝั่ง POS ด้วย) |
| `npm run db:clear-points` | ล้างแต้มและประวัติซื้อของสมาชิกทุกคน (เก็บรายชื่อสมาชิก คูปอง ของรางวัล) · ดูตัวเลขก่อน แล้วเพิ่ม `-- --yes` เพื่อลบจริง · สำรองข้อมูลที่ลบไว้ใน `server/backups/` · ล้างยอดขายฝั่ง POS (`db/reset-sales.sql`) ก่อน |
| `npm run db:import-loga -- <ไฟล์.csv> --brand humlai` | ย้ายสมาชิกและแต้มคงเหลือจาก LOGA (Excel → บันทึกเป็น CSV UTF-8) · หาคอลัมน์ไทย/อังกฤษเอง (`--map "ชื่อคอลัมน์=phone"` ถ้าหาไม่เจอ) · ดูตัวเลขก่อน แล้วเพิ่ม `--yes` เพื่อนำเข้าจริง · เบอร์ที่มีแล้วไม่สร้างซ้ำ (บวกแต้มให้) · รันซ้ำไม่ได้แต้มซ้ำ · `--branch HL01` สาขาประจำ · `--keep-level` คงระดับ Gold ขึ้นไป · `--link-line` ผูก LINE User ID ในไฟล์ (เฉพาะ OA Provider เดียวกัน ตอนตรวจไฟล์จะบอกจำนวนที่ตรง) · อ่านไฟล์ส่งออกที่มีหัวข้อเหนือหัวตารางได้ (เช่น Member information … ของ LINE mini app) · ผลทุกแถวอยู่ใน `server/backups/` |
| `npm run db:reset` | ลบข้อมูลทั้งหมดแล้ว seed ใหม่ (ทำได้เฉพาะ `DEV_MODE=1`) |
| `node --env-file=.env scripts/manage.js pos-key HL01` | ออก API key ใหม่ให้เครื่อง POS ของสาขา (หรือกดที่หลังบ้าน › สาขา › 🔑 กุญแจ POS แล้ววางที่หลังบ้าน POS › สาขา › เชื่อมระบบสมาชิก) |
| `node --env-file=.env scripts/manage.js password admin <รหัสใหม่>` | ตั้งรหัสผ่านพนักงานหลังบ้าน (ใช้ตอนลืมรหัส admin) |

บัญชีหลังบ้านเริ่มต้น: `admin` / `admin` (สร้างตอนเปิด server ครั้งแรก ระบบบังคับเปลี่ยนรหัสผ่านตอนเข้าครั้งแรก) · เพิ่มผู้ใช้และกำหนดสิทธิ์ที่เมนู "ผู้ใช้และสิทธิ์" ใน `/admin/`

ข้อมูล seed สำหรับทดสอบ: พนักงาน `S001`–`S007` รหัสผ่าน `demo1234` · API key POS ตัวอย่าง `pos-hl01-demo-key` · โค้ดคูปอง `NEWMENU` · สมาชิกตัวอย่าง `MB-0012845` / `0812345678`

## โครงสร้าง

```
server/
  db/migrations/001_init.sql   ตารางทั้งหมด (สมาชิก กระเป๋าแต้ม ledger/lots คูปอง ธุรกรรม แคมเปญ สิทธิ์ audit outbox)
  scripts/                     migrate · seed · manage
  src/
    index.js                   HTTP server + เสิร์ฟ demo/
    auth.js                    LINE ID token (ลูกค้า) · API key (POS) · token + สิทธิ์ (หลังบ้าน)
    services/core.js           แต้ม (atomic + idempotent), คูปอง, สมัคร/OTP, ขาย/คืนเงิน, ปรับแต้ม
    services/line.js           ตรวจลายเซ็น webhook, ตอบ Rich Menu, สร้าง Flex, ส่งผ่าน outbox
    services/richmenu.js       ริชเมนู LINE: แบบช่อง, ตรวจรูป, ติดตั้งผ่าน Messaging API (หน้าหลังบ้าน "ริชเมนู LINE")
    services/rounds.js         คูปองของขวัญส่งอัตโนมัติตามรอบ (worker ตรวจทุกนาที · 1 รอบส่งครั้งเดียว)
    services/cart.js           รายการอาหารในบิล → เงื่อนไขสินค้าของคูปอง / ส่วนลดของฟรี (จับคู่เมนูจากชื่อหรือ menuId)
    routes/                    liff · pos · admin · webhook · dev · loga (API แบบ LOGA)
    worker.js                  ส่งข้อความหลัง commit, แต้ม/คูปองหมดอายุ
  test/api.test.js             ทดสอบ flow หลัก 15 กรณี
```

## API

| กลุ่ม | ยืนยันตัวตน | Endpoint |
|---|---|---|
| ลูกค้า (LIFF) | `Authorization: Bearer <LINE ID token>` | `GET /api/liff/me` · `POST /api/liff/otp` · `POST /api/liff/register` · `GET /api/liff/qr` · `GET /api/liff/coupons` · `POST /api/liff/coupons/claim` · `GET /api/liff/rewards` · `POST /api/liff/redemptions` (ต้องมี `Idempotency-Key`) · `GET /api/liff/bills` · `GET /api/liff/ledger` · `PATCH /api/liff/consents` · `POST /api/liff/tax-invoice-requests` |
| หน้าร้าน | `X-Api-Key` ของเครื่อง (ผูกกับสาขา) | `POST /api/pos/members/resolve` · `POST /api/pos/transactions` (เลขบิลกันซ้ำ) · `POST /api/pos/refunds` · `POST /api/pos/point-requests` · `GET /api/pos/bills` · `POST /api/pos/menu` (เมนู + `prices: [{name, price}]` ราคาหลายแบบ) · รายการในบิลส่ง `priceName` (ชื่อราคาที่สั่ง) หรือ `options` มาได้ ใช้ตรวจคูปองที่จำกัดราคา |
| หลังบ้าน (หน้าเว็บ `/admin/`) | `POST /api/admin/login` → `Authorization: Bearer <token>` | dashboard · members · point-adjustments (+approve/reject) · earn-rules · rewards · coupon-templates (+:id/summary · :id/coupons = ผู้ได้รับ/ประวัติการใช้) · coupon-images · members/:id/coupons · campaigns (+preview) · branches · staff · audit-logs · line-channels |
| LINE | `X-Line-Signature` | `POST /webhooks/line/{narai|wakame|humlai}` |
| แบบ LOGA (ระบบที่เคยต่อ LOGA) | กุญแจ POS ของสาขาในช่อง `token` (ไม่ต้อง login) หรือ `main/login` → `token` + `uuid` เดิม | `/api/main/login` · `main/get_customer_info` · `main/set_customer_profile` · `points/add_customer_point` · `points/use_customer_point` · `activities/get_activity_detail` · `activities/check_ref_code` (ดูหัวข้อด้านล่าง) |

ตัวอย่างเรียกจาก POS:

```bash
curl -X POST http://localhost:3000/api/pos/transactions \
  -H 'content-type: application/json' -H 'x-api-key: pos-hl01-demo-key' \
  -d '{"posBillId":"HL01-000123","memberId":"MB-0012845","items":[{"id":"h1","name":"ข้าวมันไก่","price":70,"qty":2}]}'
```

ส่งบิลเดิมซ้ำได้อย่างปลอดภัย ระบบตอบ `duplicate: true` และไม่ให้แต้มซ้ำ

## ก่อนเปิดใช้จริง

1. ตั้ง `DEV_MODE=0` (ปิด `/api/dev/*`, ปิดการสวมบทผู้ใช้, OTP ไม่แสดงบนจอ)
2. สุ่ม `APP_SECRET` ใหม่ · ตั้งรหัสผ่านพนักงานทุกคนด้วย `scripts/manage.js` · ออก API key POS ใหม่ทุกสาขา และลบ key ตัวอย่าง
3. ใส่ `LINE_LOGIN_CHANNEL_ID`, `LIFF_ID` และ secret/token ของแต่ละ OA (OA ทั้งหมด + LINE Login ต้องอยู่ Provider เดียวกัน)
4. ตั้ง Webhook URL ของแต่ละ OA เป็น `https://<โดเมน>/webhooks/line/<brand>` (ต้องเป็น HTTPS)
5. สมัครสมาชิก: ค่าเริ่มต้น `REQUIRE_PHONE_OTP=0` ลูกค้ากรอกเบอร์อย่างเดียว (LINE ยืนยันตัวตนให้แล้ว) · เบอร์ที่เป็นสมาชิกอยู่แล้วระบบจะไม่ผูกให้เอง ต้องให้พนักงานผูก · ถ้าต้องการยืนยันเบอร์ด้วย SMS ให้ต่อผู้ให้บริการ SMS (งาน `sms_otp` เข้าคิวไว้แต่ยังไม่ส่ง) แล้วตั้ง `REQUIRE_PHONE_OTP=1`
6. ใช้ PostgreSQL แบบ managed (เช่น Cloud SQL / RDS / Supabase ใน region กรุงเทพหรือสิงคโปร์) เปิด backup อัตโนมัติ
7. หน้า LIFF จริงอยู่ที่ `/liff/` (โฟลเดอร์ `liff/`) ใช้ `liff.getIDToken()` เป็น Bearer token · ขั้นตอนตั้งค่าทั้งหมดอยู่ใน [docs/LINE-SETUP.md](../docs/LINE-SETUP.md)

## API แบบ LOGA (`/api/main/...`, `/api/points/...`, `/api/activities/...`)

ชั้นแปลงให้ระบบที่เคยต่อกับ LOGA เปลี่ยนที่อยู่ API เป็น `https://<โดเมน CRM>/api/` ได้ (ที่อยู่เดิม `/api/loga/...` ยังใช้ได้) · เปิด `/api/` จะได้รายการ endpoint ชื่อ endpoint และชื่อฟิลด์ตาม LOGA ทำงานบนข้อมูลชุดเดียวกับ `/api/pos` (แต้ม คูปอง บิล) โค้ดอยู่ที่ `src/routes/loga.js`

- รับ `application/x-www-form-urlencoded`, `multipart/form-data` หรือ JSON · POST หรือ GET (ค่าใน query)
- ตอบ HTTP 200 เสมอ · รูปแบบเดียวกับ LOGA จริง: สำเร็จ `{"code":200,"msg":"ok","data":{...}}` · ผิดพลาด `{"code":401,"msg":"..."}` (400/401/403/404/409/429/500 · ข้อมูลประกอบเช่นรายการซ้ำอยู่ใน `data`) · ช่องในตารางด้านล่างอยู่ใต้ `data` · รูปแบบคำตอบแก้ได้ที่ `okBody` / `errBody` ใน `loga.js`
- ไม่ต้อง login: ใส่กุญแจ POS ของสาขา (หลังบ้าน › สาขา › 🔑 กุญแจ POS) ในช่อง `token` (หรือ `Authorization: Bearer` / `X-Api-Key`) ได้เลย ไม่ต้องส่ง `uuid` · สิทธิ์เท่า cashier · ยกเลิกกุญแจในหลังบ้านแล้วใช้ไม่ได้ทันที
- บัญชีเข้าสู่ระบบ: หลังบ้าน › สาขา › 🔗 LOGA หรือ `node --env-file=.env scripts/manage.js loga-account HL01 hl01-pos1 manager` (ชื่อผู้ใช้เป็นอีเมลได้ · หลังบ้านตั้งรหัสผ่านเองได้ 8-64 ตัว หรือเว้นว่างให้สุ่ม) · `pass` ส่งเป็น MD5 ของรหัสผ่าน (ส่งรหัสตรง ๆ ก็ได้) · token ไม่หมดอายุ (แบบ LOGA · ใช้ไม่ได้ทันทีเมื่อปิดบัญชี/ปิดสาขา/เปลี่ยนรหัสผ่าน) ใช้ได้กับ `uuid` ที่ใช้ตอนเข้าสู่ระบบเท่านั้น · สิทธิ์ `cashier` ทำได้ทุกอย่างยกเว้น `set_customer_profile` (`manager`)
- `card_id` = รหัสแบรนด์ (`humlai`) หรือตัวย่อ (`HL`) · ไม่ส่งก็ได้ · `cuid` / `pcard_id` = เลขสมาชิก (`uid` ที่ได้จาก get_customer_info เช่น `12845` หรือ `MB-0012845`), เบอร์โทร หรือ QR บัตรสมาชิก · QR บัตรเป็นแบบ LOGA `c1:<uid>:<ช่วงเวลา>:<ลายเซ็น>` (เปลี่ยนทุก 60 วิ) POS ตัดด้วย `:` แล้วส่งช่องที่ 2 (`uid`) เป็น `cuid` ได้เลย หรือส่งทั้งข้อความก็ได้ (ตรวจลายเซ็น) · QR แบบเดิม `QR.…` ยังรับ

| Endpoint | ส่งเข้า | ได้กลับ / พฤติกรรม |
|---|---|---|
| `main/login` | `user` `pass` `uuid` | `token` `mid` (เลขประจำแบรนด์ ตัวเลข) `name` `position` (`M` manager · `S` cashier) `store_id` (สาขา) `store_name` |
| `main/get_customer_info` | `card_id` `cuid` `token` `uuid` (`limit` จำนวนประวัติ, `point_history=true` ใส่ประวัติใน `point.history`) | โครงสร้างเดียวกับ LOGA จริง: `card` (`uid` `ss_id` `card_id` = ค่าที่ POS ส่งมา `created`/`updated`/`expired` เป็นวินาที `status` `A` `level_id` `mid` `accum_spending` `accum_points` `visit` `avg_spend` `status_text`) · `user` (`uid` `username`) · `point` (`now` ข้อความ เช่น `"637"` `history`) · `card_type` `online` · `user_info` (`uid` `fname` `lname` `mail` `address` `birthday.month/day/year` `gender` `gender_abb` `tel` `+66***1234` ปิดบางหลัก `level_id` `level` ชื่อระดับ) · `credits` `[]` · `available_coupon` + `available_coupon_type` (G B W T P R) · `level` (1 Silver · 2 Gold · 3 Platinum · 4 Diamond) `level_text` `remark` `tags` · ของ CRM เพิ่ม: `uid` `member_id` `level_fixed` `history` |
| `main/set_customer_profile` | `card_id` `cuid` `level` + (ไม่บังคับ) `fname` `lname` `name` `mail` `address` `gender` `birthday` | `level` = ระดับขั้นต่ำ (ระดับจริงคือค่าที่สูงกว่าระหว่างขั้นต่ำกับระดับจากแต้ม) · `1`/`SILVER` = เลิกตั้ง · ตอบข้อมูลสมาชิกเหมือน get_customer_info |
| `points/add_customer_point` | `card_id` `cuid`/`pcard_id` `point` `formula_id` `cost` `remark` `reference` `replace_duplicate` | ไม่ส่ง `point` = คิดจาก `cost` ตามกฎแต้ม · `reference` ซ้ำ → `409` (+`duplicate: 1`) · `replace_duplicate=1` คืนแต้มรายการเดิมแล้วให้ใหม่ · ส่ง `cost` + `reference` จะบันทึกเป็นบิล (เลขบิลเดียวกับ `/api/pos/transactions` จึงไม่ได้แต้มซ้ำสองทาง) |
| `points/use_customer_point` | `card_id` `cuid`/`pcard_id` `point` `pp_id` `remark` `reference` `replace_duplicate` | `pp_id` = รหัสของรางวัล → ตัดแต้มตามราคารางวัล ออกคูปองและบันทึกว่าใช้ที่สาขานี้ทันที · ไม่มี `pp_id` = ตัดแต้มตาม `point` · แต้มไม่พอ → `409` |
| `activities/get_activity_detail` | `transaction_id` หรือ `activity_id` (ไม่ส่งทั้งคู่ = กิจกรรมทั้งหมดที่เปิดอยู่) | **`transaction_id` = QR คูปองที่ POS สแกน** (`cp:…`/`CQ.…`) → **ใช้คูปองที่สาขานี้ทันที** (QR ใช้ได้ครั้งเดียว อายุ 3 นาที · กดซ้ำจากสาขาเดิมใน 10 นาทีได้คำตอบเดิม · คูปองที่ยังไม่ตั้งรหัสโปรโมชันใน POS = error ไม่ตัด) ตอบแบบ LOGA จริง `created` `remark` (`<ชื่อ> use coupon`) `create_by` `Customer` `source_id` (รหัสคูปอง ข้อความ) `read_by` `fullname` `mobile_no` `detail` (`["Description: ", "<รหัสโปรโมชันใน POS>\r\n<ชื่อคูปอง>\r\n\r\n<รายละเอียด>"]` POS อ่านบรรทัดแรกไปหาโปรโมชัน) `img` · `transaction_id` = เลขรายการแต้ม/เลขอ้างอิง → รายละเอียดรายการ (`left` = แต้มคงเหลือหลังรายการ) · `activity_id` → กิจกรรม = ของรางวัล (`R<id>`) และคูปองที่แจกอยู่ (`C<id>`): `name` `detail` `start_date` `end_date` `condition` `point` `pp_id` `quota` `used` `remaining` `status` |
| `activities/check_ref_code` | `ref_code` (+`cuid` ถ้าจะเช็กเจ้าของ) | ตรวจโดยไม่เปลี่ยนสถานะ: รหัสคูปอง · Voucher · QR คูปอง (`CQ.` หรือแบบ LOGA `cp:<uid>:<ลายเซ็น>:<เลขบัตร>:<รหัสโปรโมชันใน POS>:<รหัสคูปองของสมาชิก>` (ช่องที่ 5 POS อ่านจาก QR ไปหาโปรโมชัน) ที่เปิดจากหลังบ้าน › สมาชิก › QR คูปอง · เลขบัตรจำจาก `card_id` ที่ POS ส่งมา) · โค้ดโปรโมชัน · เลขอ้างอิง/เลขบิลที่บันทึกแต้มแล้ว → `valid` `type` `status` `reason` `activity_id` `uid` `expired_at` `used_at` `used_store_id` |

ทุกการเพิ่ม/ตัดแต้มและแก้ข้อมูลสมาชิกบันทึกในประวัติการแก้ไข (ผู้ทำ = `loga:<ชื่อผู้ใช้>`)

ทุกคำขอจากระบบภายนอก (`/api/...` ยกเว้นหลังบ้าน/LIFF รวม endpoint ที่ไม่มี) บันทึกใน **หลังบ้าน › LOG API** (เวลา IP เครื่อง/สาขาของกุญแจ path ผล ค่าที่ส่งมา · เก็บ 30 วัน) และพิมพ์บรรทัด `[API] ...` ใน console (`npm start` หรือไฟล์ AppStdout ของ nssm) · ไม่เก็บกุญแจ/รหัสผ่าน (เหลือ 4 ตัวท้าย) · เบอร์โทรเหลือ 4 ตัวท้าย
