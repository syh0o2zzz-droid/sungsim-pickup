// SQLite 데이터베이스: 파일(data/sungsim.db)에 저장되므로 서버를 재시작해도 데이터가 유지된다.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'sungsim.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS breads (
  id        INTEGER PRIMARY KEY,
  name      TEXT NOT NULL UNIQUE,
  price     INTEGER NOT NULL,
  remaining INTEGER NOT NULL DEFAULT 0          -- 현재 남은 수량
);
CREATE TABLE IF NOT EXISTS productions (       -- 회차별 생산 등록 이력
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bread_id   INTEGER NOT NULL REFERENCES breads(id),
  qty        INTEGER NOT NULL,
  biz_date   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (           -- 대기 번호
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  number         TEXT NOT NULL,                -- A-001(앱) / B-001(현장)
  channel        TEXT NOT NULL CHECK (channel IN ('APP','ONSITE')),
  status         TEXT NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','CALLED','DONE')),
  payment_status TEXT NOT NULL,                -- PAID_MOCK(앱 모의결제) / PAY_AT_COUNTER(현장결제)
  total_price    INTEGER NOT NULL,
  biz_date       TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  called_at      TEXT,
  done_at        TEXT,
  UNIQUE (biz_date, number)
);
CREATE TABLE IF NOT EXISTS reservations (      -- 대기 번호별 예약한 빵
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  bread_id  INTEGER NOT NULL REFERENCES breads(id),
  qty       INTEGER NOT NULL CHECK (qty > 0)
);
`);

// 빵 5종 초기 데이터 (처음 실행할 때만)
const count = db.prepare('SELECT COUNT(*) AS c FROM breads').get().c;
if (count === 0) {
  const ins = db.prepare('INSERT INTO breads (id, name, price, remaining) VALUES (?, ?, ?, 0)');
  [
    [1, '튀김소보로', 1700],
    [2, '판타롱부추빵', 2000],
    [3, '명란바게트', 3800],
    [4, '보문산메아리', 6500],
    [5, '작은메아리', 3000],
  ].forEach((b) => ins.run(...b));
}

module.exports = db;
