const express = require('express');
const path = require('path');
const db = require('./db');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const ADMIN_PIN = process.env.ADMIN_PIN || '1234';
const PORT = process.env.PORT || 3000;

// 한국 시간 기준 영업일(YYYY-MM-DD)과 현재 시각
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
const now = () => new Date().toISOString();

class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

// 운영자 인증: 헤더 x-admin-pin
function requireAdmin(req, res, next) {
  if (req.get('x-admin-pin') !== ADMIN_PIN) return res.status(401).json({ error: '운영자 PIN이 올바르지 않습니다.' });
  next();
}

const STATUS_KO = { WAITING: '대기', CALLED: '호출', DONE: '수령 완료' };

function ticketDetail(t) {
  const items = db.prepare(`
    SELECT b.id AS breadId, b.name, r.qty FROM reservations r JOIN breads b ON b.id = r.bread_id
    WHERE r.ticket_id = ? ORDER BY b.id`).all(t.id);
  // 내 앞 대기 인원: 같은 날, 나보다 먼저 등록되었고 아직 수령하지 않은(대기·호출) 손님 수
  const ahead = t.status === 'WAITING'
    ? db.prepare(`SELECT COUNT(*) AS c FROM tickets
        WHERE biz_date = ? AND id < ? AND status IN ('WAITING','CALLED')`).get(t.biz_date, t.id).c
    : 0;
  return {
    number: t.number, channel: t.channel, status: t.status, statusText: STATUS_KO[t.status],
    paymentStatus: t.payment_status, totalPrice: t.total_price, bizDate: t.biz_date,
    createdAt: t.created_at, calledAt: t.called_at, doneAt: t.done_at, ahead, items,
  };
}

// ── 빵 목록 (손님·운영자 공통): 남은 수량과 품절 여부 ──
app.get('/api/breads', (req, res) => {
  const rows = db.prepare('SELECT id, name, price, remaining FROM breads ORDER BY id').all();
  res.json(rows.map((b) => ({ ...b, soldOut: b.remaining <= 0 })));
});

// ── 운영자: 이번 회차 생산 수량 등록 (남은 수량에 더함) ──
app.post('/api/admin/production', requireAdmin, (req, res) => {
  const list = Array.isArray(req.body.items) ? req.body.items : [req.body];
  const tx = db.transaction(() => {
    for (const { breadId, qty } of list) {
      const n = Number(qty);
      if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, '생산 수량은 1 이상의 정수여야 합니다.');
      const r = db.prepare('UPDATE breads SET remaining = remaining + ? WHERE id = ?').run(n, breadId);
      if (r.changes === 0) throw new ApiError(404, `빵(${breadId})을 찾을 수 없습니다.`);
      db.prepare('INSERT INTO productions (bread_id, qty, biz_date, created_at) VALUES (?,?,?,?)')
        .run(breadId, n, today(), now());
    }
  });
  tx();
  res.json(db.prepare('SELECT id, name, remaining FROM breads ORDER BY id').all());
});

// ── 대기 등록 + 예약 (두 경로 공통 처리) ──
// 앱 손님: 모의 결제 후 등록 / 현장 손님: 직원이 등록(현장 결제)
const createTicket = db.transaction((channel, items, payment) => {
  if (!Array.isArray(items) || items.length === 0) throw new ApiError(400, '예약할 빵을 1개 이상 선택하세요.');
  let total = 0;
  for (const { breadId, qty } of items) {
    const n = Number(qty);
    if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, '수량은 1 이상의 정수여야 합니다.');
    const b = db.prepare('SELECT * FROM breads WHERE id = ?').get(breadId);
    if (!b) throw new ApiError(404, `빵(${breadId})을 찾을 수 없습니다.`);
    if (b.remaining <= 0) throw new ApiError(409, `${b.name}은(는) 품절입니다.`);
    if (b.remaining < n) throw new ApiError(409, `${b.name}의 남은 수량(${b.remaining}개)이 부족합니다.`);
    // 남은 수량에서 차감 (트랜잭션 안에서 처리하므로 동시 요청에도 음수가 되지 않음)
    db.prepare('UPDATE breads SET remaining = remaining - ? WHERE id = ?').run(n, breadId);
    total += b.price * n;
  }
  const date = today();
  const prefix = channel === 'APP' ? 'A' : 'B';
  const seq = db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE biz_date = ? AND channel = ?').get(date, channel).c + 1;
  const number = `${prefix}-${String(seq).padStart(3, '0')}`;
  const info = db.prepare(`INSERT INTO tickets (number, channel, status, payment_status, total_price, biz_date, created_at)
    VALUES (?, ?, 'WAITING', ?, ?, ?, ?)`).run(number, channel, payment, total, date, now());
  const insR = db.prepare('INSERT INTO reservations (ticket_id, bread_id, qty) VALUES (?,?,?)');
  for (const { breadId, qty } of items) insR.run(info.lastInsertRowid, breadId, Number(qty));
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(info.lastInsertRowid);
});

