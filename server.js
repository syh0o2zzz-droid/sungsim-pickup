const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { db, verifyPassword } = require('./db');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const SESSION_HOURS = 12;

// 한국 시간 기준 영업일(YYYY-MM-DD)과 현재 시각
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
const now = () => new Date().toISOString();

class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const STATUS_KO = { WAITING: '대기', CALLED: '호출', DONE: '수령 완료' };

// ── 전화번호: 숫자만 저장, 화면에는 항상 가려서(010-****-5678) 표시 ──
function normalizePhone(v) {
  const d = String(v || '').replace(/\D/g, '');
  return /^01[016789]\d{7,8}$/.test(d) ? d : null;
}
const maskPhone = (d) => (d ? `${d.slice(0, 3)}-****-${d.slice(-4)}` : null);

// ── 지점 ──
function getStore(id) {
  const s = db.prepare('SELECT id, code, name FROM stores WHERE id = ?').get(Number(id));
  if (!s) throw new ApiError(404, '지점을 찾을 수 없습니다.');
  return s;
}
// 손님 요청의 지점: ?store= 또는 body.store (현재는 본점 1곳만 운영, 기본값 1)
const customerStore = (req) => getStore(req.query.store || (req.body && req.body.store) || 1);

app.get('/api/stores', (req, res) => {
  res.json(db.prepare('SELECT id, code, name FROM stores ORDER BY id').all());
});

// ── 운영자 로그인 (지점별 계정: 아이디 + 비밀번호) ──
const fails = new Map(); // 아이디별 연속 실패 횟수 → 5회 실패 시 5분 잠금
app.post('/api/admin/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const f = fails.get(username);
  if (f && f.count >= 5 && Date.now() - f.at < 5 * 60 * 1000) {
    throw new ApiError(429, '로그인 실패가 5회를 넘었습니다. 5분 후 다시 시도하세요.');
  }
  const u = db.prepare(`SELECT u.*, s.name AS store_name, s.code AS store_code FROM admin_users u
    JOIN stores s ON s.id = u.store_id WHERE u.username = ?`).get(username);
  if (!u || !verifyPassword(password, u.password_salt, u.password_hash)) {
    fails.set(username, { count: (f && Date.now() - f.at < 5 * 60 * 1000 ? f.count : 0) + 1, at: Date.now() });
    throw new ApiError(401, '아이디 또는 비밀번호가 올바르지 않습니다.');
  }
  fails.delete(username);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, u.id, expires);
  res.json({ token, expiresAt: expires, username: u.username, store: { id: u.store_id, code: u.store_code, name: u.store_name } });
});

// 운영자 인증: Authorization: Bearer <토큰> → req.admin = { 계정, 지점 }
function requireAdmin(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const row = token && db.prepare(`SELECT u.id AS userId, u.username, s.id AS storeId, s.name AS storeName, s.code AS storeCode
    FROM sessions x JOIN admin_users u ON u.id = x.user_id JOIN stores s ON s.id = u.store_id
    WHERE x.token = ? AND x.expires_at > ?`).get(token, now());
  if (!row) return res.status(401).json({ error: '로그인이 필요합니다.' });
  req.admin = row; req.token = token;
  next();
}

app.get('/api/admin/me', requireAdmin, (req, res) => res.json(req.admin));
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

// ── 공통 ──
// 재고 = 전체 남은 수량(remaining) 중 현장 전용(onsite_hold)을 떼어 둔 구조
//   앱 예약 가능 = remaining - onsite_hold  /  현장 등록 가능 = remaining (현장 전용분을 먼저 사용)
const stockRows = (storeId) => db.prepare(`SELECT b.id, b.name, b.price, st.remaining, st.onsite_hold, st.onsite_ratio FROM breads b
    JOIN store_stock st ON st.bread_id = b.id AND st.store_id = ? ORDER BY b.id`).all(storeId);

// 손님용: 앱에서 예약 가능한 수량만 보여줌
function breadList(storeId) {
  return stockRows(storeId).map((b) => {
    const app = b.remaining - b.onsite_hold;
    return { id: b.id, name: b.name, price: b.price, remaining: app, soldOut: app <= 0,
      onsiteOnly: app <= 0 && b.remaining > 0 };   // 앱 예약분 마감, 매장 현장 구매는 가능
  });
}
// 운영자용: 전체·앱·현장 전용 수량과 현장 비율
function adminBreadList(storeId) {
  return stockRows(storeId).map((b) => ({
    id: b.id, name: b.name, price: b.price, remaining: b.remaining, soldOut: b.remaining <= 0,
    onsiteHold: b.onsite_hold, appAvailable: b.remaining - b.onsite_hold, onsiteRatio: b.onsite_ratio,
  }));
}

