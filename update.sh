#!/bin/sh
# Linux, host Nginx and the stock UsageFleet docker-compose.yml.
set -eu
cd "$(dirname "$0")"
umask 077

config=/etc/nginx/conf.d/usagefleet-upstream.conf
socket=/run/usagefleet-nginx.sock
nginx_config() {
    cat <<EOF
upstream usagefleet_backend { server 127.0.0.1:$1; }
server {
    listen unix:$socket;
    location = /active { return 200 "$1"; }
    location = /api/health { proxy_pass http://usagefleet_backend; }
}
EOF
}

if [ "${1:-}" = --nginx-config ]; then
    nginx_config 3000
    exit
fi

[ "$#" -eq 0 ] || { echo "Usage: $0 [--nginx-config]" >&2; exit 2; }
exec 9>/run/lock/usagefleet-update.lock
flock -n 9 || exit 0
exec >>update.log 2>&1
log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
fail() { log "$*"; exit 1; }

# Compose keeps both services in the original project and on the same DB network.
compose() {
    docker compose -f docker-compose.yml -f - "$@" <<'YAML'
services:
  web-green:
    extends:
      file: docker-compose.yml
      service: web
    ports: !override
      - "127.0.0.1:3001:3000"
YAML
}

probe() { curl --noproxy '*' -fsS --max-time 2 --unix-socket "$socket" "http://localhost/$1"; }
wait_for_proxy() {
    for _ in $(seq 1 15); do
        probe api/health >/dev/null && return 0
        sleep 1
    done
    return 1
}
route() {
    tmp=$(mktemp "$config.XXXXXX") || return 1
    nginx_config "$1" >"$tmp" && mv -f "$tmp" "$config" &&
        nginx -t && nginx -s reload || return 1
    for _ in $(seq 1 50); do
        [ "$(probe active)" = "$1" ] && return 0
        sleep 0.1
    done
    return 1
}

port=$(probe active) || fail "Check the Nginx configuration and $socket"
case "$port" in
    3000) live=web; next=web-green; next_port=3001 ;;
    3001) live=web-green; next=web; next_port=3000 ;;
    *) fail "Unexpected Nginx backend: $port" ;;
esac
old=$(compose ps -a -q "$live")
[ -n "$old" ] || fail "Missing active service $live"
spare=$(compose ps -a -q "$next")

# Nginx may have switched immediately before a reboot or an interrupted stop.
# Finish that handoff before deciding that the installed image is up to date.
if [ "$(docker inspect -f '{{.State.Paused}}' "$old")" = true ]; then
    if [ -n "$spare" ]; then docker stop "$spare"; fi
    docker unpause "$old"
fi
probe api/health >/dev/null || fail "Active backend on $port failed its health check"
# On-disk and loaded configs can differ if a previous reload was interrupted.
nginx_config "$port" | cmp -s - "$config" || route "$port" || fail "Cannot reconcile Nginx config"
if [ -n "$spare" ]; then docker rm -f "$spare"; fi

compose pull -q "$next"
new=$(docker image inspect -f '{{.Id}}' ghcr.io/rokartur/usagefleet:latest)
[ "$(docker inspect -f '{{.Image}}' "$old")" != "$new" ] || exit 0

mkdir -p backups
dump="backups/usagefleet-$(date +%F-%H%M%S).dump"
partial=$(mktemp "$dump.XXXXXX")
candidate=
switching=false
cleanup() {
    rc=$?
    trap - EXIT HUP INT TERM
    rm -f "$partial"
    if [ "$rc" -ne 0 ]; then
        log "Update failed. Backup path: $dump"
        if "$switching"; then
            # Keep both containers if Nginx cannot confirm which one is live.
            if [ "$(docker inspect -f '{{.State.Status}}' "$candidate")" = running ]; then
                docker pause "$candidate" || true
            fi
            if ! docker start "$old" || ! route "$port" || ! wait_for_proxy; then
                [ -z "$candidate" ] || docker unpause "$candidate" || true
                log "Rollback needs attention. Inspect Nginx and both containers."
                exit 1
            fi
        fi
        if [ -n "$candidate" ]; then docker rm -f "$candidate"; fi
    fi
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

compose exec -T db sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$partial"
mv "$partial" "$dump"
log "Starting $next with $new. Backup: $dump"
# --no-deps keeps the running database and its volume in place.
compose up -d --no-deps --pull never "$next"
candidate=$(compose ps -a -q "$next")
[ -n "$candidate" ] || fail "Compose did not create $next"
[ "$(docker inspect -f '{{.Image}}' "$candidate")" = "$new" ] || fail "Unexpected image for $next"
[ "$(compose port "$next" 3000)" = "127.0.0.1:$next_port" ] || fail "Unexpected published port"
for _ in $(seq 1 90); do
    status=$(docker inspect -f '{{.State.Status}}/{{.State.Health.Status}}' "$candidate")
    case "$status" in
        running/healthy) break ;;
        running/starting) sleep 2 ;;
        *) fail "$next failed its health check ($status)" ;;
    esac
done
[ "$status" = running/healthy ] || fail "$next timed out waiting for Docker health"
curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$next_port/api/health" >/dev/null

# New Nginx workers can queue connections while the old process finishes.
# Two processes handling pool requests could refresh the same OAuth token.
docker pause "$candidate"
switching=true
route "$next_port" || fail "Nginx did not confirm the switch to $next_port"
docker stop -t 10 "$old"
docker unpause "$candidate"
wait_for_proxy || fail "Health check through Nginx failed"
switching=false
candidate=
docker rm "$old"
log "Healthy on $next_port. Removed $old"
# Only complete UsageFleet dumps count toward the seven retained backups.
set -- backups/usagefleet-*.dump
while [ "$#" -gt 7 ]; do
    rm -- "$1"
    shift
done
