# Makes and prints Buzz's goose home (`GOOSE_PATH_ROOT`, see home.ts), linking
# in only the user's goose config and never replacing a file in the way.
set -eu
if [ "$(uname)" = Darwin ]; then
  home="$HOME/Library/Application Support/Buzz/goose-home"
else
  home="${XDG_DATA_HOME:-$HOME/.local/share}/buzz/goose-home"
fi
config="${XDG_CONFIG_HOME:-$HOME/.config}/goose"

mkdir -p "$config"
mkdir -p -m 700 "$home"
[ -e "$home/config" ] || [ -L "$home/config" ] || ln -s "$config" "$home/config" ||
  [ -L "$home/config" ]
printf '%s\n' "$home"
