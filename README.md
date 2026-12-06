# 物流报价网站

按渠道 / 国家 / 重量 / 尺寸算运费、毛利和建议售价的物流报价系统。

前端纯原生 JS + 后端 Node 原生 http，**Node 端零第三方依赖**（不需要 `npm install`），
数据用 JSON 文件存。总管理员可以创建多个独立管理员，每个管理员维护自己的价格表；
普通账号由所属管理员创建，只读访问该管理员的价格表，不能看到其他管理员的数据。

整表导入额外需要 Python 3、固定版本的 `openpyxl` 和 `defusedxml`；
Docker 镜像和一键安装脚本会用锁定哈希的独立 Python 环境自动安装。

---

## 一条命令装起来

在一台新服务器上运行。脚本会自动安装 Node 22+、nginx、Python 3、固定版本
`openpyxl 3.1.5` 和 certbot：

```bash
curl -fsSL https://raw.githubusercontent.com/Berg-E5/logistics-quote/main/deploy/bootstrap.sh \
  | sudo bash -s -- <你的域名>
```

脚本会下载程序包、安装系统依赖、配置 systemd 和 nginx、申请 HTTPS 证书、
启用自动续签、配置每日加密备份，并创建全新的 admin 账号。小内存新机还会自动补
2 GB Swap，并启用 fail2ban 的 SSH 防护。没有域名的测试环境可在末尾加 `skip-ssl`。

起好之后：

- 前台报价：<https://你的域名/>
- 工作区总览：<https://你的域名/admin/overview>
- 价格表管理：<https://你的域名/admin>
- 导入中心：<https://你的域名/admin/import>
- 成员管理：<https://你的域名/admin/users>
- 改动记录：<https://你的域名/admin/changes>
- 总管理员专属：<https://你的域名/admin/workspaces>（工作区）、<https://你的域名/admin/security>（登录与安全）

## 其它方式

**在你自己的电脑上远程装**（自动传包 + 远程安装）：

```bash
bash deploy/install-remote.sh root@新服务器 quote.example.com
```

**手动三步**：

```bash
git clone https://github.com/Berg-E5/logistics-quote.git
cd logistics-quote
sudo bash deploy/install.sh <你的域名>
```

**想用 Docker**（从源码 build，不依赖任何镜像仓库）：

```bash
git clone https://github.com/Berg-E5/logistics-quote.git
cd logistics-quote && docker compose up -d
```

### Windows 桌面客户端

`desktop/` 下是 Electron 强制中央服务器版。首次运行只允许填写并验证中央服务器地址，
默认 `https://quote.byberg.store`。客户端不启动本地 Node 服务、不创建本机管理员，
也不携带 Python、openpyxl 或商业价格数据；没有服务端账户就无法登录。

中央服务器保存总管理员、多个独立管理员、各自普通用户和价格表。管理员 A 的普通用户
只能读取 A 的价格表，管理员 B 的普通用户只能读取 B 的价格表。连接失败时显示重试、
服务器设置和地址复制入口。窗口不会打开浏览器。

后台顶部固定显示当前工作区和价格表版本。用户管理分为“管理员账号”和“普通用户”：
管理员只能管理自己名下成员，总管理员可以创建管理员。新建或重置的临时密码首次登录
必须修改；账号支持停用、启用、重置密码和退出所有设备。

服务端后台已升级为工作台布局：左侧提供工作区总览、价格表、导入中心、成员管理、
改动记录；总管理员另有管理员与工作区、登录与安全页面。导入中心会先展示新增、删除和
价格变化预览，确认后才会发布价格。

前台报价页已增加工作区/价格版本状态、推荐渠道卡、渠道与成本筛选、不可发原因、
报价摘要复制、参数分享、最近报价历史和移动端单栏布局。报价历史按浏览器和登录账号
保存在本机。

```powershell
cd desktop
npm install
npm start
```

构建 Windows 安装程序：

```powershell
cd desktop
npm run dist
```

安装包输出到 `desktop/dist/LogisticsQuote-Setup-*.exe`。安装包只包含 Electron 客户端，
不再携带 Node 服务端、公共网页、Python 或 openpyxl。
客户端会检查 GitHub 最新 Release 并给出下载入口，不会静默安装未签名更新。
安装包未做代码签名，Windows 可能显示“未知发布者”；下载后请核对 Release 页公布的
SHA-256。

