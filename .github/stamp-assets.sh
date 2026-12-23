#!/bin/sh
# Usage: stamp-assets.sh <site dir> <version>
# Adds ?v=<version> to every script, stylesheet and module import. Browsers cache each file for
# ten minutes, so without this a visitor can get a new page running the previous version's scripts.
set -eu
site=$1 v=$2
sed -i -E "s#(src|href)=\"([^\":?]+\.(js|css))\"#\1=\"\2?v=$v\"#g" "$site/index.html"
sed -i -E "s#(from )'(\./[^'?]+\.js)'#\1'\2?v=$v'#g" "$site"/js/*.js
# Fail the deploy rather than publish a half-stamped site.
if grep -nE "(src|href)=\"[^\"?]+\.(js|css)\"" "$site/index.html" || grep -nE "(from |import |import\()['\"]\.[^'\"?]+['\"]" "$site"/js/*.js; then
  echo "unstamped asset reference above" >&2; exit 1
fi
