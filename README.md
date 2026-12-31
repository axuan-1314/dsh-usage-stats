# dsh-usage-stats

**简体中文** | [English](README.en.md)

[![CI](https://github.com/axuan-1314/dsh-usage-stats/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-usage-stats/actions/workflows/ci.yml)
[![version](https://img.shields.io/github/v/tag/axuan-1314/dsh-usage-stats?label=version)](https://github.com/axuan-1314/dsh-usage-stats/tags)
[![license](https://img.shields.io/github/license/axuan-1314/dsh-usage-stats?label=license)](https://github.com/axuan-1314/dsh-usage-stats/blob/master/LICENSE)

DeepSeek Harness（DSH）桌面版设置页的「使用统计」插件：用**五格摘要条、52 周热力图、趋势折线、模型用量环形图**呈现 Token 用量。数据全部留在本机，零上传、零运行时依赖。

> [!NOTE]
> 非 DeepSeek 官方插件，与 DeepSeek 官方无关。插件只读取本机会话数据，并在本机回环地址提供统计接口；数据默认写入 `$DSH_HOME/usage-stats/`（未设置 `DSH_HOME` 时为 `~/.dsh/usage-stats/`）。

- **当前版本**：0.2.3（见 [CHANGELOG.md](CHANGELOG.md)）
- **适配宿主**：DSH 0.2.0-rc.2 起的 0.2 / 0.3 线与 0.4.x（`engines.dsh` 区间；web / headless / desktop，面板 UI 在 web / desktop 呈现；多 home 环境跟随 `DSH_HOME`）；0.4.0 的 tokenUsage v3 finish 清槽已适配
- **运行要求**：宿主 Node ≥ 22.15（历史回填依赖 `node:zlib` 的 zstd 解压）；**零运行时依赖**，无需 `npm install`
- **数据与网络**：`$DSH_HOME/usage-stats/`（缺省 `~/.dsh/usage-stats/`）；仅本机 loopback，无遥测、零上传
- **许可**：MIT（见 [LICENSE](LICENSE)）· 技术规格见 [SPEC.md](SPEC.md) · 路线图见 [ROADMAP.md](ROADMAP.md)

## 功能概览

- **五格终身摘要条**：累计 Token / 单日峰值 / 最长聊天时长 / 当前连续天数 / 最长连续天数；短格式显示，悬停可看精确值与口径。
- **52 周 Token 热力图**：GitHub 式格子，支持**每日 / 每周 / 累计**三档切换；悬停或键盘游标显示当日/当周数据。
- **趋势折线**：**今日 / 近 7 日 / 近 30 日**（默认近 30 日），按模型分线，支持图例点击隐藏/恢复某条线。
- **模型用量环形图**：展示所选时间范围的模型占比与 Token 数；前 6 名以外归并为「其他模型」。
- **历史会话回填**：首次打开使用统计页时自动回填全部历史会话（多帧 zstd 逐帧解压，fork 继承前缀去重），增量幂等；每实例仅在首次打开统计页时自动触发一次，页脚「回填历史」可手动补历史增量并显示进度；卸载或降级时中止写盘。
- **实时更新**：面板打开时每 60 秒轻量刷新；页脚显示「更新于 HH:MM」，可随时点「刷新」；热力图仅在数据或日期变化时刷新，请求失败后下一拍自动重试直到成功，失败期间页脚不标新鲜并标注「（部分数据未更新）」。
- **键盘可达与主题**：热力图与趋势折线各占一个 Tab 停靠点，方向键 / Home / End 移动游标；深浅主题跟随 DSH 设置。
- **健壮性**：加载中 / 暂无使用数据 / 加载失败三态；单路失败只降级对应卡片并可单独重试，已有数据时保留上次数据并给出降级提示与行内「重试」；切换时间范围时旧数据不会挂到新标签下，所选范围无用量时显示「所选时间范围暂无用量。」；多实例时后装载的实例为只读镜像，锁空闲后自动接管并补齐增量。

更细的交互口径与数据格式见 [SPEC.md](SPEC.md)。

## 安装与升级

### 安装

两种方式任选（全程无需 `npm install`）：

**① GitHub tag tarball（推荐）**

```bash
dsh plugin --profile desktop add https://github.com/axuan-1314/dsh-usage-stats/archive/refs/tags/v0.2.3.tar.gz
# --profile 可选 web / headless / desktop
```

**② 本地克隆（开发 / 自用）**

```bash
git clone https://github.com/axuan-1314/dsh-usage-stats.git
dsh plugin --profile desktop add <本地仓库路径>
```

安装后可用 `dsh --profile desktop --dump-config` 确认 entry 已入树。插件自带 `cordis.patch.yml`，装载后自动生效。

> 改代码或升级后：web profile 由 HMR 自动重载；desktop / headless 需重启对应实例。本地克隆通过 `link:` 软链生效，源码改动无需重装。

### 升级

DSH 插件管理器不支持自动更新，升级时把版本号换成新 tag 重新执行安装即可：

```bash
dsh plugin --profile desktop add https://github.com/axuan-1314/dsh-usage-stats/archive/refs/tags/v0.2.3.tar.gz
```

统计数据位于插件包目录之外（`$DSH_HOME/usage-stats/`），升级、卸载或重装都不会删除已有统计。

### 验证

1. 重启 DSH 并打开设置页，分区列表中出现「使用统计」；
2. 首次打开使用统计页会触发一轮后台回填，空位显示「正在回填历史会话…」与「已扫 X/Y 会话」，完成后自动刷新上屏（历史越多耗时越长，大历史需要几分钟）；
3. 点击页脚「回填历史」可手动补历史增量并查看进度（`回填中…已扫 X/Y 会话`）；
4. 摘要条、热力图、趋势折线与模型用量出现数据后即生效；也可访问本机 `GET /api/dsh-usage-stats/summary` 验证。

## 数据与隐私

- **存储位置**：默认 `$DSH_HOME/usage-stats/`（未设置 `DSH_HOME` 时回落 `~/.dsh/usage-stats/`），可通过 `storageRoot` 配置；会话目录默认 `$DSH_HOME/sessions/`，可通过 `sessionsRoot` 配置。
- **目录内容**：`records-YYYY-MM.jsonl`（按月的增量流水，唯一数据来源）、`daily/YYYY-MM-DD.json`（日聚合缓存，可从流水重建）、`backfill-marker.json`（回填游标）、`lock`（单写者锁）。
- **网络**：唯一通信路径是内核 webServer 的同源反代（仅本机 loopback）；读路由仅放行 GET/HEAD，仅 `/backfill` 受理 POST；无遥测、零上传。
- **统计口径**：Token 数为四桶之和（uncachedInput + output + cacheRead + cacheWrite），采集折叠语义与官方 tokenUsage 投影一致，可与官方 trajectory「用量」对账。
- **配置键**：`enabled`（默认 `true`）、`storageRoot`、`sessionsRoot`；未知配置键会报错拒绝。

## 回滚与卸载

1. **停用**：在 profile 的 `cordis.patch.yml`（或 bundle patch）里把 `enabled` 设为 `false`。web profile 由 HMR 生效，desktop / headless 需重启实例。
2. **卸载**：`dsh plugin --profile desktop remove dsh-usage-stats`。
3. **清空数据**：删除 `$DSH_HOME/usage-stats/`（缺省 `~/.dsh/usage-stats/`）；下次打开统计页会重新回填。

## 常见问题

**数据从哪来？**
实时路径订阅宿主 `session/event`，按官方 tokenUsage 折叠语义逐事件写入增量；历史路径回填 `$DSH_HOME/sessions/` 下的会话文件（多帧 zstd 逐帧解压，fork 会话剪掉继承前缀避免重复计数）。两路共用同一状态机与水位，不重复计数。

**重启或升级后会重算吗？**
不会。流水是唯一数据来源，回填按会话水位只补增量；文件未变化的会话会跳过解压（mtime 标记覆盖本轮处理过的会话，零新增也会补写）。

**面板为什么先显示「暂无使用数据」？**
首次打开使用统计页时会触发一轮后台回填；空位显示「正在回填历史会话…」与进度，回填完成后自动刷新上屏，也可点「刷新」或等待 60 秒定时刷新。每实例仅在首次打开统计页时自动触发一次，之后可点页脚「回填历史」手动补增量。

**会卡界面吗？**
回填异步分片执行（每 4 个会话或距上次让出超过 8ms 时，在下一个会话处理前让出一拍），不阻塞宿主；面板打开时每 60 秒只发少量轻请求，热力图仅在数据或日期变化时刷新，失败后下一拍自动重试。首次全量回填大历史可能需几分钟，但期间可正常使用。

**同时开两个 DSH 会怎样？**
单写者锁保证仅一个实例采集；另一个为只读镜像，不采集、不回填，面板仍可正常查看，锁空闲后自动接管并补齐增量。

**想清空统计？**
退出 DSH 后删除 `$DSH_HOME/usage-stats/`（缺省 `~/.dsh/usage-stats/`）。

## 已知限制

- live 折叠槽保存在内存，重启丢弃；替换窗跨进程重启时极罕见双计。
- 回填路径的模型归属依赖会话内 `request/header`，缺失时记为 unknown。
- 最长聊天时长按（会话, 日）分桶取极差，跨日会话按日截断，属于近似口径。
- 自动回填每实例仅在首次打开统计页时触发一次；后续补历史增量需手动点「回填历史」。
- 多帧 zstd 帧边界通过魔数扫描定位，解压失败帧跳过并计数。
- 热力图固定回看最近 52 个自然周，更早用量仅计入摘要条等全期口径。
- 热力图「每周 / 累计」档悬停取该周末位日期（周六）与周合计。
- 趋势悬停卡片最多列出 8 个模型行，超出部分提示「另有 N 个模型未列出」。

## 开发与测试

需要 Node.js ≥ 22.15。

```bash
npm test       # node --test：全部单元与集成测试
npm run check  # 五个 lib 文件语法检查
```

- 代码结构：`lib/index.js`（host 接线与回填）、`lib/fold.js`（折叠状态机）、`lib/store.js`（落盘与单写者锁）、`lib/aggregate.js`（聚合纯函数）、`lib/client.js`（设置页 UI）。
- API：`GET /api/dsh-usage-stats/summary`、`/heatmap?days=`（默认 366，0=全量）、`/trend?days=1|7|30`、`/models?days=7|30`、`/backfill/status`；`POST /backfill`（202 受理制）。
- 调试日志：设置 `DSH_USAGE_STATS_DEBUG=1` 时输出到 stderr。
- 实现细节与边界见 [SPEC.md](SPEC.md)。

## 文档

- [SPEC.md](SPEC.md)：技术规格与数据格式
- [CHANGELOG.md](CHANGELOG.md)：版本变更记录
- [ROADMAP.md](ROADMAP.md)：路线图与已知取舍

## 许可

[MIT](LICENSE)
