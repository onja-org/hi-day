#!/usr/bin/env bash
# Builds the Rust agent for Windows from Linux, locally only — nothing is
# published:
#   target/dist/hiday-rs-win-x64-setup.exe   per-user installer (/S: silent)
#   target/dist/hiday-rs-win-x64.zip         the same files, to unzip and run
# hiday.exe is cross-built with mingw-w64; win-resolver.exe (Electron's UI
# Automation side-car, unchanged) with the .NET SDK, as desktop/scripts/release.sh does.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD; REPO=$(cd .. && pwd)
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
DIST=$ROOT/target/dist; STAGE=$ROOT/target/packaging-win
DOTNET_IMAGE="mcr.microsoft.com/dotnet/sdk:8.0"
uid_gid="$(id -u):$(id -g)"

docker/build-cross.sh win build --release

echo "== win-resolver.exe (.NET in Docker)"
# As root: the SDK's first-run NuGet mutex fails for a non-root uid.
docker run --rm -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -v hiday-release-nuget:/root/.nuget/packages \
  -v "$REPO:/repo" -w /repo "$DOTNET_IMAGE" \
  sh -c "dotnet publish native/win/resolver/WinResolver/WinResolver.csproj \
           -c Release -r win-x64 --self-contained \
           -p:PublishSingleFile=true -p:EnableWindowsTargeting=true -o /repo/desktop-rs/target/win-resolver >/dev/null; \
         rc=\$?; chown -R $uid_gid native/win desktop-rs/target/win-resolver; exit \$rc"

rm -rf "$STAGE" && mkdir -p "$STAGE" "$DIST"
cp target/cross/x86_64-pc-windows-gnu/release/hiday.exe "$STAGE/"
cp target/win-resolver/win-resolver.exe "$STAGE/"
# The two files win-resolver.exe reads beside itself, from their source (an
# incremental publish doesn't always copy them again).
cp "$REPO/desktop/src/main/url-capture/browser-registry.json" "$REPO/desktop/src/main/resolvers/darwin/firefox-private-markers.json" "$STAGE/"
cp app/assets/hiday.ico "$STAGE/"

echo "== installer and zip"
docker run --rm -v "$ROOT:/src" -w /src hiday-rs-cross bash -euc "
  makensis -V2 -DVERSION=$VERSION -DSTAGE=/src/target/packaging-win -DOUTFILE=/src/target/dist/hiday-rs-win-x64-setup.exe packaging/windows/hiday.nsi
  rm -f target/dist/hiday-rs-win-x64.zip
  (cd target/packaging-win && zip -q -r ../dist/hiday-rs-win-x64.zip hiday.exe win-resolver.exe browser-registry.json firefox-private-markers.json)
  chown $uid_gid target/dist/hiday-rs-win-x64-setup.exe target/dist/hiday-rs-win-x64.zip"
ls -l "$DIST"/hiday-rs-win-x64*
