fn main() {
    // The UI tests find controls through it; a release build has no use for it.
    let debug = std::env::var("PROFILE").as_deref() == Ok("debug");
    let config = slint_build::CompilerConfiguration::new().with_debug_info(debug);
    slint_build::compile_with_config("ui/app.slint", config).expect("failed to compile ui/app.slint");

    // Windows: the exe's icon, its version details (Explorer's "File
    // description" is how Task Manager and Hi Day itself name the app), and
    // a manifest declaring Windows 10/11, per-monitor DPI and Common Controls 6.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        // Cross-building from Linux or a Mac: mingw's tools, from wherever
        // HIDAY_MINGW_BIN says they are.
        if std::env::var("HOST").is_ok_and(|h| !h.contains("windows")) {
            let tools = std::env::var("HIDAY_MINGW_BIN").unwrap_or_else(|_| "/usr/bin".into());
            res.set_toolkit_path(&tools).set_windres_path("x86_64-w64-mingw32-windres").set_ar_path("x86_64-w64-mingw32-ar");
        }
        res.set_icon("assets/hiday.ico")
            .set("FileDescription", "Hi Day")
            .set("ProductName", "Hi Day")
            .set("CompanyName", "Onja")
            .set("OriginalFilename", "hiday.exe")
            .set_manifest_file("hiday.exe.manifest");
        res.compile().expect("failed to compile the Windows resources");
    }
}
