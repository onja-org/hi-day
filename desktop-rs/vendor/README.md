# Vendored crates

## i-slint-backend-winit 1.18.1

This is the crates.io release with one change, in `frame_throttle.rs`.

Windows reports a monitor refresh rate of 0 or 1 Hz to mean "the display's default rate" (`DEVMODE.dmDisplayFrequency`). winit passes that on as 0 or 1000 millihertz. Slint then divides by it, which panics when it is 0. This happens on some VMs and remote-desktop sessions, and always under Wine on Xvfb.

The patch ignores any rate below 10 Hz and falls back to Slint's own default of 60 Hz.

Remove the `[patch.crates-io]` entry in `../Cargo.toml` once upstream Slint guards this.
