#!/usr/bin/env bash
# Carries out the "Mettre à jour" button of /admin > Système. Run it from cron every minute,
# as the NAS user (no root needed, the user must be in the "docker" group):
#
#   * * * * * /opt/mamarmiton/app/server/ops/update-watch.sh /srv/dev-disk-by-uuid-XXXX/mamarmiton-backups
#
# The argument is the same USB backups folder as backup-cron.sh: the snapshot taken before each
# update is copied next to it. Without it the snapshot stays only in DATA_DIR/backups.
# Each pass lasts about a minute and looks for a request every few seconds. It also looks at
# GitHub on its own every 6 hours, but only installs when an admin asks for it.
# Details: mamarmiton_server/updater.py. Log: /opt/mamarmiton/update.log.

[ -r "${MAMARMITON_OPS_ENV:-/opt/mamarmiton/ops.env}" ] && . "${MAMARMITON_OPS_ENV:-/opt/mamarmiton/ops.env}"

APP_DIR="${APP_DIR:-/opt/mamarmiton/app/server}"
export DATA_DIR="${DATA_DIR:-/opt/mamarmiton/data}"
export COMPOSE_PROJECT="${COMPOSE_PROJECT:-server}"
export UPDATE_LOG="${UPDATE_LOG:-/opt/mamarmiton/update.log}"
# the user account has no home directory, so Docker needs a writable config dir
# a private folder: a shared, predictable /tmp path could be prepared by another account with its own config.json
export DOCKER_CONFIG="${DOCKER_CONFIG:-/opt/mamarmiton/.docker-$(id -u)}"  # one per account (cron may be root)
mkdir -p -m 700 "$DOCKER_CONFIG"

# keep the log small
if [ -f "$UPDATE_LOG" ] && [ "$(stat -c %s "$UPDATE_LOG")" -gt 1048576 ]; then
  tail -n 2000 "$UPDATE_LOG" > "$UPDATE_LOG.tmp" && mv "$UPDATE_LOG.tmp" "$UPDATE_LOG"
fi

USB="${1:-${USB_DIR:-}}"
# exec: python reads the whole updater before it runs, so a "git merge" that rewrites
# this repository during an update cannot break the running pass
cd "$APP_DIR" && exec env PYTHONPATH="$APP_DIR" python3 -m mamarmiton_server.updater \
  --app-dir "$APP_DIR" ${USB:+--usb "$USB"}
