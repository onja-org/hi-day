# Sourced first by every e2e script. They write the app's data folder and
# keyring, and cleanup.sh deletes that folder, so they run only with a
# throwaway HOME: never the real one, where an installed Hi Day keeps its
# session. run.sh sets one up. See README.md.
__hiday_real=$(getent passwd "$(id -un)" | cut -d: -f6)
if [ "$(realpath -m "$HOME")" = "$(realpath -m "$__hiday_real")" ] ||
   [ "$(realpath -m "${XDG_CONFIG_HOME:-$HOME/.config}")" = "$(realpath -m "$__hiday_real/.config")" ]; then
  echo "refusing to run: HOME ($HOME) or XDG_CONFIG_HOME (${XDG_CONFIG_HOME:-unset}) is your real one, where Hi Day keeps its data." >&2
  echo "Use scripts/e2e/run.sh $(basename "$0"), or export HOME and XDG_CONFIG_HOME to a scratch folder." >&2
  exit 2
fi
unset __hiday_real
