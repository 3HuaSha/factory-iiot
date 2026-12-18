Option Explicit
Dim shell, files, runner, script, quote, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
runner = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
script = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "daily.ps1")
quote = Chr(34)
command = quote & runner & quote & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " & quote & script & quote
WScript.Quit shell.Run(command, 0, True)
