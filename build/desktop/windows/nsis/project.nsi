Unicode true

!define INFO_PROJECTNAME    "Clowder-AI"
!define INFO_COMPANYNAME    "Clowder AI"
!define INFO_PRODUCTNAME    "Clowder AI"
!ifndef INFO_PRODUCTVERSION
    !define INFO_PRODUCTVERSION "2.0.42"
!endif
!define INFO_COPYRIGHT      "Copyright © 2026 Clowder AI"
!define PRODUCT_EXECUTABLE  "clowder-desktop.exe"
!define UNINST_KEY_NAME     "ClowderAI"
!define WAILS_INSTALL_SCOPE "user"

!include "wails_tools.nsh"

VIProductVersion "${INFO_PRODUCTVERSION}.0"
VIFileVersion    "${INFO_PRODUCTVERSION}.0"

VIAddVersionKey "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey "FileDescription" "${INFO_PRODUCTNAME} Installer"
VIAddVersionKey "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey "ProductName"     "${INFO_PRODUCTNAME}"

ManifestDPIAware true

!include "MUI.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXECUTABLE}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

Name "${INFO_PRODUCTNAME}"
!ifndef ARG_OUTFILE
    !define ARG_OUTFILE "..\..\..\..\bin\Clowder-AI-${ARCH}-installer.exe"
!endif
OutFile "${ARG_OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\ClowderAI"
ShowInstDetails show

Function .onInit
    !insertmacro wails.checkArchitecture
FunctionEnd

Section
    !insertmacro wails.setShellContext
    !insertmacro wails.webview2runtime

    SetOutPath $INSTDIR
    nsExec::Exec '"$SYSDIR\icacls.exe" "$INSTDIR" /setintegritylevel "(OI)(CI)M"'
    Pop $0
    !insertmacro wails.files
    !ifdef ARG_CLI_BINARY
        File "/oname=clowder.exe" "${ARG_CLI_BINARY}"
    !endif
    nsExec::Exec '"$SYSDIR\icacls.exe" "$INSTDIR\${PRODUCT_EXECUTABLE}" /setintegritylevel M'
    Pop $0
    !ifdef ARG_CLI_BINARY
        nsExec::Exec '"$SYSDIR\icacls.exe" "$INSTDIR\clowder.exe" /setintegritylevel M'
        Pop $0
    !endif

    CreateShortcut "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
    CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"

    !insertmacro wails.writeUninstaller
SectionEnd

Section "uninstall"
    !insertmacro wails.setShellContext

    Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
    !ifdef ARG_CLI_BINARY
        Delete "$INSTDIR\clowder.exe"
    !endif

    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"
    Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"

    !insertmacro wails.deleteUninstaller
    RMDir "$INSTDIR"
SectionEnd
