!include "LogicLib.nsh"
; Optional, per-attempt UI notifications. No paths, file writes or commands from the caller.
!macro canvasUpdateStage stage
  Push $9
  ReadEnvStr $9 "ONEYES_CANVAS_OTA_EVENT"
  ${If} $9 != ""
    StrCpy $9 "Local\OneYesCanvas-$9-${stage}"
    System::Call 'kernel32::OpenEventW(i 2, i 0, w r9) p.r9'
    ${If} $9 != 0
      System::Call 'kernel32::SetEvent(p r9)'
      System::Call 'kernel32::CloseHandle(p r9)'
    ${EndIf}
  ${EndIf}
  Pop $9
  ClearErrors
!macroend

!macro customInit
  ; Before removing any old files, ensure the temporary volume can hold the uncompressed payload.
  !ifdef ESTIMATED_SIZE
    Push $8
    Push $9
    ReadEnvStr $9 "ONEYES_CANVAS_OTA_EVENT"
    StrCmp $9 "" canvasSpaceDone
    System::Call 'kernel32::GetDiskFreeSpaceExW(w "$TEMP", *l .r8, p 0, p 0) i.r9'
    StrCmp $9 "0" canvasSpaceDone
    System::Int64Op $8 / 1024
    Pop $8
    System::Int64Op $8 < ${ESTIMATED_SIZE}
    Pop $9
    StrCmp $9 "0" canvasSpaceDone
    !insertmacro canvasUpdateStage "space"
    SetErrorLevel 112
    Quit
    canvasSpaceDone:
    Pop $9
    Pop $8
  !endif
  !insertmacro canvasUpdateStage "started"
!macroend

!macro customInstall
  !insertmacro canvasUpdateStage "shortcuts"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\canvas-icons"
  File /oname=refresh-icons.ps1 "${PROJECT_DIR}\desktop\refresh-windows-icons.ps1"
  File /oname=icon.ico "${BUILD_RESOURCES_DIR}\icon.ico"
  StrCpy $2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
  StrCpy $2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  nsExec::ExecToStack '"$2" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\canvas-icons\refresh-icons.ps1" -Executable "$INSTDIR\${APP_EXECUTABLE_FILENAME}" -IconSource "$PLUGINSDIR\canvas-icons\icon.ico"'
  Pop $0
  Pop $1
  DetailPrint "$1"
  SetOutPath "$INSTDIR"
!macroend
