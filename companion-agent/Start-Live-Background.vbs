Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = scriptDir
WshShell.Run "cmd /c node sync-agent.js", 0, False
MsgBox "Private Server 24/7 Live PC File Manager is now running silently in the background! You can safely close the browser.", 64, "Private Server Live"
