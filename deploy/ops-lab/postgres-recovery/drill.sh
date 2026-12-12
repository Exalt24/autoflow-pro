#!/usr/bin/env bash
# LIFESPAN: permanent
# PostgreSQL backup and restore drill, all in Docker on one machine (postgres:17, named volumes):
#   1. a logical backup (pg_dump custom format) restored into a fresh server and compared row for row
#   2. WAL archiving plus a base backup, a "bad DELETE", and a point in time restore to just before it
#   3. the same restore with the target AFTER the mistake, which must replay the DELETE (the control)
# Needs Docker. Leaves nothing behind: containers and volumes are removed on exit.
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

IMAGE="${PG_IMAGE:-postgres:17}"
P=pgdrill
ROWS="${ROWS:-200000}"

step() { echo; echo "## $*"; }
cleanup() {
  docker rm -f ${P}-primary ${P}-logical ${P}-pitr ${P}-late > /dev/null 2>&1 || true
  docker volume rm -f ${P}-archive ${P}-backups ${P}-logical-data ${P}-pitr-data ${P}-late-data > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

psql_in() { docker exec -i "$1" psql -U postgres -v ON_ERROR_STOP=1 -At "${@:2}"; }
wait_ready() {
  for _ in $(seq 1 150); do
    docker exec "$1" pg_isready -U postgres -q 2> /dev/null && return 0
    sleep 0.3
  done
  echo "$1 did not become ready"; docker logs "$1" | tail -20; return 1
}
wait_promoted() {
  for _ in $(seq 1 200); do
    [ "$(psql_in "$1" -c 'select pg_is_in_recovery()' 2> /dev/null || echo t)" = "f" ] && return 0
    sleep 0.3
  done
  echo "$1 did not finish recovery"; docker logs "$1" | tail -30; return 1
}
fingerprint() { psql_in "$1" -c "select count(*)||' rows, md5 '||md5(string_agg(id::text||':'||amount::text||':'||status, ',' order by id)) from orders"; }

echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ)  $(docker run --rm --entrypoint postgres "$IMAGE" --version), ${ROWS} seed rows"

step "primary with WAL archiving on (archive_command copies each finished segment to a volume)"
docker volume create ${P}-archive > /dev/null
docker volume create ${P}-backups > /dev/null
docker run --rm -v ${P}-archive:/archive -v ${P}-backups:/backups alpine:3.20 chown 999:999 /archive /backups
docker run -d --name ${P}-primary -e POSTGRES_PASSWORD=drill \
  -v ${P}-archive:/archive -v ${P}-backups:/backups "$IMAGE" \
  -c wal_level=replica -c archive_mode=on -c archive_timeout=10 \
  -c "archive_command=test ! -f /archive/%f && cp %p /archive/%f" > /dev/null
wait_ready ${P}-primary
sleep 2; wait_ready ${P}-primary
psql_in ${P}-primary -c "create table orders (id bigint primary key, amount numeric(10,2) not null, status text not null, created_at timestamptz not null default now())" > /dev/null
psql_in ${P}-primary -c "insert into orders select g, (g % 997) + 0.25, (array['new','paid','shipped'])[1 + g % 3], now() from generate_series(1, ${ROWS}) g" > /dev/null
echo "primary: $(fingerprint ${P}-primary)"

step "1. logical backup, restored into a brand new server and compared"
docker exec ${P}-primary pg_dump -U postgres -Fc -f /backups/orders.dump postgres
docker exec ${P}-primary pg_restore --list /backups/orders.dump | grep -E "TABLE DATA|TABLE public orders" | head -3
docker volume create ${P}-logical-data > /dev/null
docker run -d --name ${P}-logical -e POSTGRES_PASSWORD=drill -v ${P}-logical-data:/var/lib/postgresql/data -v ${P}-backups:/backups "$IMAGE" > /dev/null
wait_ready ${P}-logical; sleep 2; wait_ready ${P}-logical
docker exec ${P}-logical pg_restore -U postgres -d postgres --exit-on-error /backups/orders.dump
echo "restored: $(fingerprint ${P}-logical)"
[ "$(fingerprint ${P}-logical)" = "$(fingerprint ${P}-primary)" ] && echo "logical restore matches the primary" || { echo "MISMATCH"; exit 1; }

