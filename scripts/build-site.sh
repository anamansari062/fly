#!/bin/sh
# Build the static website (fly.anamansari062.com) into dist-site/: the landing page in site/,
# plus the fonts and artwork it shares with the local `fly serve` UI and the demo recording.
set -eu
cd "$(dirname "$0")/.."
rm -rf dist-site
mkdir -p dist-site
cp site/index.html site/site.css site/site.js site/demo-poster.jpg dist-site/
cp web/fly.svg web/range.webp web/dm-sans.woff2 web/newsreader.woff2 web/dm-sans-LICENSE.txt web/newsreader-LICENSE.txt dist-site/
cp docs/demo.mp4 dist-site/
echo "built dist-site/"
