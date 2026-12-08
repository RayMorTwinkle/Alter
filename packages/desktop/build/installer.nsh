!macro customUnInstall
  ExecWait '"$INSTDIR\Alter.exe" --remove-node-task' $0
  ${if} $0 != 0
    Abort
  ${endIf}
!macroend
