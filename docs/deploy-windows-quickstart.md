# Быстрый запуск Safar на Windows-сервере рядом с Кассой

Короткий путь для первого запуска: Safar ставится на тот же сервер, где уже работает Касса, с отдельной базой в том же PostgreSQL 16 и отдельным адресом. Полные скрипты установки, обновления и резервных копий будут в задаче 20; здесь всё делается руками, шаг за шагом.

Все команды выполняются в **PowerShell от имени администратора**.

> **Что не проверено.** Эти шаги составлены по скриптам Кассы и по коду Safar и ни разу не выполнялись на вашем сервере. Если шаг выдаёт ошибку, остановитесь и пришлите её текст разработчику: следующий шаг делать не нужно.

## Что должно быть заранее

| Что | Как проверить |
|---|---|
| Node.js 22.12 или новее | `node -v` |
| Git | `git --version` |
| PostgreSQL 16 или новее, служба работает | `Get-Service *postgres*` |
| Пароль пользователя `postgres` | тот, что задавали при установке PostgreSQL |
| Бот в Telegram | создан в @BotFather, токен у вас |
| Адрес для Safar | поддомен, например `safar.example.uz`, его DNS-запись указывает на внешний IP сервера |
| Ваш Telegram ID | число, его показывает @userinfobot |

Ниже везде вместо `safar.example.uz` подставляйте свой адрес.

**Версия PostgreSQL.** В командах ниже стоит `16`. Если на сервере другая версия, подставьте её номер в путь к `psql.exe` и `pg_dump.exe` и в имя службы (`postgresql-x64-18` для версии 18). Узнать версию и путь:

```powershell
Get-CimInstance Win32_Service -Filter "Name LIKE '%postgres%'" | Select-Object Name, PathName | Format-List
```

Safar проверялся тестами на PostgreSQL 16.

## 1. Код и сборка

```powershell
git clone https://github.com/SalikhovIbrohim/fura.git C:\safar\app
```

```powershell
cd C:\safar\app
```

```powershell
npm ci
```

```powershell
npm run build
```

Сборка занимает несколько минут. В конце не должно быть слова `error`.

## 2. База данных

Откройте консоль PostgreSQL (спросит пароль пользователя `postgres`):

```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres
```

Внутри неё выполните две команды. Пароль придумайте свой, **только из латинских букв и цифр**: он попадёт в адрес подключения, а знаки вроде `@` или `#` его ломают.

```sql
CREATE ROLE safar LOGIN PASSWORD 'ВашПароль123';
```

```sql
CREATE DATABASE safar OWNER safar ENCODING 'UTF8' TEMPLATE template0;
```

Выход из консоли: `\q`.

База Кассы при этом не затрагивается: у Safar своя база и свой пользователь.

## 3. Файл настроек

```powershell
New-Item -ItemType Directory -Force C:\safar\config, C:\safar\logs, C:\safar\service
```

```powershell
notepad C:\safar\config\safar.env
```

Вставьте текст ниже и замените четыре значения: пароль базы, токен бота, имя бота и адрес.

```
DATABASE_URL=postgres://safar:ВашПароль123@127.0.0.1:5432/safar
PORT=3100
HOST=127.0.0.1
NODE_ENV=production
TRUST_PROXY=127.0.0.1
PUBLIC_ORIGIN=https://safar.example.uz
TELEGRAM_BOT_TOKEN=токен-из-BotFather
TELEGRAM_BOT_USERNAME=имя_бота_без_собаки
```

Порт `3100` выбран, чтобы не совпасть с Кассой (у неё `3000`). Если `3100` занят, возьмите другой и используйте его же в шагах 6 и 7.

Токен бота это секрет. Он хранится только в этом файле: не отправляйте его в чат и не добавляйте в репозиторий.

