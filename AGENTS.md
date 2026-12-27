# AGENTS.md — dsh-session-launcher

面向 AI agent 与协作者的开发指南。**读这里再动手**，尤其「设计契约」与「坑位」。

## 项目是什么

DSH 双面插件（Host 工具 + Client 卡片）：从当前对话启动**真正独立的顶层会话**
并投递首条任务，在独立会话之间单向传消息。替代 `@laoyuehanni/dsh-session-tools`。

Client 半有两个贡献：
1. **会话内投递卡片**（`conversation.chat.user.before` chain 槽 + select 选择器）：
   凡本插件投递的 user 消息（durable source.rpcId 前缀 session-launch:/session-message:），
   渲染为整宽可折叠卡片而非普通右对齐气泡——折叠态显示「会话投递」徽标 +
   发件人/「独立会话 · 首条任务」+ 首句预览，展开显示全文。原气泡由 CSS 接缝
   （[data-slot] 包装 + [data-message-bubble] / [data-clock] 兄弟选择）隐藏。
   **不需要任何 Host 标记/projection**：rpcId 本身就在会话日志里，选择器直接读。
2. **回合回执卡片**（`conversation.chat.turnTail`）：点击打开目标会话。

与用户其它插件（dsh-archive-manager / dsh-token-stats）不同：本插件**没有自己的
Remote 服务**，Host 半是函数插件（`export function apply(ctx)` + `export const inject`），
只注册 `ctx.tools`；因此**没有 typert.host.js**，client 半也不 `$mount` 任何命名空间。
不要照抄三件套模板给本插件加 Remote 层——没有 UI 写操作需要它。

## 设计契约（勿回退）

1. **withoutInitiator 边界**：`session_launch` 的「注册工作区 → create → 配置 →
   投递」整段、`session_message` 的投递段，都包在 `ctx.agents.withoutInitiator()`
   里。这是官方 `dsh-schedule/src/runtime.ts` 的同款模式（它的 timed/manual 投递
   都走这个边界）。作用：清除进程内异步驱动链的发起方归因，新会话不被任何下游
   子系统当成发起方 agent 的延伸。**不要**为了「省事」去掉这层包装。
2. **独立性断言**：create 之后读 `ctx.agents.get(id).session.header`，
   `origin === 'subagent' || parentSession !== undefined` 直接抛错。结果恒带
   `independent: true`（setup_failed  early-return 时为 false）。这是给用户的
   可验证承诺，不是装饰字段。
3. **信封策略**：launch 默认**原样投递**首条任务（`withReplyEnvelope` 只在
   `reply: true` 时追加回信地址，不加「来自会话」头）；message 恒带
   `withSenderEnvelope`（会话间消息需要发件人身份）。旧插件给 launch 也强制套
   委派信封，是「新会话像 subagent」观感的来源之一。
4. **投递路径**：只走 `ctx.sessionController.prompt({requestId, sessionId, mode,
   content})` + `ctx.sessions.flush()`。不要直接 `agent.followup()` 绕开准入
   （会丢 requestId 去重与冷恢复）。`unknown` 状态的重试走 `session_message`
   复用同一 requestId；`session-launch:<callId>:<sessionId>` 前缀让 message
   工具能识别「launch 恢复」并从活 Agent 补 header。
5. **权限不越权**：新会话的权限预设是宿主 pin 的用户当前默认
   （`dsh-permission-presets` 的 `pinInitialPermission`）。插件**不**提供
   permission/approval 参数——授予/放宽权限是 user-only 操作
   （dsh-doc/user-actions.md）。结果里回报 `permissionPreset`
   （`sessionProjections.snapshot(session, ['permissions']).values.permissions.currentValue`，
   best-effort）与 `approvalPolicy`（`ctx.approval.overrideOf(session)`，'ask'|'never'），
   让发起方模型提醒用户去新会话应答审批。
6. **失败态必须看起来像失败**（UX 审查 high 修复）：`presentResult` 拿不到执行值，
   只有 `{content, isError, meta}`（dsh-tools/src/contracts.ts ToolResult）。
   所以 launch/message 的 output 都声明 `presentationMeta(args, value)` 投影
   `{status, sessionId, title, delivered, requestId, failure?, approvalPolicy?}`，
   `presentResult` 按 `meta.status` 分支：accepted / setup_failed / unknown 三种标题。
   client 回执同样先读 `block.meta`，JSON content 解析只是旧日志兜底。
   `deliverToSession` 的 catch 必须把异常 message 写进 `failure`，unknown 无原因不可操作。
