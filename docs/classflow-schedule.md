# OneByOne 课表管理接入

教师在控制面板打开「课表管理」后使用现有的 ClassFlow 服务。ClassFlow 的独立域名和嵌入域名指向**同一个应用进程和同一个数据库**。课程、课包、预约、学员档案和两端账号的对应关系均由 ClassFlow 保存。OneByOne 提供教师身份和可管理的学员名册，在训练看板保存已结束的课时。

## 首次启用

1. 为课表准备一个与 OneByOne 同站点的 HTTPS 子域名。例如主站使用 `onebyone.run` 时，可以使用 `schedule.onebyone.run`。让该子域名和 ClassFlow 原有域名都转发到原 ClassFlow 服务，保留原请求的 Host 和 HTTPS 协议。保留原有 ClassFlow 数据库连接。
2. 两边使用同一份随机服务密钥，至少 32 个字符。例如使用本地生成的 32 字节随机数的十六进制编码。密钥保存在服务配置中，切换前备份 ClassFlow 数据库。
3. 在 Hydro 的进程环境或当前配置目录的 `~/.hydro/env` 中设置下表参数。使用配置文件时每行写一个 `名称=值`。在 ClassFlow 网页服务和课时同步进程中设置对应的环境变量。

| 用途 | Hydro | ClassFlow |
| --- | --- | --- |
| OneByOne 公开源地址 | `CLASSFLOW_ISSUER` | `ONEBYONE_ISSUER` |
| ClassFlow 嵌入源地址 | `CLASSFLOW_EMBED_ORIGIN` | `CLASSFLOW_EMBED_URL` |
| ClassFlow 原有公开源地址 | 包含在下方回调清单 | `CLASSFLOW_PUBLIC_URL` |
| 两个服务的密钥 | `CLASSFLOW_SHARED_SECRET` | `CLASSFLOW_SHARED_SECRET` |
| 新旧教师分界 | `CLASSFLOW_CUTOVER_AT` | 由 OneByOne 提供 |
| 两个允许的完整回调地址 | `CLASSFLOW_CALLBACK_URLS` | 根据进入的域名选择 |

源地址包含协议和域名。回调清单写成 `https://<嵌入域名>/onebyone/callback,https://<原有域名>/onebyone/callback`。新旧分界使用首次正式启用时固定的带时区时间，例如 `2026-12-01T00:00:00+08:00`。以后升级继续使用同一时间。留空时已有账户都走原账号绑定流程。后台请求默认使用公开源地址，也可以分别配置 `CLASSFLOW_INTERNAL_ORIGIN` 和 `ONEBYONE_BACKCHANNEL_URL` 指向相应服务的受信入口。

4. 会话 Cookie 分别限定在签发它的主机。嵌入域名允许 OneByOne 作为页面父级，反向代理需保留应用返回的 `Content-Security-Policy`。检查站点自己的安全响应头设置，避免额外的禁止嵌入规则覆盖该子域。独立站继续沿用原有设置。
5. ClassFlow 启动时会在原库补建教师绑定、学员对应、忽略名单和课时同步所用的数据表。先启动网页服务，再用相同环境和数据库托管一个开机自启的 `python -m flask --app run onebyone-deliver-lessons` 进程。ClassFlow 项目中的 `docs/TRAINING_TIME_SYNC.md` 附有进程配置示例和查询积压的方法。Hydro 的学员创建通知随应用启动。Hydro 发布使用已在本地构建并提交的静态资源。

## 首次使用与验收

- 老师使用原有 OneByOne 账号进入课表时，先验证自己的 ClassFlow 登录凭据，再逐一确认双方有效学员。界面列出同名学员的账号和编号。已有学员可以对应，缺少的档案可以补建，部分完成后可以继续。两个账号的密码各自保管。
- 暂时不排课的学员可以选择「忽略该学员」。两边名单均已处理即可进入课表。之后可以在嵌入课表的「学员管理 → 管理学员对应」中恢复对应。
- 原有 ClassFlow 学员缺少 OneByOne 账号时，在该学员行点「创建 OneByOne 账号」，选择教室、设置初始密码，再点「创建并对应学员」。对应关系按原档案编号保存，原有课程会出现在新账号的月历中。遇到登录名占用时可换名，已有账号也可以回到名单手动对应。
- 已对应的学员在 OneByOne 首页可查看下一节课的北京时间，点击卡片打开本人的只读月历。小组课只显示本人的上课安排。
- 分界之后注册的教师第一次使用课表或从学员管理新增学员时自动建立 ClassFlow 身份。在嵌入的课表中选择「在 OneByOne 新增学员」，会打开该老师有权使用的学员管理页面。OneByOne 建好学员后，ClassFlow 自动建立对应档案和学员登录名。需要使用独立学员端时，老师可以通过原有的「重置密码」发放初始密码。
- 用测试教师从 OneByOne 排一节课，再从 ClassFlow 独立教师入口打开，应看到同一条课程。OneByOne 老师可收藏 ClassFlow 独立域名下的 `/onebyone/start`，或访问 `/auth/login?onebyone=1` 并选择「使用 OneByOne 教师账号登录」。ClassFlow 原有用户继续使用原登录页、密码和微信入口。
- 原定 10:00–11:00 的课在 10:50 完课，应在 ClassFlow 立即显示已完课。11:00 到达后，常驻进程自动发送原定 60 分钟，在 OneByOne 学员训练看板核对。逐个核对小组课的学员。重复投递同一课次沿用原编号，训练时长只累计一次。
