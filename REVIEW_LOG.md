# Review Log（比例原则：一轮 review + 修 blocker/major + 一轮 re-review）

## 题库合入
vivian-labs/1point3acres-toolkit 的 answers.json 只读校验为纯 JSON（194 题：187 字符串
答案 + 7 数组答案），已合入 answers.json，MIT 声明保留在 THIRD_PARTY_LICENSES.md。
原 8 道种子题均为其子集。全题库自匹配 194/194。

## 第 1 轮 Review：1 blocker + 8 major，全部 fixed
- R1-1 blocker 重复提交：clickInTab 对任何 sendMessage 错误都重试，页面跳转丢响应时会
  重发点击。修：只对「内容脚本未注入」重试，端口关闭视为结果未知靠接口核对；
  内容脚本加同标签页单次执行护栏。
- R1-2 major 失败后每 30 分钟重试点击一整天。修：每项每天自动尝试上限 3 次，手动不受限。
- R1-3 major 答题判定过早会误判答错并误封正确答案。修：提交后轮询核对；只有流水出现
  同日负数行才判答错封禁，无流水行只算「已提交未核实」，不学习不封禁。
- R1-4 major popup 旧选项对不上新题时悄悄改走自动答题。修：中止并等用户重选。
- R1-5 major 切换账号沿用旧账号完成状态。修：state 记录 uid，变化时重置当日状态。
- R1-6 major 模糊匹配可能匹配到仅差否定词/数字的反义题。修：否定词集合与数字序列
  护栏 + 最高/次高差距要求。
- R1-7 major learned/rejected 只按题面原文查找，标点变体时封禁失效。修：去标点等价查找。
- R1-8 major 接口请求无超时会锁死整轮。修：15 秒 AbortController 超时；403/429/503 分类。
- R1-9 major 状态只在整轮结束落盘，SW 被回收丢进度重复通知。修：关键节点及时落盘；
  运行锁落盘带 3 分钟过期。
- minor 顺手修：waitTabLoaded 竞态、通知点击打开对应页面、积分流水入参缓存且区分
  「空记录/没读到」、siteDay 用 formatToParts、uid 归一化、心情精确匹配优先、选项重复
  中止、Turnstile 晚渲染等待、popup 错误兜底与按钮全禁用、跨日 badge 同步、文档题库描述。
- question（不改）：manifest name 含「一亩三分地」字样，上架商店前处理商标问题。

## Re-review（针对改动处）
- 发现并修复 1 个新 major：运行锁异步检查使 running 占位推迟，并发调用可能同时通过；
  改为先同步占位再异步检查。alreadySettled 改为尝试达上限即视为已处理。
- 其余改动核对无回归。最终：无 open blocker/major。

## 验证
- 离线测试 node tests/matcher.test.mjs：17 项通过（含 194 题全自匹配、否定/数字护栏、
  rewardOutcome、siteDay）。
- VM 本地模拟端到端 tests/mock-e2e.mjs：Chromium 加载插件 + 本地 mock 域名，
  11 项通过（自动签到、题库命中答题、状态/badge/alarm、未知题跳过、popup 手动选、
  本地学习）。未测：真实站点提交与 Turnstile 后台通过、credit.getCreditLogs 真实入参，
  待用户 Mac 登录态实测。

## v0.1.1（2026-12-26 真实测试修复）
- 真实测试：切换未签到账号 Yundi1995，插件误报「人机验证」、答题状态悬空
  「待运行」、上次运行显示「还没运行过」。只读核查确认真实原因是该账号未绑定
  微信，签到/答题页只显示绑定提示、不给按钮。
- major 未绑微信被 pageProblem 的 Turnstile 判定抢先误报 challenge。修：内容脚本
  优先识别绑定微信提示返回 wechat_bind_required；后台新状态「未绑微信」+ 准确文案、
  通知一次、当天不自动重试（绑好后手动运行可重试）；签到已确认未绑时答题直接落定
  状态不调读题接口，读题接口报错单独捕获落定，不覆盖准确原因。mock 新增场景3时
  又抓到手动运行仍调读题接口被 403 覆盖文案，一并修掉。