7. **工具卡标题用英文**（与内置 dsh-tool-session-query 一致；宿主没有 host 侧
   locale 服务，ToolCallView.title 是纯字符串无翻译机制）。client 半文案走宿主
   `ctx.locale.register(NS, STRINGS)` + 槽位注册 `locale: NS`（渲染器注入绑定 t），
   内置 en/zh 字典只是无 locale 服务时的兜底。
8. **信封是模型-facing 中性英文**：`[Message from session "T" (id)]` /
   `[Reply path: ... session_message ...]`。接收方模型按任务语言回复，
   信封语言不影响回复语言；不要改回单语中文（英文部署会混排）。
9. **title 回读**：launch 结果 title = 调用方给的 ?? 投影回读
   （`readProjectedTitle`，best-effort；自动标题随首轮生成，可能晚到）。
   message/launch 输出统一 `delivered`（不再用 accepted 字段名）。
10. **投递卡片只认自己的 rpcId**：selectIncoming 只匹配
   /^session-(?:launch|message):.+:[^:]+$/，普通用户消息/steering/旧插件的
   session-send:/session-create: 前缀一律不接管。parseEnvelope 剥掉
   [Reply path: …] 管道文本再显示；launch 首条无发件人头，卡片显示
   「独立会话 · 首条任务」标签。不要给选择器加宽匹配。
