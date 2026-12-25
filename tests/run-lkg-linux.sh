#!/bin/sh
set -eu
mkdir -p /tmp/lkg-run
tar -C /work --exclude=./node_modules -cf - . | tar -C /tmp/lkg-run -xf -
cp -a /work/node_modules /tmp/lkg-run/node_modules
# Overlay the image's production modules, including native SQLite.
cp -a /usr/src/app/node_modules/. /tmp/lkg-run/node_modules/
cd /tmp/lkg-run
export NODE_OPTIONS="--require=$PWD/tests/fixtures/lkg/offline-network.cjs"
export LKG_FIXTURE_ROOT="$PWD/fixtures-frozen"
echo '=== Platform ==='
uname -m
node -v
node -e 'console.log("gtfs",require("gtfs/package.json").version,"sqlite",require("better-sqlite3/package.json").version);console.log(new (require("better-sqlite3"))(":memory:").prepare("select 1 n").get())'
fail=0
run() {
 echo "=== $* ==="
 if "$@"; then echo '=== PASS ==='; else code=$?; echo "=== FAIL $code ==="; fail=1; fi
}
run node tests/cli-no-connection.cjs
run node tests/swap-real-faults.cjs
run node --require "$PWD/tests/fixtures/lkg/jest-resolver-offline.cjs" node_modules/jest/bin/jest.js --runInBand --forceExit
run node --test tests/external-static-guards.test.cjs tests/external-static-lkg.test.cjs
run node tests/external-static-full-chain.cjs
exit "$fail"