Курсы валют сервер берёт сам с сайта Центрального банка Узбекистана (`https://cbu.uz`, ключ не нужен): вскоре после запуска и затем каждые три часа. Для этого серверу нужен выход в интернет по HTTPS к `cbu.uz`. Если его нет, админ вводит курсы вручную в разделе «Справочники», «Курсы валют», а чтобы сервер не пытался, добавьте строку `RATES_AUTO_REFRESH=0`. День считается по ташкентскому времени; для другого пояса добавьте строку `TIME_ZONE`, например `TIME_ZONE=Asia/Almaty`.

## 4. Проверочный запуск

```powershell
cd C:\safar\app
```

```powershell
node --env-file=C:\safar\config\safar.env server\dist\main.js
```

Сервер сам создаст таблицы и останется работать в этом окне. Откройте **второе** окно PowerShell и проверьте:

```powershell
Invoke-RestMethod http://127.0.0.1:3100/api/health
```

Ожидаемый ответ: `status: ok`, `database: up`. После проверки вернитесь в первое окно и остановите сервер клавишами `Ctrl+C`.

## 5. Компания и первый админ

```powershell
node --env-file=C:\safar\config\safar.env server\dist\admin\cli.js create-company --name "Название фирмы" --app-name "Safar"
```

Команда напечатает номер компании (для первой это `1`). Затем добавьте себя, подставив свой Telegram ID:

```powershell
node --env-file=C:\safar\config\safar.env server\dist\admin\cli.js add-member --company 1 --telegram-id 123456789 --name "Ваше имя" --role admin
```

Владельца и водителей потом пригласите сами в приложении, в разделе «Люди» (см. «Пригласить человека» ниже).

Если свой Telegram ID узнать не получается, первого админа тоже можно пригласить ссылкой: команда `create-invite` из раздела «Пригласить человека». Ссылка заработает после шагов 6, 7 и 8.

## 6. Адрес и HTTPS

HTTPS на сервере держит Caddy. Сначала узнайте, откуда он запущен и какой файл настроек читает:

```powershell
Get-CimInstance Win32_Process -Filter "Name='caddy.exe'" | Select-Object CommandLine | Format-List
```

Ниже `<папка Caddy>` это папка из этого вывода, в ней лежат `caddy.exe` и `Caddyfile`.

**Адрес без своего домена.** Если домена нет, подойдёт адрес сервиса sslip.io, который сам указывает на IP из своего имени: для сервера `203.0.113.7` это `safar.203-0-113-7.sslip.io`. DNS-запись создавать не нужно.

Сделайте копию настроек:

```powershell
Copy-Item "<папка Caddy>\Caddyfile" "<папка Caddy>\Caddyfile.before-safar.bak"
```

Допишите в конец файла сайт Safar (со своим адресом и портом). Текст только латиницей, чтобы не испортить кодировку файла:

