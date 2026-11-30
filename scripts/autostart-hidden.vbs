' Runs scripts\autostart-run.cmd with no window and waits for it, so the Task Scheduler sees the daemon's exit code.
Dim sh, here, q
Set sh = CreateObject("WScript.Shell")
q = Chr(34)
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
WScript.Quit sh.Run("cmd.exe /d /c " & q & q & here & "autostart-run.cmd" & q & q, 0, True)
