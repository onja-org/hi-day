# A virtual X display with a window manager, for checking that the window
# comes forward (scripts/e2e/surface.sh). Openbox: a small EWMH manager
# that answers _NET_ACTIVE_WINDOW and keeps _NET_CLIENT_LIST_STACKING.
FROM ubuntu:20.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb openbox xdotool x11-utils x11-apps \
    && rm -rf /var/lib/apt/lists/*