```powershell
Add-Content "<папка Caddy>\Caddyfile" "`r`n# Safar: fleet accounting, its own service on this machine (SafarApp, port 3100).`r`nsafar.example.uz {`r`n`treverse_proxy 127.0.0.1:3100`r`n}"
```

Проверьте файл. Если проверка пишет ошибку, верните копию и остановитесь:

```powershell
& "<папка Caddy>\caddy.exe" validate --config "<папка Caddy>\Caddyfile" --adapter caddyfile
```

Примените без остановки остальных сайтов:

```powershell
& "<папка Caddy>\caddy.exe" reload --config "<папка Caddy>\Caddyfile" --adapter caddyfile
```

Вернуть как было: скопировать `Caddyfile.before-safar.bak` поверх `Caddyfile` и повторить `reload`.

## 7. Служба Windows

Чтобы Safar работал без открытого окна и поднимался после перезагрузки, он ставится службой через WinSW, тем же способом, что и Касса.

```powershell
Copy-Item C:\kassa\tools\WinSW-x64.exe C:\safar\service\SafarApp.exe
```

```powershell
notepad C:\safar\service\SafarApp.xml
```

Вставьте:

```xml
<service>
  <id>SafarApp</id>
  <name>SafarApp</name>
  <description>Safar: the application server (Node.js).</description>
  <executable>C:\Program Files\nodejs\node.exe</executable>
  <arguments>--env-file="C:\safar\config\safar.env" server/dist/main.js</arguments>
  <workingdirectory>C:\safar\app</workingdirectory>
  <depend>postgresql-x64-16</depend>
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <logpath>C:\safar\logs</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
```

```powershell
C:\safar\service\SafarApp.exe install
```

```powershell
Start-Service SafarApp
```

Проверка с самого сервера и снаружи:

```powershell
Invoke-RestMethod http://127.0.0.1:3100/api/health
```

```powershell
Invoke-RestMethod https://safar.example.uz/api/health
```

Первый запрос по HTTPS может занять до минуты: Caddy выпускает сертификат.

## 8. Привязка к боту

В @BotFather:

1. `/setdomain`, выберите бота, отправьте `safar.example.uz`. Это нужно для входа через Telegram в обычном браузере.
2. `/setmenubutton`, выберите бота, отправьте адрес `https://safar.example.uz` и подпись кнопки, например `Safar`. В чате с ботом появится кнопка, которая открывает приложение.
3. `/mybots`, выберите бота, затем `Bot Settings`, затем `Configure Mini App`. Включите `Enable Mini App` (это Main Mini App бота) и отправьте адрес `https://safar.example.uz`. Без этого шага ссылки-приглашения вида `t.me/<имя_бота>?startapp=...` не открывают приложение: Telegram покажет только чат с ботом.

## 9. Бот принимает доказательства расходов

Когда категория расхода требует доказательства, бот пишет водителю в личный чат, что прислать, а водитель отвечает ему фото, видео или видео-кружком. Чтобы это работало, Telegram должен доставлять серверу то, что пишут боту. Сервер сам сообщает Telegram свой адрес при каждом запуске (нужны `TELEGRAM_BOT_TOKEN` и `PUBLIC_ORIGIN` из шага 3 и `NODE_ENV=production`). В @BotFather для этого ничего настраивать не нужно.

Что должно быть верно:

1. Адрес из `PUBLIC_ORIGIN` открывается из интернета по HTTPS с настоящим сертификатом (шаг 6): Telegram шлёт запросы на `https://safar.example.uz/api/telegram/webhook`. Адрес только внутри локальной сети не подойдёт.
2. Сервер может обращаться к `https://api.telegram.org`: так бот пишет водителям и так владелец смотрит присланные файлы в приложении. Проверка с сервера: `Invoke-WebRequest https://api.telegram.org -UseBasicParsing` должен ответить, а не оборваться по времени.
3. У бота один получатель сообщений. Если тем же токеном пользуется другая программа (читает сообщения бота сама), доказательства до Safar не дойдут: у Safar должен быть свой бот.
4. Каждый водитель один раз открыл чат с ботом и нажал Start. Бот не может написать первым тому, кто его не запускал; приложение в этом случае показывает водителю подсказку и кнопку «Открыть чат с ботом».

Проверка с сервера:

```powershell
cd C:\safar\app
```

```powershell
node --env-file=C:\safar\config\safar.env server\dist\admin\cli.js webhook-info
```

Команда печатает имя бота, адрес, на который Telegram доставляет сообщения (должен быть ваш адрес с `/api/telegram/webhook` на конце), сколько сообщений ждут доставки и последнюю ошибку доставки. Если адрес пустой или чужой, либо сервер при запуске не смог связаться с Telegram (в журнале строка `Telegram was not told where to deliver`), зарегистрируйте адрес вручную:

```powershell
node --env-file=C:\safar\config\safar.env server\dist\admin\cli.js set-webhook
```

