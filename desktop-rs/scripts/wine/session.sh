#!/usr/bin/env bash
# The Windows build under Wine on a virtual display, against the local
# backend — a check that the exe starts, renders, pairs and talks to the
# backend; not a check of Windows behaviour (Wine isn't Windows).
#   scripts/wine/session.sh start            # container + Xvfb + hiday.exe
#   scripts/wine/session.sh run 'xdotool mousemove 194 348 click 1'
#   scripts/wine/session.sh shot name        # target/wine/name.png
#   scripts/wine/session.sh stop
# Inside: DISPLAY=:99; the app's log is target/wine/hiday.log; URLs it
# opens (pairing) are appended to target/wine/opened-urls.txt.
set -euo pipefail
cd "$(dirname "$0")/../.."
NAME=hiday-wine
OUT=$PWD/target/wine
EXE=target/cross/x86_64-pc-windows-gnu/release/hiday.exe
case ${1:?start, run, shot or stop} in
  start)
    [ -f "$EXE" ] || { echo "build it first: docker/build-cross.sh win build --release" >&2; exit 1; }
    mkdir -p "$OUT"; rm -f "$OUT"/*.png "$OUT"/opened-urls.txt
    docker rm -f $NAME >/dev/null 2>&1 || true
    docker run -d --name $NAME --network host \
      -v "$PWD":/src -v "$OUT":/out \
      -e DESKTOP_API_URL="${DESKTOP_API_URL:-http://localhost:3001}" \
      hiday-rs-cross sleep infinity >/dev/null
    # winebrowser hands URLs to xdg-open: record them instead.
    docker exec $NAME bash -c 'printf "#!/bin/sh\necho \"\$1\" >> /out/opened-urls.txt\n" > /usr/local/bin/xdg-open && chmod +x /usr/local/bin/xdg-open'
    docker exec -d $NAME bash -c 'Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1'
    sleep 1
    docker exec -d -e DISPLAY=:99 -e HIDAY_LOG_TO_STDERR=1 $NAME bash -c "wine /src/$EXE > /out/hiday.log 2>&1"
    ;;
  run) docker exec -e DISPLAY=:99 $NAME bash -c "$2" ;;
  shot)
    docker exec -e DISPLAY=:99 $NAME bash -c "xwd -root -silent > /out/${2:?name}.xwd"
    docker exec $NAME chown "$(id -u):$(id -g)" "/out/$2.xwd"
    python3 scripts/e2e/xwd2png.py "$OUT/$2.xwd" "$OUT/$2.png" >/dev/null && rm "$OUT/$2.xwd" && echo "$OUT/$2.png"
    ;;
  stop)
    docker exec $NAME bash -c 'wineserver -k 2>/dev/null; chown -R '"$(id -u):$(id -g)"' /out' || true
    docker rm -f $NAME >/dev/null
    ;;
esac
