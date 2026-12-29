#!/usr/bin/env bash
# Usage: unblock-novnc.sh NOVNC_DIR
#
# Some ad blockers block every script named logging.js. noVNC imports one all
# over, so its page then stays empty. This renames it, and does nothing on a
# copy where that already happened.
set -euo pipefail

cd "$1"
[ -e core/util/logging.js ] || exit 0
grep -rl --include='*.js' --include='*.html' --exclude-dir=.git --exclude-dir=node_modules '/logging\.js' . |
	xargs sed -i 's#/logging\.js#/messages.js#g'
mv core/util/logging.js core/util/messages.js
