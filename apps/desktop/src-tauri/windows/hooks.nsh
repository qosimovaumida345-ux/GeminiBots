; Gemini Minis Windows NSIS Installer Hooks
; Handles clean in-place migration from legacy "Gemini Bots" installs
; ($LOCALAPPDATA\Gemini Bots) to "Gemini Minis" ($LOCALAPPDATA\Gemini Minis)
; and keeps Desktop/Start Menu/Taskbar shortcuts updated even during /UPDATE.

!macro NSIS_HOOK_PREINSTALL
  ; 1. Stop legacy Gemini Bots desktop binary if still running
  ${If} ${FileExists} "$LOCALAPPDATA\Gemini Bots\gemini-bots-desktop.exe"
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "$LOCALAPPDATA\Gemini Bots\gemini-bots-desktop.exe"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
          Sleep 250
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
  ${EndIf}

  ; 2. Stop legacy Gemini Bots runtime sidecar if still running
  ${If} ${FileExists} "$LOCALAPPDATA\Gemini Bots\gemini-bots-runtime.exe"
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "$LOCALAPPDATA\Gemini Bots\gemini-bots-runtime.exe"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
          Sleep 250
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
  ${EndIf}

  ; 3. Ensure current runtime sidecar inside $INSTDIR releases file handles before overwrite
  ${If} ${FileExists} "$INSTDIR\gemini-bots-runtime.exe"
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\gemini-bots-runtime.exe"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
          Sleep 250
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Always ensure Start Menu & Desktop shortcuts for Gemini Minis point to $INSTDIR\${MAINBINARYNAME}.exe
  ; even during /UPDATE runs (where Tauri's default macro skips shortcut creation).
  ${If} $NoShortcutMode <> 1
    !if "${STARTMENUFOLDER}" != ""
      CreateDirectory "$SMPROGRAMS\$AppStartMenuFolder"
      CreateShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
    !else
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !endif
    CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    CreateDirectory "$SMPROGRAMS\Gemini Minis"
    CreateShortcut "$SMPROGRAMS\Gemini Minis\DeepDive.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "--deepdive" "$INSTDIR\icons\deepdive.ico" 0
    ; Reuse Tauri's existing ShellLink implementation with the companion AppID.
    !define MINIS_BASE_ID "${BUNDLEID}"
    !define /redef BUNDLEID "${MINIS_BASE_ID}.DeepDive"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\Gemini Minis\DeepDive.lnk"
    !define /redef BUNDLEID "${MINIS_BASE_ID}"
    !undef MINIS_BASE_ID
  ${EndIf}

  ; Clean up legacy "Gemini Bots" shortcuts so stale pre-rename installs cannot be launched by mistake
  ${If} ${FileExists} "$DESKTOP\Gemini Bots.lnk"
    !insertmacro UnpinShortcut "$DESKTOP\Gemini Bots.lnk"
    Delete "$DESKTOP\Gemini Bots.lnk"
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\Gemini Bots.lnk"
    !insertmacro UnpinShortcut "$SMPROGRAMS\Gemini Bots.lnk"
    Delete "$SMPROGRAMS\Gemini Bots.lnk"
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\Gemini Bots\Gemini Bots.lnk"
    !insertmacro UnpinShortcut "$SMPROGRAMS\Gemini Bots\Gemini Bots.lnk"
    Delete "$SMPROGRAMS\Gemini Bots\Gemini Bots.lnk"
    RMDir "$SMPROGRAMS\Gemini Bots"
  ${EndIf}

  ; Repoint any pinned legacy taskbar shortcut to the active Gemini Minis binary
  ${If} ${FileExists} "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Gemini Bots.lnk"
    !insertmacro SetShortcutTarget "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Gemini Bots.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Gemini Bots.lnk"
  ${EndIf}

  ; Remove duplicate pre-rename "Gemini Bots" executables and Add/Remove Programs entries
  ; while preserving any user data folders (no recursive /r delete).
  ${If} $INSTDIR != "$LOCALAPPDATA\Gemini Bots"
    Delete /REBOOTOK "$LOCALAPPDATA\Gemini Bots\gemini-bots-desktop.exe"
    Delete /REBOOTOK "$LOCALAPPDATA\Gemini Bots\gemini-bots-runtime.exe"
    Delete /REBOOTOK "$LOCALAPPDATA\Gemini Bots\uninstall.exe"
    RMDir "$LOCALAPPDATA\Gemini Bots"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Gemini Bots"
    DeleteRegKey HKCU "Software\${MANUFACTURER}\Gemini Bots"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Gemini Bots"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$SMPROGRAMS\Gemini Minis\DeepDive.lnk"
  RMDir "$SMPROGRAMS\Gemini Minis"
!macroend
