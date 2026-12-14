#!/bin/bash
# 이미 배포된 EC2 서버를 최신 코드로 업데이트 (EC2 Instance Connect에서 실행)
#   sudo bash /opt/sungsim/deploy/update.sh
# DB는 업데이트 전에 /var/lib/sungsim-backup-<시각> 으로 백업하고, 새 코드가 처음 켜질 때 자동 이관된다.
set -eux
systemctl stop sungsim
cp -a /var/lib/sungsim "/var/lib/sungsim-backup-$(date +%Y%m%d-%H%M%S)"
sudo -u sungsim git -C /opt/sungsim pull --ff-only
cd /opt/sungsim && sudo -u sungsim /usr/local/bin/npm ci --omit=dev
systemctl start sungsim
sleep 3
curl -fsS http://localhost/healthz && echo " UPDATE_DONE"
journalctl -u sungsim -n 8 --no-pager
