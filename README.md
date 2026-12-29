# HoYoCalendar CLI

让 Muse 等远程 Agent 通过 HoYoCalendar 云端账号管理日历。电脑关机也能保存，登录同一账号的客户端下次同步时可见。Windows 上仍可使用原来的本机模式。

[下载 Skill 和 CLI 合集](https://github.com/wujing1997/hoyocalendar-cli/releases/download/v1.2.0/hoyocalendar-skill-1.2.0.zip) · [查看 Skill](skills/hoyocalendar/SKILL.md) · [GitHub Release](https://github.com/wujing1997/hoyocalendar-cli/releases/tag/v1.2.0)

## 给 Muse 的接入步骤

远程环境需要能执行 Node.js 18.7 或更高版本、访问 HoYoCalendar 的 HTTPS 服务，并为每位用户保留独立的私有主目录。建议使用当前受支持的 Node.js LTS 版本。

1. 如果平台支持导入 Skill，导入上面的 ZIP 或解压到技能目录。包内自带 CLI，无需 npm 安装。进入解压后的 `hoyocalendar` 目录，用 `node scripts/cli/src/cli/calendar.js cloud --help` 验证。下文的 `hoyocalendar` 均可替换为 `node <该目录的绝对路径>/scripts/cli/src/cli/calendar.js`。
2. 如果只有终端，在 Muse 运行命令的环境安装 CLI，并用 `hoyocalendar skill` 输出完整技能，保存到该 Agent 的技能或长期指令中。仅安装命令行不会开启主动调用。
3. 在相同环境私密授权。先核对 `cloud status`，再通过一次只读日程查询确认账号。平台的命令执行审批仍然生效。

```sh
npm install -g --ignore-scripts https://github.com/wujing1997/hoyocalendar-cli/releases/download/v1.2.0/hoyocalendar-cli-1.2.0.tgz
hoyocalendar --version
hoyocalendar skill
hoyocalendar cloud --help
```

可以把下面这段话加入 Muse 的常驻指令。

> 对话中有确定的约定、截止日期或要跟进的事时，主动使用 hoyocalendar 技能，询问我是否记入日历。用 cloud 模式查询和修改。我的明确日程指令就是对这项操作的授权。信息有歧义、涉及未确认的范围或有多个备选时先问我。收到成功回执后再告诉我已保存。不要在聊天中索要或展示凭据。

如果平台不能运行命令或不能提供私密授权通道，单独导入技能文档无法连接账号。此版本只使用现有云端接口，无需启动桌面端、开放本机端口或部署新服务。

## Muse 设备授权登录

推荐在 Muse 的私有命令执行环境中运行下面的命令。你的密码只需在本人浏览器的 HoYoCalendar 页面输入。

```sh
hoyocalendar cloud login --device
```

1. Muse 将返回的 `verificationUrl` 和一次性短码 `userCode` 提供给你。只批准自己刚发起的请求。验证码有效期为 10 分钟。
2. 在自己的浏览器打开 [HoYoCalendar 授权页](https://124.220.210.116/api/v1/auth/device)，核对地址，输入短码和日历账号密码，勾选并授权。不要把密码发给 Muse。
3. 让 Muse 在同一运行环境执行 `hoyocalendar cloud status`。出现 `ready: true` 即完成。等待时返回 `pending`，请间隔至少 5 秒再检查。后续的云端命令也会尝试领取已批准的会话。拒绝后停止，过期后重新发起。
4. 设备获得完整账号会话，包括读写和删除日程。请仅在可信、持久且私有的环境授权。需要解绑时，在日历的设备会话中撤销对应的 Muse 设备，或运行 `hoyocalendar cloud logout`。

## 其他私密授权方式

在由你掌控的私密交互式终端运行以下命令。输入密码时不回显。请在运行 CLI 的那台机器上登录。

```sh
hoyocalendar cloud login --email "你的账号邮箱"
hoyocalendar cloud status
hoyocalendar cloud list --from 2027-01-08
```

无人值守环境可让平台的密钥管理器将包含 `email` 与 `password` 两项的 JSON 直接送到 `hoyocalendar cloud login --credentials-stdin` 的标准输入，或只把密码送到 `cloud login --email EMAIL --password-stdin`。也可通过受信任的执行环境注入短期 `HOYOCALENDAR_ACCESS_TOKEN`。该变量优先于本机登录，需外部管理续期和撤销，设置期间禁用 CLI 登录及退出。

**权限和存储**　登录授予账号级会话，能读取和修改整个云日历。只在信任的单用户环境授权。不要把密码、令牌或会话文件放进对话、命令参数、日志、Git 仓库或共享目录。不要把个人电脑上的桌面端连接文件发给远程 Agent。

- CLI 不保存密码。访问令牌和续期令牌以未加密的 JSON 保存在 `~/.hoyocalendar-cli/cloud-session.json`，自动续期。Linux 下目录权限为 `700`，文件为 `600`。Windows 请检查个人目录访问权限。
- `hoyocalendar cloud logout` 会请求撤销当前登录，并清除本机保存的会话和草案。也可通过 HoYoCalendar 的设备会话列表撤销以 `Muse · HoYoCalendar CLI` 开头的设备。
- 各个命令串行运行。若意外退出后一直提示忙，先确认 `~/.hoyocalendar-cli/busy.lock` 中记录的进程已结束，再清除该锁文件。不同账号请使用独立的系统用户和主目录。

## 查询、预览和保存

`cloud list` 按日期展开日程，起止日都包含，单次最多 31 天。省略结束日只查当天。查询不会把逾期的旧任务复制到之后每一天。可按标题、地点、备注或日历名筛选。返回的 `id` 为云端 UUID。

```sh
hoyocalendar cloud list --from 2027-01-04 --to 2027-01-10 --query "复盘"
hoyocalendar cloud prepare --title "项目复盘" --date 2027-01-08 --time 15:00 --reminder 10
```

`prepare` 只生成草案。核对 `actions` 中的变更前后内容和日期。用户同意后，将 `REQUEST_ID` 换成返回的 `requestId`，执行下面的命令。拒绝时用 `discard` 代替 `apply` 并去掉 `--confirm`。

```sh
hoyocalendar cloud apply --request-id REQUEST_ID --confirm
```

其他操作同样先预览，再对各自的草案执行批准或放弃。将 `EVENT_ID` 换成查询得到的目标 ID。以下各行是独立示例。

```sh
hoyocalendar cloud prepare --action update --id EVENT_ID --scope all --date 2027-01-09 --time 16:00
hoyocalendar cloud prepare --action update --id EVENT_ID --scope single --on 2027-01-08 --time 16:00
hoyocalendar cloud prepare --action delete --id EVENT_ID --scope future --on 2027-01-08
hoyocalendar cloud prepare --action complete --id EVENT_ID --on 2027-01-08
hoyocalendar cloud prepare --action reopen --id EVENT_ID --on 2027-01-08
```

| 参数 | 行为 |
| --- | --- |
| `--scope all` | 整条记录，普通日程改期或删除时使用 |
| `--scope single --on 日期` | 仅修改当天标题、时间、地点、备注、紧急程度、提前提醒，或跳过这一次。不能跨日移动，不用于截止任务 |
| `--scope future\|past --on 日期` | 从该日开始或截至该日，包含当天，必要时拆分记录 |
| `--time HH:MM --reminder 分钟` | 提前提醒为 0 到 1440 整数分钟，0 取消提前提醒。省略时间可创建全天日程 |
| `--duration 分钟` | 专注目标，创建时为正整数，修改时 0 清除目标 |
| `--location`、`--note`、`--calendar`、`--urgency` | 地点、备注、日历名、紧急程度（`normal` 或 `high`） |

复杂结构可通过 `hoyocalendar cloud prepare --json-stdin` 输入一个动作，使用桌面日历相同的日程字段。下面是每周一、三的专注任务。周日为 0。重复、长期和截止三种类型互斥。

```json
{"type":"create","event":{"event":"读书","date":"2027-01-04","time":"09:00","isRecurring":true,"recurringType":"weekly","recurringDays":[1,3],"targetDurationMinutes":30}}
```

## 用日历内置 Agent 规划

```sh
hoyocalendar cloud plan --date 2027-01-08 --message "下周找两个空闲的上午，给我两个备选的读书时间"
```

`--date` 是规划基准日，默认按日历助手的北京时间计算。`plan` 会向日历助手发送本次指令与最多 500 条日程快照，默认使用账号保存的偏好，可用 `--no-preferences` 关闭。每次规划使用独立会话，可能消耗助手额度。明确的结构化操作用 `prepare` 即可，无需调用模型。

无候选时只返回消息。有多个动作时，使用 `cloud apply --request-id REQUEST_ID --select 1,3 --confirm` 明确选择已经获准的编号，从 1 开始。相同 `group` 最多选一个，未选的候选会被放弃。同一日程的多项改动请合并或逐次重新预览。

## 保存结果与重试

- 只有 `saved: true` 表示云端确认了本次保存。`receiptPending: true` 表示日程已经保存，助手回执待补。重试用完全相同的请求编号和选择。
- 草案绑定账号及本机主目录，包含所涉日程内容。有效期 24 小时，过期文件在后续调用时清理。完成后只留重试需要的记录。
- 提交前核对云端版本，遇到冲突停止，请重新查询并确认。多项操作和拆分可能部分成功。网络超时先核对云端，用原编号重试，不要重新创建一份。换了机器、过期或遗失草案时必须先核对日历。

## 原有 Windows 本机模式

需要同一系统用户下的 HoYoCalendar 3.0.18 或以上版本，驻留托盘即可。只安装命令行可沿用上面的 npm 命令。以下配套脚本会安装 CLI、技能，并向 Codex 和已存在的 Claude Code 配置目录追加一条主动询问规则。安装后开启新会话。

```powershell
git clone --branch v1.2.0 https://github.com/wujing1997/hoyocalendar-cli.git
cd hoyocalendar-cli
.\scripts\install-agent-cli.ps1
hoyocalendar status
$fields = @('--title', '项目复盘', '--date', '2027-01-08', '--time', '15:00', '--reminder', '10')
$draft = hoyocalendar prepare @fields | ConvertFrom-Json
$draft.event
```

用户确认后用 `hoyocalendar add @fields --request-id $draft.requestId --confirm` 写入本机。云端同步遵循桌面端当前账号与网络状态。同一事项只选一个写入通道。

## 开发与验证

运行 `npm test` 执行隔离测试。用 `npm pack` 生成 CLI 包，`python scripts/package-skill.py dist` 生成带 CLI 的技能 ZIP。日程规则复用 [HoYoCalendar 桌面端 EventStore](https://github.com/wujing1997/hoyoCalendarV1/blob/00d3916/src/core/event-store.js)，云端预览使用内存副本和云端 UUID，不读取桌面文件。