11. **steering 行没有 user.before 槽位（卡片不显示的真因，勿回退）**：
   投递的消息被回合 inbox claim 后，chat 投影把它判为 `kind:'steering'`
   （dsh-client-ui-chat conversation-nodes/message.ts：currentClaimed.has(id)），
   而 steering/pending 行的 renderSlotChain 硬编码 () => null
   （MessageItem.tsx NO_MESSAGE_SOURCE），**根本不渲染 user.before**。
   补救＝DOM 标记，且必须是**模块激活期的全局观察器**（apply 里
   ctx.effect(startGlobalObserver)），**不能**挂在 conversation.input.right 的
   组件里——那种写法依赖 composer 槽位组件挂载，实测不可靠。全局观察器
   MutationObserver(document.body) 扫 [data-message-bubble],[data-text-interaction-source]，
   命中「knownDeliveredTexts（launch 原样，由 DeliveredMarker 组件从 chat 快照喂入）
   或 [Message from session " 信封前缀（session_message，无需 chat）」就打
   data-dsl-delivered + data-dsl-badge，CSS 渲染卡片。已核实宿主 shell 里
   UserMessageBubble=({className,...t})=><div {...t}/> **透传 data-message-bubble**，
   选择器可靠。conversation.view 会变成视图 tab，不能挂。

## 坑位

- **工具名冲突**：本插件六个工具名（session_launch / session_message /
  session_directory / session_transcript / session_model_catalog /
  session_preset_catalog）刻意避开旧插件的 session_create/session_send/
  session_list/session_read/session_models/session_presets 与内置
  dsh-tool-session-query 的 session_search/session_event_*。DSH 工具注册重名
  直接抛错，改名前先查两边。
- **审批 fail-closed 是「新会话工具报错」的主因**：新会话 approval=ask 而用户
  停留在发起方会话时，审批无人应答 → fail closed。这不是创建路径的 bug，
  是注意力问题；对策是工具描述 + 回执卡片引导用户打开新会话，而不是替用户
  放宽权限。
- **cwd 缺省必须显式继承发起会话目录**：不传 cwd 给 controller 会落到
  `process.cwd()`（profile 目录），新会话进错工作区。
- **workspaceRegistry.create 是 create-or-reuse**：同路径重复调用返回既有
  工作区，不会重复注册；不要自己查重。
- **模型选择只写会话本地**：`agent.model.select()` 只追加该会话的
  model/selection 事件；**不要**调 `sessionController.selectModel`（它会
  顺带保存 Host 全局默认）。
- **client 半的 style claim**：本插件只有一个 `<style>`（回执 hover/focus +
  投递卡片接缝规则），创建时立即 `setAttribute('data-plugin', 'dsh-session-launcher')`
  （与 __ModuleLoader__.load 的 id 一致），其余全内联。卡片底色用
  `--dsw-alias-bg-layer-1` + 0.5px border-l1（card-fill 不在当前 token 表里，
  浅色下会退化成一行字）；hover 用 bg-layer-2，focus-visible 用 border-l2 描边。
  投递卡片隐藏原气泡依赖宿主渲染接缝：[data-slot] 包装 + 兄弟
  [data-message-bubble]/[data-clock]（dsh-client-ui-chat MessageItem/UserContent），
  宿主改 DOM 结构时这里会失效，需重新核对。

  **2026-12-23 实测（DSH 0.3.0-rc.4）**：slot renderer 给 factory 出口加了
  `<div data-slot-factory="conversation.chat.user.content" style="display:contents">`，
  气泡从「锚点兄弟的子元素」变成 `锚点 > div.userStack > 气泡`，旧的直接子选择器
  （`~ :has(> [data-message-bubble])` / `~ * > [data-message-bubble]`）全部失配，
  折叠态不再隐藏原气泡 → 表现为「展开/收起失效」。现已改用后代选择器
  （`~ :has([data-message-bubble])`，折叠隐藏带 `!important` 压过锚点内联
  `display: contents`）并补 `~ * [data-message-bubble]`；对照 0.2.2-rc.5 源码同样命中。
  steering 行仍无 user.before 槽位（宿主硬编码 `renderSlotChain: () => null`）。
- **兼容门**：`engines.dsh` 存在时**单独决定**兼容性（peerDependencies 被忽略，
  见 dsh-app-boot/src/plugin-compatibility.ts）。改支持版本只改 engines.dsh
  与 @deepseek-ai/dsh peer 两处并保持同串；`npm run verify` 的 compat 脚本
  用真实安装的 evaluatePluginCompatibility 预检。
  版本范围用**单一区间** `>=0.2.2-rc.5 <0.5`（不要多段 `||`，也必须设上限；
  `<0.4` 实测连 0.4.0-alpha/rc 一起拒，所以上限放到 `<0.5`＝`<0.5.0-0`：
  放行 0.4.0-alpha/rc/0.4.0/0.4.9，拒 0.5.0-alpha.1/0.5.0；verify-compat 有形状与边界断言）。
- **DSH 0.4 适配（v1.0.9）**：`Workspace.path` 在 0.4 已删除，
  `knownDirectories()` 改用模块级 `workspaceDirectory(registry, workspace)`——
  `path` 是字符串就用（0.3），否则 `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`，
  未知环境 id 抛错时跳过该工作区（绝不把异常抛给工具）。否则 `session_launch(cwd:"<工作区名>")`
  对尚无会话的工作区会解析失败。verify-host 有 0.4 形态与未知环境两组用例。
- **生命周期**：create 出的活 Agent 挂在插件 fiber（ownerCtx = 访问方 ctx，
  与官方 schedule 相同）。插件重载会释放活 Agent；日志已持久化，侧栏冷恢复。
  不要试图把 Agent 挂到发起方 agent.ctx——那才是真的子代理化。

## 目录结构

```
dsh-session-launcher/
├── package.json          # ESM 双面包：dsh.client {platform:"web", inject:[...]}；零运行时依赖
├── index.js              # Host 半：函数插件 apply(ctx)，六个 ctx.tools 注册
├── client.js             # Client 半：__ModuleLoader__.load bundle，投递卡片 + turnTail 回执卡片
├── cordis.patch.yml      # bundle patch（insert session-launcher 行）
├── icon.svg              # 36×36，气泡+发射箭头，#6B8AFD 单色
├── locale/{en,zh}.json   # meta.title/description（插件管理器展示）
├── scripts/verify-host.mjs    # 桩 ctx 驱动真实 index.js：注册/边界/断言/信封策略
├── scripts/verify-client.mjs  # 桩浏览器环境驱动真实 client.js：选择器/信封/槽位/卡片
├── scripts/verify-compat.mjs  # 真实安装兼容门预检（DSH_INSTALL_DIR）
├── scripts/publish-first.mjs  # 首次命令行发布（预检 + npm publish，--dry-run/--tag）
├── .github/workflows/release.yml  # v* 标签 → 校验打包 → npm(OIDC,已存在跳过) + GitHub Release
├── README.md / LICENSE / AGENTS.md
```

## 开发 / 验证

```bash
npm run check     # node --check index.js client.js
npm run verify    # verify-host + verify-client + verify-compat
```

真实端到端（安装后）：
1. 让模型 `session_launch` 建一个测试会话（首条消息让它只回一句话）。
2. `session_trace` 确认 root、无 parent；`session_directory` 行无 delegated。
3. 新会话里工具调用正常；回执卡片点击可打开新会话。
4. 归档清理测试会话。

## 发布

**首次走命令行，之后走 GitHub 标签**（与 dsh-token-stats / dsh-archive-manager 同款工作流）：

```bash
npm run publish:first            # 预检（verify 三连 + npm 登录 + 版本未发布 + git 干净）→ npm publish
npm run publish:first -- --dry-run   # 只预检 + 打包演练，不真发
npm run publish:first -- --tag       # 发布成功后顺手建 v<version> 标签并推送
```

- 首次 CLI 发布后，去 npmjs.com 给包配 **Trusted Publishing**（repo
  MoonlitDropOfBlood/dsh-session-launcher + workflow `.github/workflows/release.yml`），
  之后打 `v*` 标签推送即自动 OIDC 发 npm，无需静态 token。
- `.github/workflows/release.yml`：build（语法 + verify-host/client 纯 Node 冒烟 +
  npm pack）→ publish-npm（**版本已存在则跳过**——首次 CLI 发完再补推标签不会重复发）
  → release（GitHub Release，附件名 `duke-dsh-plugins-dsh-session-launcher-<ver>.tgz`，
  版本号不带 v）。
- **仓库没有 lockfile，setup-node 不能开 cache: npm**；CI 不安装依赖（零运行时依赖，
  npm 自动装 root peer 反而可能 ERESOLVE）。verify-compat 需要真实 DSH 安装，仅本地跑。
- GitHub Release 凭证优先 secret `GH_TOKEN`（contents:write），缺省回退内置 GITHUB_TOKEN。
- 后续发版：改 package.json 版本号 → commit + push → `git tag v<ver> && git push origin v<ver>`。
## 三个致命根因（2026-11-29 实测定位，勿回退）

1. **`__ModuleLoader__.load` 的 id 必须是完整包名**（`@duke-dsh-plugins/dsh-session-launcher`），
   不能是短名。写短名的后果不是「报个错」，而是模块注册被丢弃、`apply()` 根本
   不执行，页面控制台出现
   `duplicate factory registration for "<短名>"`
   与 `could not load "<包名>": ... already executed without registering`。
   表现是 Host 工具全在、Client 卡片全无——极易误判成渲染/槽位问题而白改一堆代码。
   同理 `<style data-plugin>` 也用完整包名。
2. **隐藏页面里 `requestAnimationFrame` 永不触发**。任何 rAF 节流的 DOM 标记在
   标签页不可见（最小化/切走/无头）时不生效。改用 `setTimeout(fn, 0)` 调度。
3. **不能信任宿主 locale 一定命中**：`locale.register(NS, {...})` 未生效时，
   槽位注入的 `t(key)` 会**原样返回 key**，UI 直接显示 `incoming.badge`。
   一律走 `translateFor(t)`：宿主翻不出来就用自己的内置字典兜底。

## 如何真正验证（别再让用户当测试机）

本机 Edge 可做端到端验证，脚本在 `%TEMP%\dsh-probe\`：

```bash
# 1. 起一个独立无头 Edge（独立 user-data-dir，不碰用户窗口）
"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  --headless=new --disable-gpu --window-size=1400,900 \
  --remote-debugging-port=9444 --user-data-dir="C:/Users/<you>/AppData/Local/Temp/dsh-probe-browser" about:blank &

# 2. token 从桌面日志里取
grep -o "token=[A-Za-z0-9_-]*" "$APPDATA/DeepSeek Harness Desktop/dsh-desktop-main.log" | tail -1
```

用 CDP（Node 内置 WebSocket）导航到 `http://127.0.0.1:3080/?token=…`，然后：
- `style[data-plugin="<包名>"]` 数量 = 插件是否 apply（**最便宜的存活探针**）；
- 捕获 `Runtime.consoleAPICalled` / `exceptionThrown` 看模块加载错误；
- 注入一个 `data-message-bubble` + 信封文本的节点，看是否被打上 `data-dsl-delivered`；
- 侧栏展开/点会话用 `Input.dispatchMouseEvent`（先 `scrollIntoView`），
  纯 `el.click()` 不一定触发 React；
- `Page.captureScreenshot` 可直接看最终视觉效果。
