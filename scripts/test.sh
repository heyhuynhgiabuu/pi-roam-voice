#!/usr/bin/env bash
# Type checks and tests a temporary copy against an installed Pi Roam runtime.
# Usage: PI_ROAM_MODULES=<node_modules holding @earendil-works/pi-roam> PI_ROAM_NODE=<node 26> bash scripts/test.sh
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
default_modules="/Applications/Pi Roam.app/Contents/Resources/runtime/pi-roam/node_modules"
if [ -z "${PI_ROAM_MODULES:-}" ] && [ -d "$default_modules" ]; then
	PI_ROAM_MODULES="$default_modules"
fi
: "${PI_ROAM_MODULES:?set it to the node_modules folder that holds @earendil-works/pi-roam}"

default_node="/Applications/Pi Roam.app/Contents/Resources/runtime/node/bin/node"
if [ -n "${PI_ROAM_NODE:-}" ]; then
	node="$PI_ROAM_NODE"
elif [ -x "$default_node" ]; then
	node="$default_node"
else
	node="node"
fi

tsc_bin="${TSC:-$(command -v tsc || ([ -x /opt/homebrew/bin/tsc ] && echo /opt/homebrew/bin/tsc) || true)}"
if [ -z "$tsc_bin" ]; then
	echo "error: tsc not found (set TSC or install typescript on PATH)" >&2
	exit 1
fi

work="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$work"' EXIT
cp -R "$repo/." "$work/"
rm -rf "$work/.git" "$work/node_modules"
ln -s "$PI_ROAM_MODULES" "$work/node_modules"

cd "$work"
export WORK_VOICE_CONFIG="$work/.nonexistent-voice.json"
export WORK_BOTS_VOICE_CONFIG="$work/.nonexistent-bots-voice.json"

"$tsc_bin" -p . --noEmit
"$node" --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
	--test --test-timeout=120000 --test-force-exit "test/*.test.ts"