step "2. base backup while the primary keeps running, then more writes, then a mistake"
docker exec ${P}-primary pg_basebackup -U postgres -D /backups/base -Fp -X none -c fast
echo "base backup: $(docker exec ${P}-primary sh -c 'ls /backups/base | wc -l') entries, backup_label present: $(docker exec ${P}-primary sh -c 'test -f /backups/base/backup_label && echo yes')"
psql_in ${P}-primary -c "insert into orders select g, 5.50, 'paid', now() from generate_series(${ROWS}+1, ${ROWS}+5000) g" > /dev/null
GOOD="$(fingerprint ${P}-primary)"
echo "before the mistake: ${GOOD}"
sleep 2
TARGET="$(psql_in ${P}-primary -c "select to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS.US')||'+00'")"
sleep 2
echo "recovery target (a moment before the mistake): ${TARGET}"
psql_in ${P}-primary -c "delete from orders where status = 'paid'" > /dev/null
echo "after the bad DELETE: $(fingerprint ${P}-primary)"
sleep 2
LATE="$(psql_in ${P}-primary -c "select to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS.US')||'+00'")"
sleep 1
# Recovery can only stop at a target time once a later commit record proves the time has passed.
psql_in ${P}-primary -c "create table marker (i int); insert into marker values (1)" > /dev/null
psql_in ${P}-primary -c "select pg_switch_wal()" > /dev/null
for _ in $(seq 1 60); do
  [ "$(psql_in ${P}-primary -c "select count(*) from pg_stat_archiver where last_archived_time > now() - interval '3 seconds'")" = "1" ] && break
  sleep 0.5
done
echo "archived WAL segments: $(docker exec ${P}-primary sh -c 'ls /archive | grep -vc history')"

restore_to() { # name target
  local name="$1" target="$2"
  docker volume create ${P}-"$name"-data > /dev/null
  docker run --rm -v ${P}-"$name"-data:/restore -v ${P}-backups:/backups -v ${P}-archive:/archive "$IMAGE" bash -c "
    cp -a /backups/base/. /restore/ &&
    rm -f /restore/postmaster.pid &&
    printf \"restore_command = 'cp /archive/%%f %%p'\nrecovery_target_time = '${target}'\nrecovery_target_action = 'promote'\n\" >> /restore/postgresql.auto.conf &&
    touch /restore/recovery.signal && chown -R postgres:postgres /restore && chmod 700 /restore"
  docker run -d --name ${P}-"$name" -e POSTGRES_PASSWORD=drill -v ${P}-"$name"-data:/var/lib/postgresql/data -v ${P}-archive:/archive "$IMAGE" > /dev/null
  wait_ready ${P}-"$name"
  wait_promoted ${P}-"$name"
}

step "3. point in time restore to just before the mistake"
restore_to pitr "$TARGET"
echo "restored:  $(fingerprint ${P}-pitr)"
echo "expected:  ${GOOD}"
[ "$(fingerprint ${P}-pitr)" = "${GOOD}" ] && echo "point in time restore matches the state before the DELETE" || { echo "MISMATCH"; exit 1; }
docker logs ${P}-pitr 2>&1 | grep -E "recovery stopping before|recovery stopping|database system is ready to accept connections" | head -3

step "4. control: the same restore aimed AFTER the mistake must replay the DELETE"
restore_to late "$LATE"
echo "restored:  $(fingerprint ${P}-late)"
[ "$(fingerprint ${P}-late)" = "$(fingerprint ${P}-primary)" ] && echo "control passed: a target after the DELETE reproduces the damaged table" || { echo "control failed"; exit 1; }

step "5. basic performance on the restored copy: a slow query, its plan, an index, the plan again"
Q="select count(*) from orders where status = 'shipped' and amount > 990"
plan() { psql_in ${P}-logical -c "explain (analyze, costs off, summary on) ${Q}" | grep -E "Scan|Execution Time" | sed 's/^ *//'; }
psql_in ${P}-logical -c "analyze orders" > /dev/null
echo "before the index:"; before="$(plan)"; echo "$before"
echo "$before" | grep -q "Seq Scan" || { echo "expected a sequential scan before the index"; exit 1; }
psql_in ${P}-logical -c "create index orders_status_amount on orders (status, amount)" > /dev/null
psql_in ${P}-logical -c "analyze orders" > /dev/null
echo "after the index:"; after="$(plan)"; echo "$after"
echo "$after" | grep -q "Index" || { echo "expected an index scan after the index"; exit 1; }
echo "(the index also costs disk and slows writes: $(psql_in ${P}-logical -c "select pg_size_pretty(pg_relation_size('orders_status_amount'))") for this one)"

echo; echo "postgres recovery drill passed"
