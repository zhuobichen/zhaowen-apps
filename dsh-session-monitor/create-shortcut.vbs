Option Explicit
Dim fs, shell, root, launcher, icon, dest, shortcut
Set fs = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = fs.GetParentFolderName(WScript.ScriptFullName)
launcher = fs.BuildPath(root, ChrW(&H542F) & ChrW(&H52A8) & ".vbs")
icon = fs.BuildPath(root, "assets\favicon.ico")
If Not fs.FileExists(launcher) Or Not fs.FileExists(icon) Then
    MsgBox "Keep this file in the DSH Session Monitor folder.", vbExclamation
    WScript.Quit 1
End If
dest = fs.BuildPath(shell.SpecialFolders("Desktop"), "DSH " & ChrW(&H4F1A) & ChrW(&H8BDD) & ChrW(&H76D1) & ChrW(&H89C6) & ChrW(&H5668) & ".lnk")
If fs.FileExists(dest) Then
    If MsgBox("Replace this shortcut?" & vbCrLf & dest, vbYesNo + vbQuestion) <> vbYes Then WScript.Quit 0
End If
Set shortcut = shell.CreateShortcut(dest)
shortcut.TargetPath = launcher
shortcut.WorkingDirectory = root
shortcut.IconLocation = icon & ",0"
shortcut.Description = "DSH / Codex Session Monitor"
shortcut.Save
MsgBox dest, vbInformation, "DSH Session Monitor"