- major 切账号 freshState 抹掉 lastRunAt。修：重置时保留本次运行时间。
- minor 文案：接口分不清从没登录/登录过期，「登录已过期」统一改中性「未登录」。
- 验证：离线 17 项通过；mock 端到端 16 项通过（含场景3未绑微信：状态/文案/
  lastRunAt/未提交/未调读题接口）。真实提交仍待绑微信的未签到账号验证。

## v0.1.2（2026-12-26 真实提交失败 debug 版）
- 真实测试：账号 rabiitexp13（表单正常、无未绑微信拦截），v0.1.1 后台标签页
  点完提交回报 clicked，但服务器状态不变、积分流水无记录。
- 判断：最可能是后台页 Turnstile 没渲染/无 token，提交 handler 静默失败
  （waitTurnstile 只等 1.5 秒找组件，找不到就放行）；合成点击被拒（isTrusted=false）
  次之；页面 toast 报错此前未捕获，无证据。
- 改动：提交页改前台活动页（跑完切回原标签页，每天最多两次短暂抢焦点）；
  Turnstile 组件等待延长到 6 秒，组件出现却无 token 明确报 challenge 不硬点；
  点击后观察页面 6 秒，捕获新增提示行原文；失败文案带 detail
  （页签=前台/后台、验证=有token/无组件/组件无token、页面提示原文），
  popup 截图即可归因。未上 chrome.debugger 真点击（权限吓人+横幅），
  等本版证据：前台+有token 仍 clicked 失败且无页面提示，才指向合成点击被拒。
- 自 review 改动处：detail 只报 token 有无不泄漏 token 值；切回原标签页失败
  不影响提交；手动运行时 popup 会因前台页打开而关闭，后台继续跑、重开 popup 看结果。
  无 open blocker/major。
- 验证：离线 17 项通过；mock 端到端 19 项通过（新增场景4：提交被页面拒绝时
  失败文案带页面提示原文与验证诊断）。
- 打包改固定名 1point3acres-checkin-extension.zip（用户定：下载解压直接覆盖
  同名文件夹），版本号只在 manifest 与 popup 底部显示。

## v0.1.3（2026-12-26 路线 A：直调 API + 页面内拿 token）
- 证据：v0.1.2 前台标签页版真实测试仍失败（用户报告）。GitHub 五家源码研究：
  toolkit 注释明说站点提交 handler 拒绝合成 HTMLElement.click()，用 CDP
  Input.dispatchMouseEvent 真鼠标事件；harryhare/CloudCheckin/HelinXu 直调
  api.1point3acres.com 接口 + 买 Turnstile token。无一家用合成 click 提交，
  v0.1.1/v0.1.2 失败几乎确定是合成点击被拒。
- 参数查证（harryhare src/raw_requests.py + CloudCheckin onepoint3acres.py 一致）：
  签到 POST /api/users/checkin {qdxq,todaysay,captcha_response,hashkey:"",version:2}，
  todaysay 至少 3 个中文字（CloudCheckin 注释引站方限制），固定填「没有太多想说的」
  （会出现在签到记录，README 已注明）；qdxq 从 GET 同路径 emotion 列表按名称
  匹配「没心情」（xjasonlyu/1point3acres 同法），列表无此名退回已知代码 wl 并在
  detail 注明，不猜新代码。答题 GET /api/daily_questions 取 qid 与 a1..a4，
  answer 为 1 起序号（按答案文本匹配，匹配不上不提交），POST 同路径。
- 改动：提交恢复后台标签页（用户明确不弹前台）；content script 只等 token
  回传、不点提交按钮，后台页无 token 如实报 challenge 不改前台；background
  带 cookie 直调接口，失败 detail 带接口 HTTP/errno/msg 原文 + 验证状态；
  新增 api.1point3acres.com host 权限。popup 进度：phase 写 state
  （正在签到中/答题中/核对结果…），popup 每秒轮询、运行中按钮禁用显示进度，
  badge 运行中显示 …；SW 被回收残留 phase 时 get-state 按运行锁过期清理，
  防按钮永久禁用。chrome.debugger 真点击作备选，本版不上。
