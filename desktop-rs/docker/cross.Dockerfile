# Cross-builds from Linux: Windows (x86_64-pc-windows-gnu with mingw-w64,
# tests run under Wine) and macOS type-checking (cargo check with zig as the
# C compiler; linking a .app still needs a Mac and its SDK).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN dpkg --add-architecture i386 && apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils build-essential pkg-config file tzdata \
      gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 wine64 wine xvfb x11-apps xdotool nsis zip \
    && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:/opt/zig:$PATH
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
 && rustup target add x86_64-pc-windows-gnu aarch64-apple-darwin x86_64-apple-darwin \
 && rustup component add clippy
RUN curl -sSfL https://ziglang.org/download/0.13.0/zig-linux-x86_64-0.13.0.tar.xz | tar -xJ -C /opt \
 && mv /opt/zig-linux-x86_64-0.13.0 /opt/zig
# Wine runs the Windows test binaries; WINEDEBUG keeps its chatter out.
ENV TZ=Indian/Antananarivo
ENV CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUNNER=wine \
    WINEDEBUG=-all WINEPREFIX=/opt/wine
RUN ln -sf /usr/share/zoneinfo/Indian/Antananarivo /etc/localtime && wineboot --init >/dev/null 2>&1 || true
WORKDIR /src
