# HoYoCalendar CLI

让本机 agent 把用户已经确认的事项加入 HoYoCalendar。支持日期、时间、提前提醒，以及断线后用同一请求编号重试。

## 安装

需要 Node.js 18 或以上版本。在同一 Windows 用户下打开 HoYoCalendar 桌面端 3.0.18 或以上版本，驻留托盘也可以连接。

仅安装命令行可运行

```powershell
npm install -g https://github.com/wujing1997/hoyocalendar-cli/releases/download/v1.0.0/hoyocalendar-cli-1.0.0.tgz
hoyocalendar status
```

如需 Codex 或 Claude Code 在对话中主动询问，可改用配套安装脚本，一次安装 CLI、技能和当前用户的会话指引。它会向 Codex 以及已存在的 Claude Code 配置目录追加一条规则。安装后打开新会话。

```powershell
git clone --branch v1.0.0 https://github.com/wujing1997/hoyocalendar-cli.git
cd hoyocalendar-cli
.\scripts\install-agent-cli.ps1
hoyocalendar status
```

## 创建日程

先准备草案，核对当地日期、时间和提醒。例如在 PowerShell 中运行

```powershell
$fields = @('--title', '项目复盘', '--date', '2027-01-08', '--time', '15:00', '--reminder', '10')
$draft = hoyocalendar prepare @fields | ConvertFrom-Json
$draft.event
```

用户确认后，用原来的字段和编号保存

```powershell
hoyocalendar add @fields --request-id $draft.requestId --confirm
```

成功后返回日程 ID。请求超时可用同一组参数和编号重试。只有日期的安排可以省略时间和提醒。草案可以离线生成，写入需要桌面端在线运行；云端同步遵循桌面端当前的账号与网络状态。
