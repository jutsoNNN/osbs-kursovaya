#!/usr/bin/env bash
# Локальная сквозная проверка без systemd: поднимает API и worker во временном каталоге.
# Запуск: FIXTURES=<каталог с manifest.json и delivery.zip> bash tests/e2e-local.sh
set -u
cd "$(dirname "$0")/.."
FIX=${FIXTURES:-tests/fixtures/case14}
export DATA_DIR=$(mktemp -d) SERVE_PUBLIC=0 PORT=3100 HOST=127.0.0.1
U=http://127.0.0.1:$PORT
LOG=$(mktemp -d)
PASS=0; FAIL=0
ok()  { echo "  [OK]   $1"; PASS=$((PASS+1)); }
bad() { echo "  [FAIL] $1"; FAIL=$((FAIL+1)); }
expect() { [ "$2" = "$3" ] && ok "$1 ($2)" || bad "$1: ожидалось $3, получено $2"; }
js() { node -pe "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); $1"; }

start_api()    { node server.mjs >>$LOG/api.log 2>&1 & API=$!; }
start_worker() { MAX_CONCURRENT_JOBS=$1 TEST_DELAY_MS=$2 node worker.mjs >>$LOG/worker.log 2>&1 & WORKER=$!; }
stop_all() { kill $API $WORKER 2>/dev/null; wait 2>/dev/null; }
wait_http() { for i in $(seq 40); do curl -sf $U/api/health >/dev/null && return; sleep 0.25; done; }
submit() { curl -s -F 'params={}' -F files=@$FIX/manifest.json -F files=@$FIX/delivery.zip $U/api/jobs | js d.id; }
state()  { curl -s $U/api/jobs/$1 | js d.state; }
code()   { curl -s -o /dev/null -w '%{http_code}' "$@"; }
wait_state() { for i in $(seq 80); do [ "$(state $1)" = "$2" ] && return 0; sleep 0.25; done; return 1; }
max_running() { # наблюдать $1 секунд, вернуть максимум одновременно running
  local max=0 end=$((SECONDS+$1))
  while [ $SECONDS -lt $end ]; do
    n=$(curl -s $U/api/jobs | js "d.jobs.filter(j=>j.state==='running').length")
    [ "$n" -gt "$max" ] && max=$n; sleep 0.2
  done; echo $max
}

echo "== A. Ошибки приёма"
start_api; start_worker 1 0; wait_http
expect "params не JSON -> 400"        "$(code -F 'params={bad' -F files=@$FIX/manifest.json -F files=@$FIX/delivery.zip $U/api/jobs)" 400
expect "лишний параметр -> 400"       "$(code -F 'params={"x":1}' -F files=@$FIX/manifest.json -F files=@$FIX/delivery.zip $U/api/jobs)" 400
expect "один файл -> 400"             "$(code -F 'params={}' -F files=@$FIX/manifest.json $U/api/jobs)" 400
args=(); for i in $(seq 11); do args+=(-F files=@$FIX/manifest.json); done
expect "11 файлов -> 400"             "$(code "${args[@]}" $U/api/jobs)" 400
head -c 11534336 /dev/zero > $LOG/big.bin
expect "файл 11 MiB -> 413"           "$(code -F files=@$FIX/manifest.json -F files=@$LOG/big.bin $U/api/jobs)" 413
expect "неизвестный номер -> 404"     "$(code $U/api/jobs/nope)" 404
expect "id с .. -> 404"               "$(code "$U/api/jobs/..%2F..%2Fetc")" 404
ID=$(submit); wait_state $ID succeeded && ok "обычное задание succeeded" || bad "обычное задание не завершилось"
expect "скачивание результата"        "$(code $U/api/jobs/$ID/results/verification.json)" 200
expect "чужой путь результата -> 404" "$(code "$U/api/jobs/$ID/results/..%2Finput%2F1.bin")" 404
expect "каталоги отклонённых заявок убраны" "$(ls $DATA_DIR/jobs | wc -l)" 1
echo not-a-zip > $LOG/bad.zip
BAD=$(curl -s -F files=@$FIX/manifest.json -F files=@$LOG/bad.zip $U/api/jobs | js d.id)
wait_state $BAD failed && expect "битый ZIP -> failed/zip_invalid" "$(curl -s $U/api/jobs/$BAD | js d.error.code)" zip_invalid || bad "битый ZIP не стал failed"
stop_all

echo "== B. Лимит 1: три задания, не более одного running"
start_api; start_worker 1 2000; wait_http
for i in 1 2 3; do submit >/dev/null; done
expect "максимум одновременно running" "$(max_running 8)" 1
expect "все задания завершились" "$(curl -s $U/api/jobs | js "d.jobs.filter(j=>['succeeded','failed'].includes(j.state)).length")" 5
stop_all

echo "== C. Лимит 2: не более двух running, API отвечает во время обработки"
start_api; start_worker 2 2000; wait_http
for i in 1 2 3; do submit >/dev/null; done
sleep 0.8; expect "API отвечает при обработке" "$(code $U/api/health)" 200
expect "максимум одновременно running" "$(max_running 6)" 2
stop_all

echo "== D. Авария worker (kill -9) при непустой очереди"
start_api; start_worker 1 5000; wait_http
A=$(submit); B=$(submit)
wait_state $A running && ok "A перешло в running" || bad "A не стало running"
kill -9 $WORKER; sleep 0.5
expect "API показывает очередь без worker" "$(state $B)" queued
start_worker 1 1000; sleep 1.5
expect "A -> failed/interrupted" "$(curl -s $U/api/jobs/$A | js d.error.code)" interrupted
wait_state $B succeeded && ok "B из очереди выполнено после запуска worker" || bad "B не выполнено"
stop_all

echo "== E. Перезапуск только API во время обработки"
start_api; start_worker 1 3000; wait_http
A=$(submit); wait_state $A running
kill $API; wait $API 2>/dev/null; sleep 0.5; start_api; wait_http
wait_state $A succeeded && ok "задание завершилось, API перезапущен" || bad "задание потеряно"
expect "результат доступен" "$(code $U/api/jobs/$A/results/verification.json)" 200
stop_all

echo "== F. 15 одновременных отправок: ни одно задание не должно упасть из-за порядка файлов"
export DATA_DIR=$(mktemp -d)   # чистая база: считаем только эти 15 заданий
start_api; start_worker 2 0; wait_http
for i in $(seq 15); do submit >/dev/null & done; wait $(jobs -p | grep -v "^$API$" | grep -v "^$WORKER$") 2>/dev/null
sleep 4
expect "succeeded из 15" "$(curl -s $U/api/jobs | js "d.jobs.filter(j=>j.state==='succeeded').length")" 15
expect "failed из 15" "$(curl -s $U/api/jobs | js "d.jobs.filter(j=>j.state==='failed').length")" 0
stop_all

echo; echo "Итого: OK=$PASS FAIL=$FAIL (журналы: $LOG)"
grep -h '"event":"job_' $LOG/worker.log | head -5
[ $FAIL -eq 0 ]
