@echo off
setlocal
chcp 65001 >nul
net session >nul 2>&1
if errorlevel 1 (
    echo.
    echo   需要管理员权限：右键本文件 →「以管理员身份运行」。
    echo.
    pause
    exit /b 1
)

netsh advfirewall firewall delete rule name="DSH Session Monitor 47810" >nul 2>&1
netsh advfirewall firewall add rule name="DSH Session Monitor 47810" dir=in action=allow protocol=TCP localport=47810 profile=any
if errorlevel 1 (
    echo 添加防火墙规则失败。
    pause
    exit /b 1
)
echo.
echo   已放行 TCP 47810（仅本机服务使用；仍然需要访问令牌才能读取）。
echo   手机才能通过局域网 / Tailscale 连到这台电脑。
echo.
pause
