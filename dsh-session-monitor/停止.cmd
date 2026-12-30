@echo off
chcp 65001 >nul
cd /d "%~dp0"
node -e "try{const fs=require('fs');const p=JSON.parse(fs.readFileSync('.data/endpoint.json','utf8'));process.kill(p.pid);console.log('已停止后台服务，PID',p.pid)}catch(e){console.log('后台服务没有在运行')}"