function ticketDetail(t) {
  const items = db.prepare(`
    SELECT b.id AS breadId, b.name, r.qty FROM reservations r JOIN breads b ON b.id = r.bread_id
    WHERE r.ticket_id = ? ORDER BY b.id`).all(t.id);
  // 내 앞 대기 인원: 같은 지점·같은 날, 나보다 먼저 등록되었고 아직 수령하지 않은(대기·호출) 손님 수
  const ahead = t.status === 'WAITING'
    ? db.prepare(`SELECT COUNT(*) AS c FROM tickets
        WHERE store_id = ? AND biz_date = ? AND id < ? AND status IN ('WAITING','CALLED')`).get(t.store_id, t.biz_date, t.id).c
    : 0;
  return {
    number: t.number, storeId: t.store_id, channel: t.channel, status: t.status, statusText: STATUS_KO[t.status],
    paymentStatus: t.payment_status, totalPrice: t.total_price, bizDate: t.biz_date, phoneMasked: maskPhone(t.phone),
    createdAt: t.created_at, calledAt: t.called_at, doneAt: t.done_at, ahead, items,
  };
}

const findTicket = (storeId, date, number) => {
  const t = db.prepare('SELECT * FROM tickets WHERE store_id = ? AND biz_date = ? AND number = ?')
    .get(storeId, date, String(number).toUpperCase());
  if (!t) throw new ApiError(404, '해당 대기 번호를 찾을 수 없습니다.');
  return t;
};

// ── 빵 목록 (손님): 지점별 남은 수량과 품절 여부 ──
app.get('/api/breads', (req, res) => res.json(breadList(customerStore(req).id)));
app.get('/api/admin/breads', requireAdmin, (req, res) => res.json(adminBreadList(req.admin.storeId)));

// ── 운영자: 이번 회차 생산 수량 등록 (내 지점 남은 수량에 더함) ──
app.post('/api/admin/production', requireAdmin, (req, res) => {
  const storeId = req.admin.storeId;
  const list = Array.isArray(req.body.items) ? req.body.items : [req.body];
  db.transaction(() => {
    for (const { breadId, qty } of list) {
      const n = Number(qty);
      if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, '생산 수량은 1 이상의 정수여야 합니다.');
      const st = db.prepare('SELECT onsite_ratio FROM store_stock WHERE store_id = ? AND bread_id = ?').get(storeId, breadId);
      if (!st) throw new ApiError(404, `빵(${breadId})을 찾을 수 없습니다.`);
      const hold = Math.round(n * st.onsite_ratio / 100);   // 현장 비율만큼 현장 전용으로 자동 배정
      db.prepare('UPDATE store_stock SET remaining = remaining + ?, onsite_hold = onsite_hold + ? WHERE store_id = ? AND bread_id = ?')
        .run(n, hold, storeId, breadId);
      db.prepare('INSERT INTO productions (store_id, bread_id, qty, biz_date, created_at) VALUES (?,?,?,?,?)')
        .run(storeId, breadId, n, today(), now());
    }
  })();
  res.json(adminBreadList(storeId));
});

// ── 운영자: 현장 전용 수량 관리 ──
//   ratio: 이후 생산 등록 시 현장 전용으로 떼어 둘 비율(%)
//   hold : 지금 남은 수량 중 현장 전용 수량 (0 ~ 남은 수량). 0으로 하면 모두 앱에 풀림
app.put('/api/admin/onsite', requireAdmin, (req, res) => {
  const storeId = req.admin.storeId;
  const list = Array.isArray(req.body.items) ? req.body.items : [req.body];
  db.transaction(() => {
    for (const { breadId, ratio, hold } of list) {
      const st = db.prepare(`SELECT st.*, b.name FROM store_stock st JOIN breads b ON b.id = st.bread_id
        WHERE st.store_id = ? AND st.bread_id = ?`).get(storeId, breadId);
      if (!st) throw new ApiError(404, `빵(${breadId})을 찾을 수 없습니다.`);
      if (ratio !== undefined) {
        const r = Number(ratio);
        if (!Number.isInteger(r) || r < 0 || r > 100) throw new ApiError(400, `${st.name}: 현장 비율은 0~100 사이 정수여야 합니다.`);
        db.prepare('UPDATE store_stock SET onsite_ratio = ? WHERE store_id = ? AND bread_id = ?').run(r, storeId, breadId);
      }
      if (hold !== undefined) {
        const h = Number(hold);
        if (!Number.isInteger(h) || h < 0) throw new ApiError(400, `${st.name}: 현장 전용 수량은 0 이상의 정수여야 합니다.`);
        if (h > st.remaining) throw new ApiError(400, `${st.name}: 현장 전용 수량은 남은 수량(${st.remaining}개)을 넘을 수 없습니다.`);
        db.prepare('UPDATE store_stock SET onsite_hold = ? WHERE store_id = ? AND bread_id = ?').run(h, storeId, breadId);
      }
    }
  })();
  res.json(adminBreadList(storeId));
});

