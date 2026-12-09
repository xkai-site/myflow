#!/usr/bin/env bash
# Run one local Linux sample of shared CI host preparation + plugin validation.
# Use the same pre-warmed npm download cache and separate scratch directories.
set -euo pipefail
plugin=$(realpath "$1")
mode=$2
export npm_config_cache="$(realpath "$3")" npm_config_offline=true
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/host" "$root/package" "$root/home"
cp -R "$plugin"/{extensions,src,test,package.json,package-lock.json,tsconfig.json} "$root/package/"
export HOME="$root/home" PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1
export npm_config_loglevel=warn
if [[ "$mode" == before ]]; then
  /usr/bin/time -f 'pi_host=%e' npm install --prefix "$root/host" --no-audit --no-fund \
    @earendil-works/pi-coding-agent@1.8.0 typescript@5.9.3 @types/node@24 >&2
elif [[ "$mode" == after ]]; then
  cp "$4"/{package.json,package-lock.json} "$root/host/"
  /usr/bin/time -f 'pi_host=%e' npm ci --prefix "$root/host" --no-audit --no-fund >&2
else
  printf 'Use before or after\n' >&2
  exit 2
fi
export PI_SDK="$root/host/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
export PI_TSC="$root/host/node_modules/typescript/bin/tsc"
cd "$root/package"
/usr/bin/time -f 'plugin_fixture=%e' npm ci --legacy-peer-deps --ignore-scripts --allow-remote=none --no-audit --no-fund >&2
/usr/bin/time -f 'unit=%e' npm test > "$root/unit.log" || { tail -100 "$root/unit.log" >&2; exit 1; }
/usr/bin/time -f 'git_host=%e' npm run test:host > "$root/host.log" || { tail -100 "$root/host.log" >&2; exit 1; }
/usr/bin/time -f 'typecheck=%e' npm run typecheck > "$root/types.log" || { tail -100 "$root/types.log" >&2; exit 1; }
for log in "$root"/{unit,host,types}.log; do
  grep -E '(^[ℹ#].* (pass|fail) |^OpenAI Usage)' "$log" || true
done