- 自 review 改动处：token 只经消息回传、不落盘不进 detail；接口拒绝与
  token 失败分开归因（api_rejected vs challenge）；答题参数匹配不上不提交。
  无 open blocker/major。
- 验证：离线 17 项通过；mock 端到端 20 项通过（场景1 验证 token+心情代码
  直调签到、qid+1起序号答题；场景4 接口 errno=1 拒绝时文案带原文、phase 清空）。

## v0.1.4（2026-12-26 后台页无 Turnstile 组件：注入自有组件）
- 证据：v0.1.3 真实测试（14:06，rabiitexp13）签到/答题均失败，detail
  「challenge，页签=后台 验证=无组件」——后台页页面自带组件不渲染，
  等不到 token。用户明确不要弹前台页。
- 改动：取 token 三步并在 detail 记录步骤：1) 合成点击心情/选项
  （toolkit 证实可 JS click）后等页面组件+token 15 秒；2) 仍无 token
  注入自有 Turnstile 组件——插入 web_accessible_resources 的本地
  turnstile-inject.js 进页面主世界，由它加载
  challenges.cloudflare.com/turnstile/v0/api.js、用已知 sitekey
  0x4AAAAAAAA6iSaNNPWafmlz（harryhare/CloudCheckin 硬编码）显式 render，
  callback 经 DOM CustomEvent（detail 为 JSON 字符串）传回 content
  script，容器 hidden input 轮询兜底，CSP 拦截（securitypolicyviolation）
  与 api 加载失败/render 报错分别记 detail；3) 仍拿不到如实报
  challenge+步骤，不弹前台、不连点。新增 challenges.cloudflare.com
  host 权限。popup 进度加「正在过人机验证（签到/答题）…」阶段，
  成功时 detail 也落盘（记录 token 来源步骤）。
- 关键发现（mock 实测）：MV3 下 content script 直接插入的远程/内联
  script 会被拦截（api-load-error 且请求根本没发出，隐式/内联两版均然），
  必须走 web_accessible_resources 本地文件进主世界再加载 api.js。
  CustomEvent detail 对象跨隔离世界读不到，必须传 JSON 字符串。
- 自 review 改动处：注入容器不用 display:none（Turnstile 可能拒渲染），
  近乎透明+pointer-events:none；token 只经消息回传、不落盘不进 detail
  （detail 只记步骤与失败原因）；同标签页单次执行守卫不变。
  无 open blocker/major。chrome.debugger 仍作备选，本版不上。
- 验证：离线 17 项通过；mock 端到端 25 项通过（新增场景5 点击后组件
  出现、场景6 注入组件 callback 拿 token 双完成、场景7 api.js 加载失败
  如实报 challenge 且 detail 带步骤/原因、未提交）。mock 证书 SAN 需含
  challenges.cloudflare.com，host-resolver 映射该域名到本地。

## v0.1.5（2026-12-26 减少打扰：复用标签页 + 混合调度 + popup 定时设置）
- 背景：v0.1.4 真实测通（14:27-14:28 双完成、大米 4→6）。用户不想看到
  browser 弹出；调度定混合方案；popup 加每日时间设置。
