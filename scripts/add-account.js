// 지점·운영자 계정 추가 (향후 다른 지점 확장용)
// 사용법: node scripts/add-account.js <지점코드> <지점이름> <아이디> <비밀번호>
//   예)   DB_PATH=/var/lib/sungsim/sungsim.db node scripts/add-account.js dcc "성심당 DCC점" dcc 'S0me-Pass!'
// 지점이 없으면 새로 만들고(빵별 재고 0개로 준비), 그 지점에 운영자 계정을 추가한다.
const { db, hashPassword } = require('../db');

const [code, name, username, password] = process.argv.slice(2);
if (!code || !name || !username || !password) {
  console.error('사용법: node scripts/add-account.js <지점코드> <지점이름> <아이디> <비밀번호>');
  process.exit(1);
}
if (password.length < 8) { console.error('비밀번호는 8자 이상이어야 합니다.'); process.exit(1); }

db.transaction(() => {
  let store = db.prepare('SELECT * FROM stores WHERE code = ?').get(code);
  if (!store) {
    const id = db.prepare('INSERT INTO stores (code, name) VALUES (?, ?)').run(code, name).lastInsertRowid;
    store = { id, code, name };
    console.log(`지점 추가: #${id} ${name} (${code})`);
  }
  db.prepare('INSERT OR IGNORE INTO store_stock (store_id, bread_id, remaining) SELECT ?, id, 0 FROM breads').run(store.id);
  const { salt, hash } = hashPassword(password);
  db.prepare('INSERT INTO admin_users (store_id, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(store.id, username, salt, hash, new Date().toISOString());
  console.log(`계정 추가: ${username} → ${store.name}`);
  console.log(`손님 화면 주소: /?store=${store.id}`);
})();
