@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите его с https://nodejs.org и запустите снова.
  pause
  exit /b 1
)

where cloudflared >nul 2>nul
if errorlevel 1 (
  echo cloudflared не найден. Установите Cloudflare Tunnel и запустите снова.
  echo https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Устанавливаю зависимости...
  call npm install
  if errorlevel 1 (
    echo Не удалось установить зависимости.
    pause
    exit /b 1
  )
)

echo Запускаю сервер на http://127.0.0.1:3000
start "watch-together-server" cmd /k "node server.js"

timeout /t 2 /nobreak >nul

echo.
echo Открываю HTTPS-туннель. Скопируйте ссылку вида https://....trycloudflare.com
echo Её можно отправить друзьям. Пока окно открыто, комната доступна.
echo.
cloudflared tunnel --url http://127.0.0.1:3000

echo.
echo Туннель остановлен. Сервер можно закрыть в отдельном окне.
pause
