# 성심당 빵 대기·픽업 서비스

손님은 휴대전화 브라우저로 빵을 예약하고 대기 번호를 받고, 직원은 현장 손님도 같은 대기열에 등록해 순서대로 호출·수령 처리한다.

- 손님 화면: `/` (모바일 웹)
- 운영자 화면: `/admin.html` (PIN 로그인, 기본 1234 — 환경변수 `ADMIN_PIN`)
- 구성: Node.js(Express) + SQLite(파일 DB) / AWS EC2 1대 (systemd로 상시 실행)
- 배포 URL: 손님 http://52.63.140.105/ · 운영자 http://52.63.140.105/admin.html
- 시스템 구성도: docs/architecture.png (설명: docs/architecture.html)

## 로컬 실행
```
npm install
npm start      # http://localhost:3000
```

## 배포
`deploy/user-data.sh`를 EC2(Amazon Linux 2023) 생성 시 사용자 데이터에 붙여넣는다.

## API
| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | /api/breads | 빵 목록·남은 수량·품절 |
| POST | /api/tickets | (손님) 모의 결제 후 대기 등록+예약 → A-번호 |
| GET | /api/tickets/:number | (손님) 상태·내 앞 대기 인원 |
| POST | /api/admin/production | (운영자) 회차 생산 수량 등록 |
| POST | /api/admin/tickets | (운영자) 현장 손님 등록+예약 → B-번호 |
| GET | /api/admin/queue | (운영자) 통합 대기열 |
| PATCH | /api/admin/tickets/:number | (운영자) 대기→호출→수령 완료 |
| GET | /api/admin/report?date= | (운영자) 영업 종료 내역 |
