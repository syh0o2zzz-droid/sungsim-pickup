// SQLite 데이터베이스: 파일(data/sungsim.db)에 저장되므로 서버를 재시작해도 데이터가 유지된다.
// 다지점 확장 구조: stores(지점) - admin_users(지점별 운영자 계정) - store_stock(지점별 남은 수량·현장 전용 수량)
//                  tickets / productions 는 store_id 로 지점 구분
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'sungsim.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// ── 비밀번호 해시 (scrypt + 계정별 salt) ──
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function verifyPassword(pw, salt, hash) {
  const a = Buffer.from(hashPassword(pw, salt).hash, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
const tableExists = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);

const TICKETS_SQL = `
CREATE TABLE IF NOT EXISTS tickets (           -- 대기 번호
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id       INTEGER NOT NULL DEFAULT 1 REFERENCES stores(id),
  number         TEXT NOT NULL,                -- A-001(앱) / B-001(현장)
  channel        TEXT NOT NULL CHECK (channel IN ('APP','ONSITE')),
  status         TEXT NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','CALLED','DONE')),
  payment_status TEXT NOT NULL,                -- PAID_MOCK(앱 모의결제) / PAY_AT_COUNTER(현장결제)
  phone          TEXT,                         -- 손님 휴대전화 (숫자만, 조회용. 앱 필수 / 현장 선택)
  total_price    INTEGER NOT NULL,
  biz_date       TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  called_at      TEXT,
  done_at        TEXT,
  UNIQUE (store_id, biz_date, number)
)`;

// ── 기존(단일 지점) DB → 다지점 구조로 이관: 데이터는 모두 1번 지점(본점)으로 ──
function migrate() {
  if (tableExists('tickets') && !columns('tickets').includes('store_id')) {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      // SQLite 권장 절차: 새 테이블 생성 → 복사 → 기존 삭제 → 이름 변경 (reservations의 참조가 그대로 유지됨)
      db.exec(TICKETS_SQL.replace('IF NOT EXISTS tickets', 'tickets_new'));
      db.exec(`INSERT INTO tickets_new (id, store_id, number, channel, status, payment_status, total_price, biz_date, created_at, called_at, done_at)
               SELECT id, 1, number, channel, status, payment_status, total_price, biz_date, created_at, called_at, done_at FROM tickets`);
      db.exec('DROP TABLE tickets');
      db.exec('ALTER TABLE tickets_new RENAME TO tickets');
      const bad = db.pragma('foreign_key_check');
      if (bad.length) throw new Error('이관 후 외래키 오류: ' + JSON.stringify(bad));
    })();
    console.log('[migrate] tickets → store_id 추가');
  }
  if (tableExists('productions') && !columns('productions').includes('store_id')) {
    db.exec('ALTER TABLE productions ADD COLUMN store_id INTEGER NOT NULL DEFAULT 1');
    console.log('[migrate] productions → store_id 추가');
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS stores (            -- 지점
  id   INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_users (       -- 지점별 운영자 계정
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id      INTEGER NOT NULL REFERENCES stores(id),
  username      TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (          -- 로그인 세션 (서버 재시작 후에도 유지)
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES admin_users(id),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS breads (            -- 메뉴 (전 지점 공통)
  id    INTEGER PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE,
  price INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS store_stock (       -- 지점별 빵 남은 수량
  store_id  INTEGER NOT NULL REFERENCES stores(id),
  bread_id  INTEGER NOT NULL REFERENCES breads(id),
  remaining INTEGER NOT NULL DEFAULT 0 CHECK (remaining >= 0),       -- 전체 남은 수량
  onsite_hold  INTEGER NOT NULL DEFAULT 0 CHECK (onsite_hold >= 0),  -- 그중 현장 전용으로 떼어 둔 수량
  onsite_ratio INTEGER NOT NULL DEFAULT 0 CHECK (onsite_ratio BETWEEN 0 AND 100), -- 생산 등록 시 현장 전용 비율(%)
  PRIMARY KEY (store_id, bread_id)
);
CREATE TABLE IF NOT EXISTS productions (       -- 회차별 생산 등록 이력
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id   INTEGER NOT NULL DEFAULT 1 REFERENCES stores(id),
  bread_id   INTEGER NOT NULL REFERENCES breads(id),
  qty        INTEGER NOT NULL,
  biz_date   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);
// 본점(1번 지점)은 이관 전에 먼저 존재해야 함
db.prepare("INSERT OR IGNORE INTO stores (id, code, name) VALUES (1, 'bonjeom', '성심당 본점')").run();
migrate();
db.exec(TICKETS_SQL);
db.exec(`
CREATE TABLE IF NOT EXISTS reservations (      -- 대기 번호별 예약한 빵
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  bread_id  INTEGER NOT NULL REFERENCES breads(id),
  qty       INTEGER NOT NULL CHECK (qty > 0)
);
CREATE INDEX IF NOT EXISTS idx_tickets_store_date ON tickets(store_id, biz_date);
`);
// 전화번호 컬럼 추가 (이전 버전 DB 이관: 기존 대기번호는 전화번호 없음 → 대기번호로만 조회)
if (!columns('tickets').includes('phone')) {
  db.exec('ALTER TABLE tickets ADD COLUMN phone TEXT');
  console.log('[migrate] tickets → phone 추가');
}
db.exec(`
CREATE INDEX IF NOT EXISTS idx_tickets_phone ON tickets(store_id, biz_date, phone);
CREATE INDEX IF NOT EXISTS idx_res_ticket ON reservations(ticket_id);
`);
db.pragma('foreign_keys = ON');

// ── 초기 데이터 ──

if (db.prepare('SELECT COUNT(*) AS c FROM breads').get().c === 0) {
  const ins = db.prepare('INSERT INTO breads (id, name, price) VALUES (?, ?, ?)');
  [[1, '튀김소보로', 1700], [2, '판타롱부추빵', 2000], [3, '명란바게트', 3800], [4, '보문산메아리', 6500], [5, '작은메아리', 3000]]
    .forEach((b) => ins.run(...b));
}

// 현장 전용 수량 컬럼 추가 (이전 버전 DB 이관: 기본값 0 → 기존과 동일하게 동작)
if (!columns('store_stock').includes('onsite_hold')) {
  db.exec('ALTER TABLE store_stock ADD COLUMN onsite_hold INTEGER NOT NULL DEFAULT 0 CHECK (onsite_hold >= 0)');
  db.exec('ALTER TABLE store_stock ADD COLUMN onsite_ratio INTEGER NOT NULL DEFAULT 0 CHECK (onsite_ratio BETWEEN 0 AND 100)');
  console.log('[migrate] store_stock → onsite_hold, onsite_ratio 추가');
}

// 지점별 재고 행 준비 (기존 DB의 breads.remaining 값은 본점 재고로 옮김)
if (db.prepare('SELECT COUNT(*) AS c FROM store_stock').get().c === 0 && columns('breads').includes('remaining')) {
  db.exec('INSERT INTO store_stock (store_id, bread_id, remaining) SELECT 1, id, remaining FROM breads');
  console.log('[migrate] breads.remaining → store_stock(본점)');
}
db.exec('INSERT OR IGNORE INTO store_stock (store_id, bread_id, remaining) SELECT s.id, b.id, 0 FROM stores s CROSS JOIN breads b');

// 본점 운영자 계정 (최초 1회 생성)
if (db.prepare('SELECT COUNT(*) AS c FROM admin_users').get().c === 0) {
  const { salt, hash } = hashPassword(process.env.INIT_ADMIN_PASSWORD || 'sungsim1956');
  db.prepare('INSERT INTO admin_users (store_id, username, password_salt, password_hash, created_at) VALUES (1, ?, ?, ?, ?)')
    .run(process.env.INIT_ADMIN_USER || 'bonjeom', salt, hash, new Date().toISOString());
}

module.exports = { db, hashPassword, verifyPassword };
