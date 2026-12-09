' Zero-console Windows desktop launcher for woolgathering.
' Runs desktop\tray.ps1 completely hidden via PowerShell without flashing a terminal window.

Option Explicit

Dim fso, shell, scriptDir, trayScript, args, i, extraArgs, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
trayScript = fso.BuildPath(scriptDir, "tray.ps1")

extraArgs = ""
Set args = WScript.Arguments
For i = 0 To args.Count - 1
  If LCase(args(i)) = "-silent" Or LCase(args(i)) = "--silent" Then
    extraArgs = extraArgs & " -Silent"
  End If
Next

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & trayScript & """" & extraArgs
shell.Run cmd, 0, False
