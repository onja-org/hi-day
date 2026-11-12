fn main() {
    slint_build::compile("ui/app.slint").expect("failed to compile ui/app.slint");

    // Windows: the exe's icon, its version details (Explorer's "File
    // description" is how Task Manager and Hi Day itself name the app), and
    // a manifest declaring Windows 10/11, per-monitor DPI and Common Controls 6.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        // Cross-building from Linux: mingw's tools.
        if std::env::var("HOST").is_ok_and(|h| !h.contains("windows")) {
            res.set_toolkit_path("/usr/bin").set_windres_path("x86_64-w64-mingw32-windres").set_ar_path("x86_64-w64-mingw32-ar");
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
