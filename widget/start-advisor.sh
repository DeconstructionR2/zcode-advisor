#!/bin/sh
# Linux launcher for the Advisor composer button when zcode-pro is not in use.
set -eu
case $0 in
  */*) script=$0 ;;
  *) script= ;;
esac
# A bare name runs the copy in the current folder; never search PATH for another copy.
if [ -n "$script" ]; then
  if [ -L "$script" ] && resolved=$(readlink -f -- "$script" 2>/dev/null); then
    script=$resolved
  fi
  dir=${script%/*}
  [ -n "$dir" ] || dir=/
  here=$(CDPATH= cd -- "$dir" 2>/dev/null && pwd -P) || here=$PWD
else
  here=$PWD
fi
if [ ! -f "$here/standalone.mjs" ]; then
  echo 'Missing standalone.mjs. Restore the complete Advisor package and try again.'
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo 'Advisor requires Node.js 22.16 or newer on PATH. Install Node.js and try again.'
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22 || (a===22 && b>=16) ? 0 : 1)' >/dev/null 2>&1; then
  echo 'Advisor requires Node.js 22.16 or newer on PATH. Install Node.js and try again.'
  exit 1
fi
exec node --disable-warning=ExperimentalWarning "$here/standalone.mjs"
