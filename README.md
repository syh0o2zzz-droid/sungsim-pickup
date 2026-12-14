# 성심당 빵 대기·픽업 서비스

손님은 휴대전화 브라우저로 빵을 예약하고 대기 번호를 받고, 직원은 현장 손님도 같은 대기열에 등록해 순서대로 호출·수령 처리한다.

- 손님 화면: `/` (모바일 웹)
- 운영자 화면: `/admin.html` — 지점별 계정(아이디·비밀번호) 로그인. 본점 기본 계정 `bonjeom` / `sungsim1956`
  (최초 실행 시 생성, 환경변수 `INIT_ADMIN_USER`, `INIT_ADMIN_PASSWORD`로 변경 가능)
- 구성: Node.js(Express) + SQLite(파일 DB) / AWS EC2 1대 (systemd로 상시 실행)
- 배포 URL: 손님 http://52.63.140.105/ · 운영자 http://52.63.140.105/admin.html
- 시스템 구성도: docs/architecture.png (설명: docs/architecture.html)

## 현장 전용 수량 (피크 시간 대비)
빵별로 남은 수량 중 일부를 현장 전용으로 떼어 둔다. 앱 손님은 `남은 수량 − 현장 전용`까지만 예약할 수 있고,
현장 손님은 현장 전용분을 먼저 쓰고 모자라면 나머지도 쓴다. 운영자 화면에서 빵별 현장 비율(%)과 현장 전용 수량을 관리한다.

## 전화번호로 대기 조회
대기 번호(A-앱 / B-현장)는 그대로 두고, 조회만 전화번호로도 할 수 있다. 앱 예약은 결제 단계에서 휴대전화 번호 필수,
현장 손님은 직원이 선택 입력한다. 화면과 API 응답에는 `010-****-5678`처럼 가린 번호만 나가고, 조회는 POST로 보낸다.

## 로컬 실행
```
npm install
npm start      # http://localhost:3000
```

## 지점·계정 추가 (다지점 확장)
```
DB_PATH=/var/lib/sungsim/sungsim.db node scripts/add-account.js <지점코드> <지점이름> <아이디> <비밀번호>
```
손님 화면은 `/?store=<지점번호>`로 지점을 구분한다 (기본: 1번 본점).

## 배포
- 새 서버: `deploy/user-data.sh`를 EC2(Amazon Linux 2023) 생성 시 사용자 데이터에 붙여넣는다.
- 기존 서버 업데이트: `sudo bash /opt/sungsim/deploy/update.sh` (DB 백업 후 갱신, 기존 데이터 자동 이관)

## API
| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | /api/stores | 지점 목록 |
| GET | /api/breads?store= | 빵 목록·남은 수량·품절 |
| POST | /api/admin/login | 지점 계정 로그인 → 토큰 |
| POST | /api/admin/logout | 로그아웃 |
| POST | /api/tickets | (손님) 전화번호·모의 결제 후 대기 등록+예약 → A-번호 |
| GET | /api/tickets/:number?store= | (손님) 상태·내 앞 대기 인원 |
| POST | /api/tickets/lookup | (손님) 전화번호로 오늘의 대기 번호 조회 `{phone, store}` |
| POST | /api/admin/production | (운영자) 회차 생산 수량 등록 |
| POST | /api/admin/tickets | (운영자) 현장 손님 등록+예약 → B-번호 |
| PUT | /api/admin/onsite | (운영자) 빵별 현장 비율·현장 전용 수량 설정 |
| GET | /api/admin/queue | (운영자) 통합 대기열 |
| PATCH | /api/admin/tickets/:number | (운영자) 대기→호출→수령 완료 |
| GET | /api/admin/report?date= | (운영자) 영업 종료 내역 |

운영자 API(`/api/admin/*`)는 `Authorization: Bearer <토큰>`이 필요하며, 로그인한 계정의 지점 데이터만 다룬다.