// ── 대기 등록 + 예약 (두 경로 공통 처리) ──
const createTicket = db.transaction((storeId, channel, items, payment, phone = null) => {
  if (!Array.isArray(items) || items.length === 0) throw new ApiError(400, '예약할 빵을 1개 이상 선택하세요.');
  let total = 0;
  for (const { breadId, qty } of items) {
    const n = Number(qty);
    if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, '수량은 1 이상의 정수여야 합니다.');
    const b = db.prepare(`SELECT b.name, b.price, st.remaining, st.onsite_hold FROM breads b
      JOIN store_stock st ON st.bread_id = b.id AND st.store_id = ? WHERE b.id = ?`).get(storeId, breadId);
    if (!b) throw new ApiError(404, `빵(${breadId})을 찾을 수 없습니다.`);
    if (b.remaining <= 0) throw new ApiError(409, `${b.name}은(는) 품절입니다.`);
    let useHold = 0;
    if (channel === 'APP') {
      // 앱 손님은 현장 전용분을 제외한 수량만 예약 가능
      const app = b.remaining - b.onsite_hold;
      if (app <= 0) throw new ApiError(409, `${b.name}은(는) 앱 예약분이 마감되었습니다. 매장 현장 구매는 가능합니다.`);
      if (app < n) throw new ApiError(409, `${b.name}의 앱 예약 가능 수량(${app}개)이 부족합니다.`);
    } else {
      // 현장 손님은 현장 전용분을 먼저 사용하고, 부족하면 나머지 수량도 사용
      if (b.remaining < n) throw new ApiError(409, `${b.name}의 남은 수량(${b.remaining}개)이 부족합니다.`);
      useHold = Math.min(n, b.onsite_hold);
    }
    // 남은 수량에서 차감 (트랜잭션 안에서 처리하므로 동시 요청에도 음수·초과 예약이 생기지 않음)
    db.prepare('UPDATE store_stock SET remaining = remaining - ?, onsite_hold = onsite_hold - ? WHERE store_id = ? AND bread_id = ?')
      .run(n, useHold, storeId, breadId);
    total += b.price * n;
  }
  const date = today();
  const prefix = channel === 'APP' ? 'A' : 'B';
  const seq = db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE store_id = ? AND biz_date = ? AND channel = ?')
    .get(storeId, date, channel).c + 1;
  const number = `${prefix}-${String(seq).padStart(3, '0')}`;
  const info = db.prepare(`INSERT INTO tickets (store_id, number, channel, status, payment_status, total_price, biz_date, created_at, phone)
    VALUES (?, ?, ?, 'WAITING', ?, ?, ?, ?, ?)`).run(storeId, number, channel, payment, total, date, now(), phone);
  const insR = db.prepare('INSERT INTO reservations (ticket_id, bread_id, qty) VALUES (?,?,?)');
  for (const { breadId, qty } of items) insR.run(info.lastInsertRowid, breadId, Number(qty));
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(info.lastInsertRowid);
});

// 손님 앱: 결제(모의)를 거쳐 대기번호 발급
app.post('/api/tickets', (req, res) => {
  const store = customerStore(req);
  const { items, payment } = req.body;
  // 앱 손님은 전화번호 필수 (전화번호로 대기 조회)
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw new ApiError(400, '휴대전화 번호를 정확히 입력하세요. (예: 010-1234-5678)');
  if (!payment || payment.confirmed !== true) throw new ApiError(402, '결제(모의)가 완료되지 않았습니다.');
  res.status(201).json(ticketDetail(createTicket(store.id, 'APP', items, 'PAID_MOCK', phone)));
});

