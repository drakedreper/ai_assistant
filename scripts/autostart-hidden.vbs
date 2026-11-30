' Runs scripts\autostart-run.cmd with no window and waits for it, so the Task Scheduler sees the daemon's exit code.
' Argument 1: the full path of pnpm, resolved by scripts\autostart.ps1 install and written into the task.
' cmd.exe is started by its full path (%SystemRoot%\System32), never looked up in the working directory (the repo).
Dim sh, here, q, pnpm, comspec
Set sh = CreateObject("WScript.Shell")
q = Chr(34)
If WScript.Arguments.Count < 1 Then WScript.Quit 2
pnpm = WScript.Arguments(0)
comspec = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\cmd.exe"
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
WScript.Quit sh.Run(q & comspec & q & " /d /c " & q & q & here & "autostart-run.cmd" & q & " " & q & pnpm & q & q, 0, True)