- 复用标签页：content script 匹配扩到 www.1point3acres.com/*（不新增
  权限，host 权限已有；不用 chrome.scripting，免加 scripting 权限）。
  后台优先复用已打开的站点页（对应日常页 > 后台页 > 最近使用），
  tabs.query 按 URL 过滤靠 host 权限、不需 tabs 权限。复用页是日常页走
  完整流程、其他站点页 inject-only 直接注入组件；绝不关闭/导航/抢焦点，
  注入容器与脚本用完清理。复用页无内容脚本（更新前打开的旧页）才退回
  后台新页。detail 记录 来源=复用已有页/后台新页。执行守卫改 inProgress
  （跑完释放，复用页次日可再用）。未绑微信判定只在日常页做，防任意
  站点页正文含「绑定微信」误判。
- 完全无标签页评估：offscreen document origin 为 chrome-extension://，
  Turnstile sitekey 只授权 FQDN hostname（Cloudflare 文档错误码 110200
  Domain not authorized），且 MV3 扩展页禁远程代码、不能加载 api.js，
  此路不通。offscreen 内 iframe 嵌站点页：实测签到页响应无
  X-Frame-Options / CSP frame-ancestors，头部不拦；但 iframe 属第三方
  上下文，登录 cookie 大概率被分区/拦截，且需 offscreen+scripting 权限
  与子 frame 注入，代价大且不确定，不做。结论：至少需要一个站点页面
  上下文，复用已有页是当前最不打扰的方案。
- 混合调度：去掉每 30 分钟 alarm。Chrome 启动/安装 catch-up 检查；
  每日固定时间 alarm（默认 08:05，when=下一次该时间、period 1440，
  popup 可改、保存即重设）；仅未完成（失败/未登录等）安排约 1 小时后
  重试 alarm，当天最多 3 次（retryCount + attempts 上限），落定清重试。
  纯函数 lib/schedule.js（nextDailyRun/parseDailyTime）可离线测。
- popup：底部「每日自动运行时间」time 输入（默认 08:05，change 即保存）
  + 「下次自动运行：今天/明天 HH:MM」，设置存 storage.local 并回显。
- 自 review 改动处：scheduleAfterRun 在 runDaily finally 统一调度
  （含手动运行失败也安排重试，retryCount 上限防整天重试）；启动时
  ensureDailyAlarm 重设 when 对齐用户时间、catch-up 兜底错过定时；
  复用页 challenge 不再多开页重试（只 no_content_script 退回新页）。
  无 open blocker/major。
- 验证：离线 19 项通过（新增 nextDailyRun/parseDailyTime）；mock
  端到端 34 项通过（新增：每日 alarm period 1440、成功无重试 alarm、
  改时间 alarm 对齐 09:30、popup 显示设置与下次运行、失败安排重试
  alarm、场景8 复用已有页双完成且未新开日常页/未关复用页/容器清理/
  detail 来源）。未登录账号、未真实提交。

## v0.1.6 每小时 catch-up 检查

- 用户想法：错过设定时间后每小时检查一次补上。策略：启动 catch-up
  （不变，开浏览器即签）+ 每日设定时间 alarm（不变）+ 设定时间后
  未完成则每小时补查，与失败重试合并为同一 alarm（沿用 daily-retry
  名），完成/落定即清、当天结束自然停（跨本地午夜未到设定时间时
  hourly handler 清掉自己等每日 alarm，不提前签）。
- 检查只读状态不开页面；提交尝试上限 3 次/项/天不变（runDaily 内），
  读状态不限次；未登录/未绑微信通知每天每类一次不变（notifyOnce）。
  旧 retryCount 3 次上限移除（每小时补查取代）。
- popup「下次自动运行」取每日/每小时 alarm 较早者；改设定时间到
  今天已过且未完成时 1 分钟后补查一次，改到未来则清每小时 alarm。
- 启动 catch-up 与设定时间的关系：保持启动即签（用户在用电脑），
  与「设定时间前不提前签」仅约束每小时补查，不冲突但已注明。
- 自 review：scheduleAfterRun 未到设定时间清 hourly 防旧 alarm 残留；
  hourly handler 跨午夜 gate；nextRunAt 双 alarm 取 min。无 open
  blocker/major。
- 验证：离线 20 项通过（新增 passedDailyTime）；mock 端到端 34 项
  通过（场景7 设定 00:00 已过时间、失败后安排每小时补查 alarm；
  成功后无补查 alarm）。mock 首跑抓到 get-state 变量 nextRunAt 与
  同名函数 TDZ 撞名致 popup 卡「读取状态中」，已改名
  computeNextRunAt 并复跑通过。未登录账号、未真实提交。
