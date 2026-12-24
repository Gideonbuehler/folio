; Entries in Explorer's right-click menu, for the current user only (HKCU).
;
; Tauri puts these hooks into the installer it generates
; (bundle.windows.nsis.installerHooks in tauri.conf.json): the entries are
; written after the files are installed and removed when Folio is uninstalled.
; The options after folio.exe are read by launch_of in src/lib.rs.
;
; SystemFileAssociations adds an entry to a file type whichever program opens
; it, without touching that choice. "Player" lets an entry work on up to 100
; selected files at once; Explorer starts folio.exe once for each, and the
; window that is already open collects them.

!ifndef FOLIO_ENTRIES
  !define FOLIO_ENTRIES "Software\Classes\SystemFileAssociations"
!endif

; Every entry: file type, key, label and option. The types to convert are the
; images and Office files of src/lib/sources.ts (test/explorer.test.ts compares them).
!macro FOLIO_EACH_ENTRY DO
  !insertmacro ${DO} "pdf" "Folio.Combine" "Combine in Folio" "--combine"
  !insertmacro ${DO} "pdf" "Folio.Reduce" "Reduce size with Folio" "--reduce"
  !insertmacro ${DO} "png" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "jpg" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "jpeg" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "jpe" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "jfif" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "webp" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "gif" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "bmp" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "tif" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "tiff" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "heic" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "heif" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "avif" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "doc" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "docx" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "docm" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "dot" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "dotx" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "rtf" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "odt" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "xls" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "xlsx" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "xlsm" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "xlsb" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "ods" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "csv" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "ppt" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "pptx" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "pptm" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "pps" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "ppsx" "Folio.Convert" "Convert to PDF with Folio" "--convert"
  !insertmacro ${DO} "odp" "Folio.Convert" "Convert to PDF with Folio" "--convert"
!macroend

!macro FOLIO_ADD_ENTRY EXT KEY LABEL OPTION
  WriteRegStr HKCU "${FOLIO_ENTRIES}\.${EXT}\shell\${KEY}" "" "${LABEL}"
  WriteRegStr HKCU "${FOLIO_ENTRIES}\.${EXT}\shell\${KEY}" "Icon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKCU "${FOLIO_ENTRIES}\.${EXT}\shell\${KEY}" "MultiSelectModel" "Player"
  WriteRegStr HKCU "${FOLIO_ENTRIES}\.${EXT}\shell\${KEY}\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" ${OPTION} $\"%1$\""
!macroend

; Takes the entry away, and the keys around it if nothing else is in them.
!macro FOLIO_REMOVE_ENTRY EXT KEY LABEL OPTION
  DeleteRegKey HKCU "${FOLIO_ENTRIES}\.${EXT}\shell\${KEY}"
  DeleteRegKey /ifempty HKCU "${FOLIO_ENTRIES}\.${EXT}\shell"
  DeleteRegKey /ifempty HKCU "${FOLIO_ENTRIES}\.${EXT}"
!macroend

; Has Explorer read the entries again (SHCNE_ASSOCCHANGED).
!macro FOLIO_REFRESH_EXPLORER
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro FOLIO_EACH_ENTRY FOLIO_ADD_ENTRY
  !insertmacro FOLIO_REFRESH_EXPLORER
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro FOLIO_EACH_ENTRY FOLIO_REMOVE_ENTRY
  !insertmacro FOLIO_REFRESH_EXPLORER
!macroend
