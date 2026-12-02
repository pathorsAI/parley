#!/usr/bin/env bash
#
# Capture demo-mode screens from a booted emulator (or device) with the debug
# build installed, through the same `parley://demo/<route>` deep links
# preview.sh uses: every onboarding step, the Library's pages, the record
# screen (before, during and paused) with End's result page, the result
# page's tabs (總結, 後續行動, 評分, 回放 and the speaker rename), and Settings
# (the sheet, its Account page, and the personal dictionary). Run by
# .github/workflows/android-screenshots.yml so they can be looked at without an
# Android toolchain; works locally too:
#
#   android/scripts/demo-screenshots.sh out/              # every set; needs adb + a device
#   android/scripts/demo-screenshots.sh out/ record       # one set: onboarding | library | record | result | settings
#
# Writes <out>/<set>/<lang>-<mode>/<nn>-<route>.png, plus the welcome demo at
# one frame per beat (onboarding/…/01-welcome-t<seconds>.png). Emulator timing
# is loose, so the beat frames are approximate.

set -euo pipefail

OUT="${1:?usage: demo-screenshots.sh <out-dir> [onboarding|library|record|result|settings|all]}"
SETS="${2:-all}"
PACKAGE="com.pathors.parley"

ONBOARDING_ROUTES=(
  onboarding-account onboarding-signed-in
  onboarding-org onboarding-invited onboarding-joined
  onboarding-perms onboarding-mic onboarding-context onboarding-done
)
# The Library: its overview (the demo's folders come coloured), the full list
# behind See all, every folder behind 資料夾's See all, an empty folder's
# page, the organization's overview, then the meeting drafts — the overview
# scrolled down to them, the full list behind 會議草稿's See all (every row
# with its 開始), and two drafts' pages, 開始錄音 under the heading: one with
# context and an agenda, one with only a time and a folder
# (DemoMode.LibraryPage).
LIBRARY_ROUTES=(
  library library-all library-folders library-folder-empty library-org
  library-overview-drafts library-drafts library-draft library-draft-short
)
# The record screen before a meeting, during one and paused, the result
# page End opens, filing card on top, and a meeting started from the 北風
# draft, then with that draft open in its sheet, then on its 教練 tab with
# made-up suggestions (DemoMode.MeetingScenario).
RECORD_ROUTES=(record-idle record record-paused settled record-from-draft record-draft record-coach)
# The result page, tab by tab (DemoMode.ResultScenario): 總結 filed, the
# ended meeting's filing suggestion, 後續行動 by owner, 評分 for the user and
# for a four-way call, 回放, 回放's speaker rename dialog, the 更多 ▾ menu
# open, and the 筆記 and 會議背景 pages it leads to.
RESULT_ROUTES=(
  result-summary settled result-actions result-delivery result-delivery-group
  result-replay result-rename result-more result-notes result-context
)
# Settings (DemoMode.SettingsScenario): the sheet's main page, its Account
# page, the same with three organizations, Connect AI, and the personal
# dictionary.
SETTINGS_ROUTES=(settings settings-account settings-orgs settings-connect-ai settings-dictionary)
# Seconds after launch: one frame inside each welcome beat
# (LapMotion.WelcomeSchedule starts: 0 / 1.8 / 3.4 / 6.4 / 8.3 / 11.0).
WELCOME_AT=(1 2.8 5 7.4 9.8 13)
# A cold start on the CI emulator draws black for a few seconds, and the
# overview's light bars take a second to rise: wait this long for a frame.
SETTLE=6

wants() { [[ $SETS == all || $SETS == "$1" ]]; }

open_route() {
  adb shell am force-stop "$PACKAGE"
  adb shell am start -W -a android.intent.action.VIEW -d "'parley://demo/$1'" "$PACKAGE" >/dev/null
}
shot() { adb exec-out screencap -p > "$1"; }

# Captures a list of routes into a folder, numbered from $2.
capture_routes() {
  local dir="$1" n="$2"; shift 2
  for route in "$@"; do
    open_route "$route"
    sleep "$SETTLE"
    shot "$dir/$(printf %02d "$n")-$route.png"
    n=$((n + 1))
  done
}

# On a slow CI emulator the launcher stops answering and its "isn't
# responding" dialog sits over every frame. Nothing here needs a home screen:
# turn the launcher off and error dialogs with it.
adb shell settings put global hide_error_dialogs 1 || true
for launcher in com.google.android.apps.nexuslauncher com.android.launcher3; do
  adb shell pm disable-user --user 0 "$launcher" >/dev/null 2>&1 || true
done
adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true

# Warm up: the first launch of a fresh install is a cold start that draws
# black for several seconds, which would eat the welcome demo's first beats.
open_route welcome
sleep 8

# A clean status bar (AppStore/assets/README.md).
adb shell settings put global sysui_demo_allowed 1
demo() { adb shell am broadcast -a com.android.systemui.demo "$@" >/dev/null; }
demo -e command enter
demo -e command clock -e hhmm 0941
demo -e command battery -e level 100 -e plugged false
demo -e command network -e wifi show -e level 4
demo -e command notifications -e visible false

for combo in zh-TW:light en-US:light zh-TW:dark; do
  locale="${combo%%:*}"; mode="${combo##*:}"
  adb shell cmd uimode night "$([[ $mode == dark ]] && echo yes || echo no)" >/dev/null
  adb shell cmd locale set-app-locales "$PACKAGE" --locales "$locale" >/dev/null
  echo "▸ $locale $mode"

  if wants onboarding; then
    dir="$OUT/onboarding/$locale-$mode"; mkdir -p "$dir"
    open_route welcome
    start=$(date +%s.%N)
    for t in "${WELCOME_AT[@]}"; do
      now=$(date +%s.%N)
      wait=$(echo "$start + $t - $now" | bc)
      [[ $(echo "$wait > 0" | bc) == 1 ]] && sleep "$wait"
      shot "$dir/01-welcome-t$t.png"
    done
    capture_routes "$dir" 2 "${ONBOARDING_ROUTES[@]}"
  fi

  if wants library; then
    dir="$OUT/library/$locale-$mode"; mkdir -p "$dir"
    capture_routes "$dir" 1 "${LIBRARY_ROUTES[@]}"
  fi

  if wants record; then
    dir="$OUT/record/$locale-$mode"; mkdir -p "$dir"
    capture_routes "$dir" 1 "${RECORD_ROUTES[@]}"
  fi

  if wants result; then
    dir="$OUT/result/$locale-$mode"; mkdir -p "$dir"
    capture_routes "$dir" 1 "${RESULT_ROUTES[@]}"
  fi

  if wants settings; then
    dir="$OUT/settings/$locale-$mode"; mkdir -p "$dir"
    capture_routes "$dir" 1 "${SETTINGS_ROUTES[@]}"
  fi
done

adb shell cmd uimode night no >/dev/null
demo -e command exit
echo "✓ $(find "$OUT" -name '*.png' | wc -l | tr -d ' ') screenshots in $OUT"