// 손님 앱: 결제(모의)를 거쳐 대기번호 발급
app.post('/api/tickets', (req, res) => {
  const { items, payment } = req.body;
  if (!payment || payment.confirmed !== true) {
    throw new ApiError(402, '결제(모의)가 완료되지 않았습니다.');
  }
  const t = createTicket('APP', items, 'PAID_MOCK');
  res.status(201).json(ticketDetail(t));
});

// 직원 화면: 현장 손님 등록
app.post('/api/admin/tickets', requireAdmin, (req, res) => {
  const t = createTicket('ONSITE', req.body.items, 'PAY_AT_COUNTER');
  res.status(201).json(ticketDetail(t));
});

// ── 손님: 대기번호로 상태·내 앞 대기 인원 조회 (기본: 오늘) ──
app.get('/api/tickets/:number', (req, res) => {
  const date = req.query.date || today();
  const t = db.prepare('SELECT * FROM tickets WHERE biz_date = ? AND number = ?').get(date, req.params.number.toUpperCase());
  if (!t) throw new ApiError(404, '해당 대기 번호를 찾을 수 없습니다.');
  res.json(ticketDetail(t));
});

// ── 운영자: 두 경로 통합 대기열 (등록 순서) ──
app.get('/api/admin/queue', requireAdmin, (req, res) => {
  const date = req.query.date || today();
  const rows = db.prepare('SELECT * FROM tickets WHERE biz_date = ? ORDER BY id').all(date);
  res.json(rows.map(ticketDetail));
});

// ── 운영자: 상태 변경 대기 → 호출 → 수령 완료 ──
const NEXT = { WAITING: 'CALLED', CALLED: 'DONE' };
app.patch('/api/admin/tickets/:number', requireAdmin, (req, res) => {
  const date = req.query.date || today();
  const t = db.prepare('SELECT * FROM tickets WHERE biz_date = ? AND number = ?').get(date, req.params.number.toUpperCase());
  if (!t) throw new ApiError(404, '해당 대기 번호를 찾을 수 없습니다.');
  const to = req.body.status;
  if (NEXT[t.status] !== to) throw new ApiError(400, `${STATUS_KO[t.status]} 상태에서 ${STATUS_KO[to] || to}(으)로 바꿀 수 없습니다.`);
  const col = to === 'CALLED' ? 'called_at' : 'done_at';
  db.prepare(`UPDATE tickets SET status = ?, ${col} = ? WHERE id = ?`).run(to, now(), t.id);
  res.json(ticketDetail(db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id)));
});

// ── 운영자: 영업 종료 후 내역 (빵별 예약 수량 + 대기번호별 최종 상태) ──
app.get('/api/admin/report', requireAdmin, (req, res) => {
  const date = req.query.date || today();
  const breads = db.prepare(`
    SELECT b.id, b.name,
      COALESCE((SELECT SUM(p.qty) FROM productions p WHERE p.bread_id = b.id AND p.biz_date = @d), 0) AS produced,
      COALESCE(SUM(CASE WHEN t.channel = 'APP' THEN r.qty END), 0) AS reservedApp,
      COALESCE(SUM(CASE WHEN t.channel = 'ONSITE' THEN r.qty END), 0) AS reservedOnsite,
      COALESCE(SUM(r.qty), 0) AS reservedTotal,
      b.remaining
    FROM breads b
    LEFT JOIN reservations r ON r.bread_id = b.id
      AND r.ticket_id IN (SELECT id FROM tickets WHERE biz_date = @d)
    LEFT JOIN tickets t ON t.id = r.ticket_id
    GROUP BY b.id ORDER BY b.id`).all({ d: date });
  const tickets = db.prepare('SELECT * FROM tickets WHERE biz_date = ? ORDER BY id').all(date).map(ticketDetail);
  const summary = { total: tickets.length, waiting: 0, called: 0, done: 0 };
  tickets.forEach((t) => { summary[t.status.toLowerCase()]++; });
  res.json({ date, breads, summary, tickets });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// 에러 처리
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message || '서버 오류' });
});

app.listen(PORT, () => console.log(`성심당 대기·픽업 서버 실행: http://localhost:${PORT}`));
