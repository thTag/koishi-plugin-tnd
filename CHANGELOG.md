# 变更记录

## 2.4.0

- 新增使用记录：用户触发下载（任务开始）时向指定群组/个人发送 `[时间] [tnd] 用户(QQ) 群(群号) 目标(book_id): 书名`，支持多个目标、时区、昵称和跨平台/多机器人前缀
- 记录在任务真正开始时发送，并附带 `--range` 区间；发送失败只记日志，不影响下载

## 2.3.0

- 适配 TND 2.5.3：搜索结果的 `title` / `raw.word_number` 字段、服务端版本识别与单活跃任务限制
- 下载任务统一排队：TND 2.4.17+ 自动全局串行，同用户多本、多用户同时发链接都不会再报“任务已满”或触发 429
- 搜索与预览阶段显示字数及预估大小（TXT 按约 3 字节/字估算；搜索从 `raw.word_number` 取字数，预览从 `word_count` 取）

## 2.2.0

- 同一用户连续发多本书时自动排队串行下载，下完一本自动开始下一本，不再提示“你已有下载任务在进行中”
- 排队任务只回复一次“已加入下载队列”；`maxConcurrentJobs=1` 时所有用户也完全串行

## 2.1.1

- 检测到番茄链接时先发送「检测到番茄小说链接，正在解析」，再执行解析/下载
- 新增 `linkNotice`（是否发送解析提示）、`linkNoticeText`（提示文本）、`progressNotify`（是否推送进度）配置项

## 2.1.0

- 支持番茄短篇分享链接（`changdunovel.com/t/...` → `short-story-share`），从 `report_params.content_id` 解析真正的 `book_id` 后下载

## 2.0.8

- 支持 changdunovel.com / fqnovel.com 分享短链与 `/ug/pages/book-share?book_id=...`，自动跟随跳转解析出 book_id 后下载

## 2.0.7

- 自动识别番茄小说链接或 book_id，直接发 `/page/<book_id>`、`/reader/<chapterId>` 链接或 book_id 即可开始下载；`tnd 下载`/`tnd 预览` 也支持这些输入
- 新增 `autoDownload` 开关（默认开启）
- 下载进度推送默认改为至少间隔 30 秒且仅在百分比变化时发送，新增 `progressNotifyInterval` 配置项

## 2.0.6

- 适配 TND v2.4.17+ 的 Web 加固：Host 白名单、Origin 校验与 `TOMATO_WEB_TRUSTED_PROXIES` 的 403 原因翻成可照做的提示，不再只说“返回 403”
- 支持 `TOMATO_WEB_BASE_PATH`：`apiBase` 可带前缀，只填到端口时自动探测 `/tomato` 并写日志
- 请求同时带 `x-tomato-password` 头，Cookie 失效时仍能通过鉴权；启动时自检一次连通性
- 接口 404 / 401 / 429 都给出具体原因，替换原来的裸状态码

## 2.0.5

- README 标注「AI 生成」并补上交流群

## 2.0.4

- 开发依赖升到 TypeScript 7 / @types/node 26（构建产物与 2.0.3 逐字节一致，运行时无变化）
- tag 打重或补打时不再重复发布：CI 发现该版本已在 npm 上就跳过发布步骤

## 2.0.3

- README 增加声明：与番茄小说、抖音无任何关联；插件默认无任何效力，只对接用户自建的 TND
- 移除所有指向作者自建实例的地址，改为自建引导（Docker 一行启动 + 端口/密码锁说明），配置示例改用 http://127.0.0.1:18423
- test:live 改用 TND_BASE 环境变量，默认指向本地自建实例
- 作者本机部署笔记不再随包发布（DEPLOY.md）

## 2.0.2

- CI 里 `npm test` 先构建 `lib/`（`pretest`），修干净检出时测试找不到 `../lib`

## 2.0.1

- 发文件失败时给出可照做的提示（群文件权限/管理员、文件过大、审核不过），并回传服务器直链；`session.send` 会吞异常，改为直接 `bot.sendMessage` 才能捕获
- 启动时打印 `novel-downloader 已加载 → <apiBase>`，便于确认没被重复加载

## 2.0.0

彻底修复「官机只有正在下载、发送时 Koishi 崩溃重启」：非 OneBot 适配器之前把消息元素转成字符串，内含整段 base64 data URL，被当纯文本发送，超长且爆内存。现在一律返回 Element，由适配器走 media 上传；匿名服务优先给直链，腾讯自行拉取。

其他：

- QQ 官方结果用 `<qq:markdown>` + `<button-group>`，按钮标签只放序号
- 搜索后直接回数字即可下载（`quickDownload`，10 分钟有效）
- `tnd 取消`，250ms 内可打断等待并释放并发槽
- `tnd 预览` 与完成提示显示字数、体积
- 截图改 `load`（失败退 `domcontentloaded`），修容器内 30s 导航超时
- 命令改中文主名，补用法/示例
- 登录并发去重、401/429 处理、临时文件失败即清、任务自动清理、冷却与并发上限
- 本地离线测试 21 组（mock TND + 真实 Koishi App）

## 1.1.5 及以前
