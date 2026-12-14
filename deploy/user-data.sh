#!/bin/bash
# ─────────────────────────────────────────────────────────────
# 성심당 빵 대기·픽업 서비스 - EC2 자동 설치 스크립트 (Amazon Linux 2023)
# EC2 인스턴스 시작 시 [고급 세부 정보] > [사용자 데이터]에 그대로 붙여넣기
# 설치 로그: /var/log/sungsim-setup.log
# ─────────────────────────────────────────────────────────────
REPO_URL="https://github.com/syh0o2zzz-droid/sungsim-pickup.git"
ADMIN_USER="bonjeom"        # 본점 운영자 아이디 (최초 실행 시 생성)
ADMIN_PASSWORD="sungsim1956" # 본점 운영자 초기 비밀번호 (원하면 변경)
NODE_VER="v22.23.5"

exec > /var/log/sungsim-setup.log 2>&1
set -eux

# 1) 필요한 패키지 + Node.js 22
dnf install -y git tar xz gcc-c++ make python3
ARCH=$(uname -m); [ "$ARCH" = "aarch64" ] && NARCH=arm64 || NARCH=x64
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NARCH}.tar.xz" -o /tmp/node.tar.xz
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1

# 2) 앱 내려받기 + 의존성 설치
id sungsim || useradd --system --create-home --shell /sbin/nologin sungsim
rm -rf /opt/sungsim
git clone --depth 1 "$REPO_URL" /opt/sungsim
cd /opt/sungsim
/usr/local/bin/npm ci --omit=dev
chown -R sungsim:sungsim /opt/sungsim

# 3) systemd 서비스 등록: 부팅 시 자동 시작, 죽으면 자동 재시작
#    DB 파일은 /var/lib/sungsim/sungsim.db (재시작·재부팅해도 유지)
cat > /etc/systemd/system/sungsim.service <<UNIT
[Unit]
Description=Sungsimdang bread waiting & pickup service
After=network-online.target
Wants=network-online.target

[Service]
User=sungsim
WorkingDirectory=/opt/sungsim
Environment=PORT=80
Environment=INIT_ADMIN_USER=${ADMIN_USER}
Environment=INIT_ADMIN_PASSWORD=${ADMIN_PASSWORD}
Environment=DB_PATH=/var/lib/sungsim/sungsim.db
StateDirectory=sungsim
AmbientCapabilities=CAP_NET_BIND_SERVICE
ExecStart=/usr/local/bin/node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now sungsim
sleep 3
curl -fsS http://localhost/healthz && echo "SETUP_DONE"
