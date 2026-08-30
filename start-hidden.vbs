On Error Resume Next
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\Kompu\Documents\Default Project"
sh.Run """C:\Program Files\nodejs\node.exe"" ""C:\Users\Kompu\Documents\Default Project\server.js""", 0, False