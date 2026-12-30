<#
.SYNOPSIS
  Stands in for a League client showing its "Quit?" dialog: same place, size and colours, nothing else.

.DESCRIPTION
  picture.ps1 runs it under the client's program name, to see the switch panel join the dialog on a
  machine without League. Sets the event named by -ShownEvent once it is on screen. Closes by itself.
#>
param([int] $Width = 1024, [int] $Height = 576, [int] $Seconds = 30, [string] $ShownEvent)
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.FormBorderStyle = 'None'; $form.StartPosition = 'Manual'; $form.Location = '0,0'
$form.ClientSize = New-Object Drawing.Size $Width, $Height
$form.BackColor = [Drawing.Color]::FromArgb(0x25, 0x23, 0x29)
$form.Add_Paint({
    $k = $Height / 720
    $w = [int](354 * $k); $h = [int](131 * $k); $x = [int](($Width - $w) / 2); $y = [int](($Height - $h) / 2); $b = [Math]::Max(1, [int](2 * $k))
    $area = New-Object Drawing.Rectangle $x, $y, $w, $h
    $gold = New-Object Drawing.Drawing2D.LinearGradientBrush $area, ([Drawing.Color]::FromArgb(0x46, 0x37, 0x14)), ([Drawing.Color]::FromArgb(0x78, 0x5a, 0x28)), 90
    $_.Graphics.FillRectangle($gold, $area)
    $fill = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(0x01, 0x0a, 0x13))
    $_.Graphics.FillRectangle($fill, $x + $b, $y + $b, $w - 2 * $b, $h - 2 * $b)
})
$timer = New-Object Windows.Forms.Timer
$timer.Interval = $Seconds * 1000
$timer.Add_Tick({ $form.Close() })
$form.Add_Shown({
    $form.Activate(); $timer.Start()
    if ($ShownEvent) { $null = [Threading.EventWaitHandle]::OpenExisting($ShownEvent).Set() }
})
[Windows.Forms.Application]::Run($form)
