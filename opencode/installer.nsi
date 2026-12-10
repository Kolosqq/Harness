Unicode true
Name "Harness"
OutFile "${HARNESS_OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Harness OpenCode"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show

!include "MUI2.nsh"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION StartHarness
!define MUI_FINISHPAGE_RUN_TEXT "Запустить Harness"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Section "Harness"
  SetOutPath "$INSTDIR"
  IfFileExists "$INSTDIR\Harness-OpenCode.install" owned 0
  IfFileExists "$INSTDIR\lib\*.*" conflicting 0
  IfFileExists "$INSTDIR\scripts\*.*" conflicting 0
  IfFileExists "$INSTDIR\opencode\*.*" conflicting 0
  IfFileExists "$INSTDIR\opencode-desktop\*.*" conflicting 0
  IfFileExists "$INSTDIR\Uninstall.exe" conflicting owned
  conflicting:
    MessageBox MB_OK|MB_ICONSTOP "Выбранная папка уже используется. Укажите пустую папку для установки Harness."
    Abort
  owned:
  FileOpen $0 "$INSTDIR\Harness-OpenCode.install" w
  FileWrite $0 "Harness OpenCode"
  FileClose $0
  File /r "${HARNESS_STAGING}\*"
  SetOutPath "$INSTDIR\opencode-desktop"
  File /r "${HARNESS_DESKTOP}\*"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\Harness (OpenCode).lnk" "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$INSTDIR\scripts\launch-harness.ps1"' "$INSTDIR\harness.ico"
  CreateShortCut "$DESKTOP\Harness (OpenCode).lnk" "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$INSTDIR\scripts\launch-harness.ps1"' "$INSTDIR\harness.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HarnessOpenCode" "DisplayName" "Harness"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HarnessOpenCode" "DisplayVersion" "${HARNESS_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HarnessOpenCode" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Function StartHarness
  ExecShell "open" "$SMPROGRAMS\Harness (OpenCode).lnk"
FunctionEnd

Section "Uninstall"
  IfFileExists "$INSTDIR\Harness-OpenCode.install" 0 finish
  Delete "$DESKTOP\Harness (OpenCode).lnk"
  Delete "$SMPROGRAMS\Harness (OpenCode).lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HarnessOpenCode"
  RMDir /r "$INSTDIR\lib"
  RMDir /r "$INSTDIR\opencode"
  RMDir /r "$INSTDIR\scripts"
  RMDir /r "$INSTDIR\opencode-desktop"
  Delete "$INSTDIR\harness.ico"
  Delete "$INSTDIR\Harness-OpenCode.update.json"
  Delete "$INSTDIR\Harness-OpenCode.install"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  finish:
SectionEnd