// 직원 화면: 현장 손님 등록 (로그인한 지점)
app.post('/api/admin/tickets', requireAdmin, (req, res) => {
  // 현장 손님 전화번호는 선택 (입력하면 손님도 전화번호로 조회 가능)
  let phone = null;
  if (req.body.phone !== undefined && String(req.body.phone).trim() !== '') {
    phone = normalizePhone(req.body.phone);
    if (!phone) throw new ApiError(400, '휴대전화 번호 형식이 올바르지 않습니다. (예: 010-1234-5678)');
  }
  res.status(201).json(ticketDetail(createTicket(req.admin.storeId, 'ONSITE', req.body.items, 'PAY_AT_COUNTER', phone)));
});

// ── 손님: 전화번호로 오늘 내 대기번호 찾기 (번호가 주소·로그에 남지 않도록 POST) ──
app.post('/api/tickets/lookup', (req, res) => {
  const store = customerStore(req);
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw new ApiError(400, '휴대전화 번호를 정확히 입력하세요. (예: 010-1234-5678)');
  const rows = db.prepare('SELECT * FROM tickets WHERE store_id = ? AND biz_date = ? AND phone = ? ORDER BY id')
    .all(store.id, today(), phone);
  if (!rows.length) throw new ApiError(404, '오늘 이 전화번호로 등록된 대기 번호가 없습니다.');
  res.json(rows.map(ticketDetail));
});

// ── 손님: 대기번호로 상태·내 앞 대기 인원 조회 (기본: 오늘) ──
app.get('/api/tickets/:number', (req, res) => {
  const store = customerStore(req);
  res.json(ticketDetail(findTicket(store.id, req.query.date || today(), req.params.number)));
});

// ── 운영자: 두 경로 통합 대기열 (등록 순서, 내 지점) ──
app.get('/api/admin/queue', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM tickets WHERE store_id = ? AND biz_date = ? ORDER BY id')
    .all(req.admin.storeId, req.query.date || today());
  res.json(rows.map(ticketDetail));
});

// ── 운영자: 상태 변경 대기 → 호출 → 수령 완료 ──
const NEXT = { WAITING: 'CALLED', CALLED: 'DONE' };
app.patch('/api/admin/tickets/:number', requireAdmin, (req, res) => {
  const t = findTicket(req.admin.storeId, req.query.date || today(), req.params.number);
  const to = req.body.status;
  if (NEXT[t.status] !== to) throw new ApiError(400, `${STATUS_KO[t.status]} 상태에서 ${STATUS_KO[to] || to}(으)로 바꿀 수 없습니다.`);
  const col = to === 'CALLED' ? 'called_at' : 'done_at';
  db.prepare(`UPDATE tickets SET status = ?, ${col} = ? WHERE id = ?`).run(to, now(), t.id);
  res.json(ticketDetail(db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id)));
});

// ── 운영자: 영업 종료 후 내역 (빵별 예약 수량 + 대기번호별 최종 상태, 내 지점) ──
app.get('/api/admin/report', requireAdmin, (req, res) => {
  const date = req.query.date || today();
  const s = req.admin.storeId;
  const breads = db.prepare(`
    SELECT b.id, b.name,
      COALESCE((SELECT SUM(p.qty) FROM productions p WHERE p.bread_id = b.id AND p.store_id = @s AND p.biz_date = @d), 0) AS produced,
      COALESCE(SUM(CASE WHEN t.channel = 'APP' THEN r.qty END), 0) AS reservedApp,
      COALESCE(SUM(CASE WHEN t.channel = 'ONSITE' THEN r.qty END), 0) AS reservedOnsite,
      COALESCE(SUM(r.qty), 0) AS reservedTotal,
      st.remaining, st.onsite_hold AS onsiteHold, st.onsite_ratio AS onsiteRatio
    FROM breads b
    JOIN store_stock st ON st.bread_id = b.id AND st.store_id = @s
    LEFT JOIN reservations r ON r.bread_id = b.id
      AND r.ticket_id IN (SELECT id FROM tickets WHERE store_id = @s AND biz_date = @d)
    LEFT JOIN tickets t ON t.id = r.ticket_id
    GROUP BY b.id ORDER BY b.id`).all({ s, d: date });
  const tickets = db.prepare('SELECT * FROM tickets WHERE store_id = ? AND biz_date = ? ORDER BY id').all(s, date).map(ticketDetail);
  const summary = { total: tickets.length, waiting: 0, called: 0, done: 0 };
  tickets.forEach((t) => { summary[t.status.toLowerCase()]++; });
  res.json({ date, store: { id: s, name: req.admin.storeName }, breads, summary, tickets });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// 에러 처리
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? '서버 오류' : err.message });
});

app.listen(PORT, () => console.log(`성심당 대기·픽업 서버 실행: http://localhost:${PORT}`));
