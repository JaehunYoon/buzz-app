# Makes and prints Buzz's goose home (`GOOSE_PATH_ROOT`, see home.ts), linking
# in only the user's goose config and never replacing a file in the way.
set -eu
# Windows keeps the user's goose home: Git Bash can't link its config.
case "$(uname)" in MINGW* | MSYS* | CYGWIN*) exit 0 ;; esac
if [ "$(uname)" = Darwin ]; then
  home="$HOME/Library/Application Support/Buzz/goose-home"
else
  home="${XDG_DATA_HOME:-$HOME/.local/share}/buzz/goose-home"
fi
config="${XDG_CONFIG_HOME:-$HOME/.config}/goose"

mkdir -p "$config"
mkdir -p -m 700 "$home"
[ -e "$home/config" ] || [ -L "$home/config" ] || ln -s "$config" "$home/config" 2>/dev/null ||
  [ -L "$home/config" ]
printf '%s\n' "$home"
