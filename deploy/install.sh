#!/usr/bin/env bash
# Установка выпуска на учебную Ubuntu-машину. Запуск из корня проекта: sudo bash deploy/install.sh
# Повторный запуск заменяет код выпуска целиком; данные в /var/lib/filelab и /etc/filelab.env сохраняются.
set -euo pipefail
[[ ${EUID} -eq 0 ]] || { echo 'Запустите: sudo bash deploy/install.sh' >&2; exit 1; }
SRC=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ -x /usr/local/bin/node ]] || { echo 'Нет /usr/local/bin/node: установите Node.js по руководству.' >&2; exit 1; }
command -v nginx >/dev/null && command -v curl >/dev/null

for f in server.mjs worker.mjs package.json package-lock.json VERSION \
         src/config.mjs src/db.mjs src/log.mjs src/verify.mjs src/run-job.mjs \
         public/index.html public/app.js \
         deploy/filelab-api.service deploy/filelab-worker.service deploy/filelab.nginx deploy/filelab.env; do
  [[ -f "$SRC/$f" ]] || { echo "Не найден файл выпуска: $f" >&2; exit 1; }
done

id filelab >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/filelab --shell /usr/sbin/nologin filelab
install -d -m 750 -o filelab -g filelab /var/lib/filelab

# 1. Собрать новый выпуск рядом со старым
NEW=/opt/filelab.new
rm -rf "$NEW"; install -d -m 755 "$NEW"
cp -r "$SRC"/server.mjs "$SRC"/worker.mjs "$SRC"/package.json "$SRC"/package-lock.json "$SRC"/VERSION "$SRC"/src "$NEW"/
(cd "$NEW" && npm ci --omit=dev --no-audit --no-fund)
chown -R root:root "$NEW"; chmod -R u+rwX,go+rX,go-w "$NEW"
(cd "$NEW" && find server.mjs worker.mjs package.json package-lock.json VERSION src -type f | sort | xargs sha256sum > SHA256SUMS)

# 2. Остановить службы, заменить каталог выпуска, статику и конфигурацию
systemctl stop filelab-api filelab-worker 2>/dev/null || true
rm -rf /opt/filelab.old
[[ -d /opt/filelab ]] && mv /opt/filelab /opt/filelab.old
mv "$NEW" /opt/filelab
rm -rf /opt/filelab.old

install -d -m 755 -o root -g root /var/www/filelab
find /var/www/filelab -mindepth 1 -delete
cp -r "$SRC"/public/. /var/www/filelab/
chown -R root:root /var/www/filelab; chmod -R u+rwX,go+rX,go-w /var/www/filelab

[[ -f /etc/filelab.env ]] || install -m 600 -o root -g root "$SRC/deploy/filelab.env" /etc/filelab.env
install -m 644 -o root -g root "$SRC/deploy/filelab-api.service" /etc/systemd/system/filelab-api.service
install -m 644 -o root -g root "$SRC/deploy/filelab-worker.service" /etc/systemd/system/filelab-worker.service
install -m 644 -o root -g root "$SRC/deploy/filelab.nginx" /etc/nginx/sites-available/filelab
[[ -L /etc/nginx/sites-enabled/default ]] && unlink /etc/nginx/sites-enabled/default
ln -sfn /etc/nginx/sites-available/filelab /etc/nginx/sites-enabled/filelab
nginx -t

# 3. Запуск
systemctl daemon-reload
systemctl enable --now filelab-api filelab-worker nginx
systemctl restart filelab-api filelab-worker
systemctl reload nginx

for _ in {1..30}; do
  if curl --max-time 1 --fail --silent http://127.0.0.1/api/health >/dev/null; then
    echo "Выпуск $(cat /opt/filelab/VERSION) установлен:"
    curl -fsS http://127.0.0.1/api/health; echo
    exit 0
  fi
  sleep 1
done
echo 'Службы установлены, но HTTP не отвечает. Смотрите: journalctl -u filelab-api -n 50 --no-pager; nginx -t' >&2
exit 1
