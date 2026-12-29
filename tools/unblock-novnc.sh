#!/usr/bin/env bash
# Usage: unblock-novnc.sh NOVNC_DIR
#
# Some ad blockers block every script named logging.js. noVNC imports one all
# over, so its page then stays empty. This renames it, and does nothing on a
# copy where that already happened.
set -euo pipefail

cd "$1"
[ -e core/util/logging.js ] || exit 0
find . \( -name .git -o -name node_modules \) -prune -o \
	-type f \( -name '*.js' -o -name '*.html' \) -exec sed -i 's#/logging\.js#/messages.js#g' {} +
# Last, so a rerun finishes an interrupted run.
mv core/util/logging.js core/util/messages.js