---

## 功能

**前台**（报价用）

- 选国家 → 选重量和尺寸 → 实时算出各渠道的定价成本、建议售价、当地售价、毛利
- 运费 / 挂号费 / 体积除数逐档可见，按定价成本升序排
- 「只显示可发的」默认勾上，不可发的渠道不参与最低价
- 最低价用**绿色**标出来；不可发行显示 `–`、点不动、给出不可发原因
- **空运 / 海运分类**：按报价表的「参考时效」自动分 —— 时效落在 18-30 这一档算海运，
  其它算空运（云途/4PX 的空运专线写「工作日」，海运大包专线写自然天）
- 成本对比图只画最便宜的 4 条，并写明「共 N 个可发渠道」
- 汇率默认取**中国银行现汇买入价**（贴近实际结汇；可通过 `QUOTE_FX_MODE=sell` 切换为现汇卖出价），服务端每 60 秒刷新一次，中行挂了才退回国际源

**后台**

- 改价页：按 23 个渠道分组折叠，翻页按渠道算；运费 / 挂号费 / 体积数在表格里直接改
- 顶部紧凑仪表条 + 23 根渠道分布柱（柱高 = 档位数，点柱子筛该渠道）
- 锁定费率：被锁的档位整表导入时不会被覆盖
- 整表导入：选报价表 → 七步管道抽取 → 逐条差异明细（新增 / 变动 / 删除）
- 改动记录：谁在什么时候把哪一档从多少改成多少
- 用户管理：账号独立数据、登录失败锁 IP、管理员解封

**计算规则**

- 定价成本 = 运费 + 挂号费 + 附加费 + 采购价
- 三档售价 = 定价成本 ÷ 0.7 / 0.65 / 0.6，再 ÷ 0.85
- 体积重 = 长 × 宽 × 高(cm) ÷ 国家除数；计费重取实际重量与体积重的较大值
- 专线三线（÷6000 / ÷10000 / ÷18000）在报价表里是三条独立产品线，
  网站**分行显示**并标「线内最低」，而不是合并成一个 MIN 价

规则骨架来自一份《物流定价计算器》，实际价格来自盛途的渠道报价表。
两套口径都有回归验证：原计算器口径 264 组 0 不一致，报价表口径 401 组 0 不一致。

---

## 技术栈

| 部分 | 用什么 |
|---|---|
| 后端 | Node.js（只用内置模块，`http`/`fs`/`crypto`/`path`/`os`/`child_process`） |
| 前台 | 原生 JavaScript（单表单表格，离线要能双击 `file://` 打开） |
| 后台工作台（7 页） | Vue 3 global build（vendored 在 `public/`，不用构建步骤） |
| 数据抽取 | Python 3 + openpyxl（读报价表 xlsx） |
| 样式 | 原生 CSS，令牌单一来源在 `public/ui-common.css` |

服务端没有 `package.json`、`node_modules` 或构建步骤；桌面客户端单独使用
`desktop/package.json` 构建。
改完刷新就生效。前台支持离线双击，所以不能用 ESM / Vite。

## 目录

```
├── server/          后端: server.js / db.js / users.js / user.js / 7 个后台工作台页面 / dash.css
├── public/          前台页面 + 引擎 + 样式 + Vue global build
├── 脚本/            数据抽取管道 (Python) + 验证脚本 (Node)
├── deploy/          install.sh / install-remote.sh / release.sh / backup.sh 等
├── desktop/         Windows Electron 客户端源码与打包配置
├── Dockerfile       Docker 镜像构建文件（同级有 docker-compose.yml）
├── engine.js        计算引擎 (浏览器和 Node 共用一份)
└── index.html       离线版 (双击即用)
```

## 脚本