Запросы Telegram сервер узнаёт по секрету в заголовке. Секрет выводится из токена бота сам, задавать его не нужно. Свой секрет можно задать строкой `TELEGRAM_WEBHOOK_SECRET=...` (латинские буквы, цифры, `_` и `-`); после этого перезапустите службу или выполните `set-webhook`. Если токен бота меняли в @BotFather, тоже перезапустите службу: секрет изменится вместе с токеном.

Файлы доказательств хранятся в Telegram, а не на сервере. Приложение показывает владельцу фото и видео до 20 МБ; видео крупнее остаётся в чате водителя с ботом.

## 10. Проверка

1. Откройте чат с ботом в Telegram на телефоне и нажмите кнопку меню.
2. Приложение должно открыться и показать главную страницу с вашим именем и ролью «Администратор».
3. В разделе «Люди» нажмите «Пригласить», создайте приглашение для владельца и перешлите ему ссылку.
4. В «Настройках» переключите язык на узбекский и обратно.
5. После первого расхода водителя в категории с доказательством (например, «Дизель») бот должен написать водителю, а после его ответа с фото расход на странице рейса получает пометку «Доказательство есть».

Если вместо главной страницы появился экран «нет доступа», значит Telegram ID в шаге 5 введён не тот: экран показывает ваш настоящий ID, добавьте его командой из шага 5.

## Пригласить человека

Человека добавляют ссылкой-приглашением. Его Telegram ID знать не нужно.

В приложении:

1. Откройте раздел «Люди» и нажмите «Пригласить».
2. Введите имя и выберите роль. Приложение покажет личную ссылку.
3. Нажмите «Отправить в Telegram» и выберите чат с этим человеком (или «Скопировать ссылку» и вставьте её в сообщение сами).
4. Человек нажимает на ссылку, приложение открывается, и он уже внутри, с этим именем и ролью.

Ссылка работает один раз, для одного человека, и действует 7 дней. Пока по ней не вошли, она видна в «Люди», в списке «Приглашения»: там её можно скопировать заново или отозвать. Способ «Добавить по Telegram ID» остался запасным.

С сервера (например, чтобы пригласить самого первого админа, когда в приложении ещё никого нет):

```powershell
cd C:\safar\app
```

```powershell
node --env-file=C:\safar\config\safar.env server\dist\admin\cli.js create-invite --company 1 --name "Имя человека" --role admin
```

Роль одна из `admin`, `owner`, `driver`, `office`. Команда напечатает две ссылки: `Telegram` (открывает приложение внутри Telegram, для неё нужен шаг 3 из раздела 8) и `Browser` (для обычного браузера). Перешлите человеку первую. Ссылки собираются из `TELEGRAM_BOT_USERNAME` и `PUBLIC_ORIGIN` в файле настроек.

Ссылка это пропуск: кто первым её откроет, тот и войдёт. Отправляйте её только самому человеку, не в общий чат.

## Обновление до новой версии

Одной строкой, в PowerShell от имени администратора:

```powershell
cd C:\safar\app; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1
```

Скрипт останавливает службу, берёт новый код, ставит пакеты, собирает, запускает службу и ждёт, пока приложение ответит. Новые таблицы в базе приложение создаёт само при запуске. Приложение недоступно одну-две минуты.

После обновления до версии с доказательствами расходов (бот принимает фото и видео) один раз проверьте доставку сообщений боту командой `webhook-info` из раздела 9.

В конце скрипт пишет зелёным `Updated: ...`. Если написал красным `NOT UPDATED`, служба всё равно запущена снова на том, что было собрано; пришлите текст ошибки разработчику.

## Что этот быстрый путь не делает

- Нет резервных копий базы Safar. До задачи 20 делайте копию вручную перед каждым обновлением: `& "C:\Program Files\PostgreSQL\16\bin\pg_dump.exe" -U postgres -Fc -f C:\safar\safar.dump safar`.
- Служба работает под системной учётной записью, а не под отдельной с урезанными правами, как у Кассы.
- Нет автоматического обновления и возврата к прежней версии при сбое.

Всё это входит в задачу 20.
