; The Rust agent's Windows installer: per user (no admin prompt), into
; %LOCALAPPDATA%\Programs, beside the Electron app rather than over it —
; its own folder, Start menu entry, uninstall entry and app id.
; Built by packaging/build-windows.sh; /S installs silently (the updater).
Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user

!define NAME "Hi Day (Rust preview)"
!define KEY "io.hiday.app.rs"
!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef STAGE
  !define STAGE "stage"
!endif
!ifndef OUTFILE
  !define OUTFILE "hiday-rs-win-x64-setup.exe"
!endif

Name "${NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
Icon "${STAGE}\hiday.ico"
UninstallIcon "${STAGE}\hiday.ico"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Hi Day"
VIAddVersionKey "FileDescription" "${NAME} installer"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Onja"
VIAddVersionKey "LegalCopyright" "Onja"

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

; A running copy holds its files: ask it to close, then make sure. Not
; win-resolver.exe by name — Electron's helper has the same name; ours exits
; by itself once hiday.exe is gone. (A close request may only hide hiday.exe
; to the tray, so the force follows; a clean `--quit` is a TODO.)
!macro StopRunning
  nsExec::Exec 'taskkill /IM hiday.exe'
  Sleep 1500
  nsExec::Exec 'taskkill /F /IM hiday.exe'
  Sleep 500
!macroend

Section "Install"
  !insertmacro StopRunning
  SetOutPath "$INSTDIR"
  File "${STAGE}\hiday.exe"
  File "${STAGE}\win-resolver.exe"
  File "${STAGE}\browser-registry.json"
  File "${STAGE}\firefox-private-markers.json"
  File "${STAGE}\hiday.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\hiday.exe" "" "$INSTDIR\hiday.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "Publisher" "Onja"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "DisplayIcon" "$INSTDIR\hiday.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}" "NoRepair" 1
  ; Start it when done, as an interactive install would expect.
  Exec '"$INSTDIR\hiday.exe"'
SectionEnd

Section "Uninstall"
  !insertmacro StopRunning
  Delete "$INSTDIR\hiday.exe"
  Delete "$INSTDIR\win-resolver.exe"
  Delete "$INSTDIR\browser-registry.json"
  Delete "$INSTDIR\firefox-private-markers.json"
  Delete "$INSTDIR\hiday.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${KEY}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${KEY}"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${KEY}"
  ; hiday:// links, only where they're this copy's: Electron writes the
  ; same key, and its link must outlive the preview.
  ReadRegStr $0 HKCU "Software\Classes\hiday\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\hiday.exe" "%1"' 0 +2
    DeleteRegKey HKCU "Software\Classes\hiday"
  ; The person's data (signed-in session, unsent records) stays in
  ; %APPDATA%\hiday, as uninstalling Electron's app leaves its own.
SectionEnd