| 脚本 | 作用 |
|---|---|
| `deploy/install.sh` | 自动装依赖 → systemd → nginx → 证书续签 → admin |
| `deploy/install-remote.sh` | 在本地跑一条命令，远程装到别的服务器 |
| `deploy/release.sh` | 打包 + 更新发布目录 |
| `deploy/bootstrap.sh` | 一条命令安装 (curl \| bash) |
| `deploy/backup.sh` | AES-256 加密备份，可推送私有 Git 异地仓库 |
| `deploy/quote-backup.timer` | 每天自动备份，默认保留 14 份 |
| `脚本/verify_calc.js` | 原计算器口径回归（264 组） |
| `脚本/verify_rates.js` | 报价表口径交叉验证（401 组，独立实现） |
| `脚本/sync_copies.py` | 多副本同步 + 一致性检查 |
| `脚本/run_pipeline.py` | 整表导入的七步管道 |

## 测试

不需要商业报价数据或第三方 Node 模块；集成测试会调用系统 Python 3 和内置的假导入管道：

```bash
node --test
```

测试覆盖起收重量边界、租户隔离、损坏数据 fail-closed、跨站写入拦截、CLI 数据目录、
导入预览 TTL、安全响应头、Python 哈希校验及桌面更新检查。

## 安全相关环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `QUOTE_REGISTRATION_OPEN` | `0` | 设为 `1` 才允许公开注册；生产环境建议保持关闭 |
| `QUOTE_REGISTRATION_OWNER` | 空 | 公开注册开启时必填，指定新用户归属的管理员工作区（避免默认暴露总管理员数据） |
| `QUOTE_TRUST_PROXY` | 自动(本机) | 是否信任 `X-Forwarded-For`/`X-Forwarded-Proto`；默认仅信任回环地址反代，`0` 强制关闭，`1` 强制信任 |
| `QUOTE_FX_MODE` | `buy` | 中行牌价口径：`buy`=现汇买入价（结汇），`sell`=现汇卖出价（购汇） |
| `QUOTE_IMPORT_CONCURRENCY` | `1` | 同时运行的导入任务数 |
| `QUOTE_IMPORT_MAX_MB` | `40` | 单个 XLSX 文件大小上限 |
| `QUOTE_IMPORT_MAX_UNCOMPRESSED_MB` | `256` | XLSX 解压后总大小上限 |
| `QUOTE_IMPORT_MAX_ZIP_ENTRIES` | `5000` | XLSX 内部文件数上限 |
| `QUOTE_IMPORT_PREVIEW_MINUTES` | `30` | 待确认导入预览的保留时间 |
| `QUOTE_IMPORT_TIMEOUT_MS` | `600000` | 单次导入超时时间 |
| `QUOTE_IMPORT_MAX_TIERS` | `200000` | JSON 导入的最大费率档数量 |
| `QUOTE_IMPORT_STALE_HOURS` | `24` | 启动时清理多久以前的临时导入目录 |
| `QUOTE_CHANGELOG_MAX_BYTES` | `8388608` | 单个改动日志文件轮转大小 |
| `QUOTE_AUDIT_MAX_BYTES` | `4194304` | 安全审计日志轮转大小 |

账号库、价格、锁定表和人工除数只要检测到 JSON 损坏，服务就会拒绝写入并停止启动，
不会再把这些文件当成空数据覆盖。公开部署前必须确认密码没有出现在源码、脚本或 Git
历史中。密码一旦泄露，除了改密码，还应轮换生产环境的 `data/secret.key`，否则已经
签发的会话仍可继续使用。
发布包不包含账号库、`secret.key` 或管理令牌，每个新站会生成自己的管理员账号和签名密钥。

Nginx 和 Node 都会发送 CSP、HSTS、`Permissions-Policy`、`nosniff` 与禁止跨站写入的
策略。登录 IP、User-Agent，以及账号创建、停用、重置密码和会话注销会写入
`data/security-audit.jsonl`，总管理员可在“登录与安全”页面查看。

## 关于这个仓库

**仓库里只有程序代码**，不含：

- 账号、密码哈希、`secret.key`、管理令牌
- 报价表原件（商业数据）
- 价格数据快照

`.gitignore` 已经把这些全部排除。需要这些数据的人从发布服务器
(`/root/quote-release/`) 取带数据的安装包，或装完后在后台网页上传报价表做整表导入。

## 许可

代码 MIT。报价表和价格数据不包含在内。
