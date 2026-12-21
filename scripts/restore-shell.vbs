Set UAC = CreateObject("Shell.Application")
folder = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
UAC.ShellExecute "powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File """ & folder & "restore-shell.ps1""", "", "runas", 1
MsgBox "已提交桌面 Shell 恢复，请注销并重新登录生效。", 64, "NebulaX UI"
