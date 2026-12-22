#!/usr/bin/env bash
# Re-record docs/demo.gif and docs/demo.mp4 with VHS (brew install vhs).
#
# The recording runs inside a real Meteora DAMM v2 checkout at the commit the demo build came from,
# with examples/meteora/minimum-deposit.patch applied. The patch's explanatory comment is left out
# of the on-screen diff so it doesn't give away the result; comments don't change the compiled build.
set -euo pipefail

FLY="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
command -v vhs >/dev/null || { echo "needs vhs: brew install vhs" >&2; exit 1; }

git init -q "$WORK/damm-v2"
cd "$WORK/damm-v2"
git remote add origin https://github.com/MeteoraAg/damm-v2.git
git fetch -q --depth 1 --filter=blob:none origin bc7c433f8dc05196dd32344d6076437651baf1ed
git checkout -q FETCH_HEAD
grep -v "Fly demo only" "$FLY/examples/meteora/minimum-deposit.patch" \
  | sed 's/@@ -112,6 +112,12 @@/@@ -112,6 +112,11 @@/' | git apply
mkdir -p target/deploy .fly "$WORK/bin"
cp "$FLY/examples/meteora/minimum-deposit.so" target/deploy/cp_amm.so
cp -R "$FLY/examples/meteora/fixtures" .fly/fixtures
ln -s "$FLY/bin/fly.mjs" "$WORK/bin/fly"

# VHS needs its settings first, so the per-run path is spliced in after them.
sed "s|^Hide$|Env WORK \"$WORK\"\\
Hide|" > "$WORK/demo.tape" <<'TAPE'
Output demo.gif
Output demo.mp4

Set Shell "bash"
Set FontSize 17
Set Width 1300
Set Height 900
Set Padding 28
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms
Set CursorBlink false

Hide
Type "cd $WORK/damm-v2 && export PATH=$WORK/bin:$PATH PS1='\[\e[38;5;111m\]damm-v2\[\e[0m\] $ ' GIT_PAGER=cat BASH_SILENCE_DEPRECATION_WARNING=1 && fly --version >/dev/null && clear"
Enter
Sleep 1.5s
Show

Type "# A 5-line PR to a live Solana AMM. Looks fine in review:"
Sleep 500ms
Enter
Type "git diff"
Enter
Sleep 5s

Type "clear"
Enter
Type "# Don't read the diff. Replay real mainnet traffic against the new build:"
Sleep 500ms
Enter
Type "fly replay .fly/fixtures --candidate target/deploy/cp_amm.so"
Sleep 400ms
Enter
Sleep 9s
Type "echo $?   # 2 = a real transaction now fails, so CI fails"
Enter
Sleep 4s
TAPE

(cd "$WORK" && vhs demo.tape)
cp "$WORK/demo.gif" "$WORK/demo.mp4" "$FLY/docs/"
echo "wrote $FLY/docs/demo.gif and $FLY/docs/demo.mp4"
