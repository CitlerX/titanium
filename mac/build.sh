#!/bin/bash
# Makes Titanium.app in the Titanium folder. Run it on the Mac that will use it: bash mac/build.sh
# The app holds only the address of this folder, so run it again if you move the folder or install Node.js elsewhere.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
app="$root/Titanium.app"
command -v node >/dev/null || { echo 'Titanium needs Node.js 24 or newer. Get it from https://nodejs.org, then try again.' >&2; exit 1; }

rm -rf "$app"
osacompile -s -o "$app" "$root/mac/titanium.applescript"
# A program started from the Finder gets a short PATH without Node.js and Homebrew, so the one of this terminal goes with it.
printf '#!/bin/bash\nexport PATH=%q\nexec bash %q "$1"\n' "$PATH" "$root/mac/titanium.sh" > "$app/Contents/Resources/run.sh"
# Newer versions of macOS look for the icon in Assets.car first.
rm -f "$app/Contents/Resources/Assets.car"
sips -s format icns "$root/mac/icon.png" --out "$app/Contents/Resources/applet.icns" >/dev/null
plutil -replace CFBundleIdentifier -string io.github.citlerx.titanium "$app/Contents/Info.plist"
codesign --force --sign - "$app" # the changes above broke the seal that osacompile made
echo "Made $app. Open it from the Finder, or drag it to the Dock."
