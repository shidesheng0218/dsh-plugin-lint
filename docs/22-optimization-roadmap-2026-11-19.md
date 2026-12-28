# 下一阶段优化方案：从功能完整到证据可靠

> 日期：2026-11-19
> 基线：feat/matrix-freshness-profile / 68a17a8；lint 0.4.0、panel 0.2.0。
> 状态（2026-12-28 更新）：阶段 A 已由 `13046fc` 完成；阶段 B（B1 `status` 质量与逐 cell 新鲜度分层、B2 缓存观测身份隔离与跨格式一致性、B3 默认严格 + 显式 `allowPartial` 且不进推荐链的导出）已实现并通过测试（B1 字段见 `README.md` “What `status` reports”）；阶段 C（真实 Docker 全链与第三方跑批）、D、E 尚未实施。下文 §4–§10 保留 2026-11-19 原始建议稿估算与边界供对照。
> 本文不授权执行插件、发布包、公开点名数据、配置凭据或修改宿主 profile。

## 1. 目标与路线选择

下一阶段的目标不是扩大规则数量，而是让用户清楚知道：哪些内容被检查了、哪些证据有效、哪些仍然未知，以及结果能否复现。

考虑过三条路线：

| 路线 | 收益 | 代价 | 建议 |
| --- | --- | --- | --- |
| 继续增加 lint、安全和性能规则 | 功能数量增加快 | 启发式误报与维护成本上升，无法解决矩阵交付缺口 | 暂缓 |
| 先完善面板和自动安装体验 | 短期更直观 | 弱证据被更漂亮地展示，新增写操作扩大风险 | 暂缓写操作；后置只读体验 |
| 先补证据质量、真实验收和交付链 | 强化项目差异化和可信度 | 新功能不多，但需要处理跨模块接缝 | 推荐 |

推荐顺序：可靠性补丁 → 证据语义与缓存 → 小规模真实闭环 → 分发与持续运维 → 只读体验增强。

这是维护者提出的建议顺序，不是用户已经批准的技术决策。

## 2. 已有能力：不重复建设

当前已有 13 条 lint 规则、author/publish 阶段、peer admission、profile 扫描及 candidate/conflict 扩展、baseline、changed/staged、真实 tarball/pack/npm 输入、GitHub/JUnit/SARIF/envelope、init、Action、矩阵 status/watch/diff。

这些能力进入回归验收，不作为新开发任务重新实现。

本轮实测基线为 458 项测试通过，package smoke 和官方 80 包基线通过。这不代表每个非法输入、Docker 版本或浏览器路径都得到验证。覆盖率命令的 all-files 统计包含测试文件，后续应补充生产源码口径。

## 3. 范围与不做事项

### 本期范围

- 修复确定的测试盲点，并复现后修复矩阵错误 cell 的复验问题。
- 明确覆盖、时效、信任、采集能力四个独立维度。
- 约束缓存复用，保留旧数据的可读性但不自动提升信任。
- 打通一次性环境中的 probe → cell → export → sync → panel 闭环。
- 建立合成公开数据的默认 CI，以及真实数据的受控验收。
- 整理发布状态、错误契约和面板数据可用性提示。

### 本期不做

- 不自动发布逐插件点名结论；aggregate-only 是既有政策选择，不是待绕过的 bug。
- 不自动升级、安装、卸载或回滚用户插件，不写 compatibility 豁免。
- 不将静态无命中、历史 active 或 schema/hash 校验描述为安全背书。
- 不将 web ready 等同于浏览器 client half 正常。
- 不重写 AST、改语言、引入大型依赖或建设云平台。
- 不立即实现完整浏览器跨版本探测、全量组合穷举或完整密码学签名体系。

## 4. 阶段 A：可靠性补丁（建议 2–3 工作日）

### A1. 修复 payload 非法输入测试

证据：test/panel-host-units.test.js:47–72 多数 mutate 回调没有返回值，随后 if (!result) continue 跳过断言。

方案：将用例改为具名的数据表，明确区分“替换整个输入”和“修改输入”；每个用例独立断言，不使用真值判断决定是否执行。不要直接用 result ?? copy，因为 null 本身也是需要验证的非法输入。

验收：

- 每条现有非法输入都实际进入 validator 并断言失败。
- schemaVersion、时间、profile、matrix、rows、summary、conflicts 等有具名用例。
- 临时将 validator 改为总返回成功时，相关拒绝测试确实失败；临时修改不得进入提交。
- 如果测试暴露 validator 缺陷，分别修 validator，不能删除用例或降低断言。

### A2. 错误 cell 的复验不再崩溃

代码依据：src/matrix/verify.js:38–45 在 try 之前读取 cell.result.status；verifyMatrix 候选过滤没有限定 completed。错误 cell 可以没有 result。

方案：先写 completed/error 混合输入回归测试，再定义候选资格。建议错误 cell 不参加“原结论是否被复验确认”的比较，作为 skipped 并注明 infrastructure-error；重跑错误 cell 属于 runner 的重试，不自动变为 confirmed。

验收：

- completed、error、verified、legacy、损坏输入均有测试。
- 混合目录可生成完整报告，不出现裸 TypeError。
- checked/confirmed/disputed/errors/skipped 的分母有明确解释。
- 损坏输入的既有 fail-closed 策略保留；不得无声吞掉。
- 错误和 legacy 输入不能提升为 verified。

### A3. 同步失败遵守 best-effort 契约

代码依据：panel/host/sync.js:43–65 声明刷新永不抛出，但 mkdirSync(cacheDir) 在 try 外。缓存目录被普通文件占用或无法创建时，返回的 Promise 会拒绝而不是 resolve { ok: false }。这是当前代码可确认的错误处理边界缺口；尚未做运行复现。

方案：将缓存准备纳入受保护的刷新流程；以稳定错误码区分缓存不可写、网络不可达、404 和完整性失败。异步调用方必须消费失败，不让面板后台刷新产生未处理 rejection。

验收：

- 缓存路径被文件占用、注入权限拒绝、远端 404、hash 不匹配都有负向测试。
- 各失败均 resolve 结构化失败结果，而不是 reject。
- 失败不破坏最后一份有效快照；错误展示不泄漏敏感本地路径。
- 后台触发路径也得到测试，不仅直接调用 refreshPublicMatrix。

### A4. 发布状态文档对账

方案：docs/17-release.md 作为发布记录入口；历史文档保留当时测量日期，不把历史数字直接改成今天的数字。panel README 更新当前状态，链接历史记录。

验收：同一版本不再同时出现“未发布”和“已发布”的当前状态；测试数及覆盖率均附日期/提交；明确 NPM_TOKEN 未配置与手工发布成功是两件事。

交付：一个范围小、可独立回滚的可靠性补丁，不携带产品扩展。

## 5. 阶段 B：证据语义与缓存（建议 4–6 工作日）

### B1. status 分开显示“有记录”和“有有效证据”

当前 freshness.js 统计可读 cell，按版本最新时间计算 age。这不能代表每个插件/组合都新鲜。

方案：保留现有 covered/cells 含义避免破坏消费者，新增质量细分与 limits/diagnostics：

- 有记录：包括 legacy。
- 有效 v2 completed：精确 artifact、环境及 schema 可核对。
- recommendation eligible：复用现有资格函数，不另写一套 trust 逻辑。
- legacy、infrastructure error、damaged：分别计数。
- freshness：按 cell 的观测时间统计 fresh/stale/unknown，最新一条记录只作为辅助信息。

维度不得混淆：verified 也可能 stale，fresh 也可能 self-reported；eligible 不等于当前推荐，升级策略还需匹配版本和 composition。

验收：

- legacy-only 不再被描述为已验证覆盖。
- 新 cell 不会遮蔽同版本下其他旧 cell。
- missing timestamp、未来时间、空目录、损坏文件有明确信息。
- headless/web 分开统计；web 不声称已验证浏览器渲染。
- 文本与 JSON 同口径；JSON 兼容字段变更有契约测试，破坏性变更必须升级 schema。

### B2. 缓存按采集能力和环境隔离

cache.js 当前身份包含 artifact、DSH、composition、probe/schema version，但没有 tools/isolation。先复现是否存在“不带 tools 的结果满足带 tools 请求”等错误复用，再实施修复。

建议：将影响观测解释的采集配置规范化为 observation identity，例如 backend/isolation、toolsCapture 和 adapter capability；只纳入真正影响结果的参数，不将并发和输出目录塞入 key。

兼容策略：旧 key 可读但不复用于更强能力请求；不能给旧数据补默认字段后自动升级证据等级。若字段影响 v2 key 校验，必须明确 identity/schema 版本迁移和所有消费者支持，不允许直接修改算法使旧 v2 全部变成损坏文件。

验收：

- tools 开关、Docker/unsafe-host 的复用矩阵有测试。
- 不安全宿主结果不能伪装为隔离结果。
- 不同 identity 不覆盖既有观测。
- 旧语料可读，需重跑的数量可解释。
- runner、verify、schema、export、panel 对新旧格式行为一致。

### B3. 部分失败的导出策略

先确认当前 export 对 error cell 的处理，保留严格模式作为默认，不通过过滤错误“制造全绿”。

如确有需要，再增加显式 partial export：输出 omitted/error 数量及原因，区分插件失败与基础设施失败；损坏文件、hash 失败、路径违规仍必须阻止发布。是否允许 partial 进入推荐链须保持否定默认。

验收：completed/error/damaged 三种输入的严格与 partial 行为可预测，index/aggregate/manifest 的数量可以对账，错误不可消失。

## 6. 阶段 C：真实端到端闭环（建议 3–5 工作日，另计跑批）

### C1. 先用受控 fixture 打通全链

路径：真实 Docker 安装 → headless/web probe → cell → verify → export → sync → 一次性 web profile 面板。

首轮只用仓库受控 fixture，覆盖：成功、宿主拒绝、awaiting-service、基础设施错误及一个冲突组合。不要一开始就用社区插件的大规模跑批调试基础链路。

验收：

- fresh temp 环境可执行，不依赖维护者私有缓存、账号凭据或 gitignored 历史文件。
- 记录 commit、Node、DSH、probe、artifact integrity、composition 和 Docker image identity。
- 安装失败、探针失败、复验失败有独立分类。
- 从打包后的工具/面板验证，不只从源码 import。
- 实际浏览器核对 loading/error、aggregate-only、有逐插件证据、stale、冲突及刷新失败。
- 截图只是布局证据；同时核对 DOM 文本、状态和请求错误。
- 不触碰日常 profile；结束后清理临时资源。

### C2. 再开展真实插件试点和完整矩阵

建议先挑少量经授权目标，覆盖目标 DSH 的两条版本线和两种 composition；通过后再完成既有 50 × 2 × 2 验收目标。具体版本由执行时 registry 对账和项目支持政策确定，不沿用旧版本号。

执行前提交：目标列表、精确版本/integrity、资源预算、超时、重试次数及输出位置。用户确认后才能下载执行第三方插件。

验收：预期格子数 = completed + infrastructure error + 明确未执行；不得以重试后成功掩盖失败历史；只对满足条件的 completed 观测授予证据资格；web probe 仍不代表 client half 通过。

## 7. 阶段 D：分发与持续运维（建议 3–5 工作日，外部审批另计）

### D1. 默认保留 aggregate-only，先改数据可用性提示

面板当前即使只有 aggregate 仍生成已装插件行，但 known=false、cells=[]、health=unverified。

建议显式显示：聚合模式、本地快照、远程快照；最近成功同步时间、数据观测时间、最后一次同步错误、重试入口和配置说明。来源时间和观测时间分开，不用一次同步把旧证据变“新”。

验收：缺数据不等于插件不兼容；失败同步保留最后成功快照并标记过期；新用户能理解为何当前插件没有证据。

### D2. 数据发布策略留作单独决策

可选：继续仅聚合 + 用户本地导入；或显式公开逐插件证据。推荐先实现本地导入/私有来源文档与合成公开 fixture，不将公开点名作为技术验收前提。

只有授权公开后，才处理维护者通知、内容脱敏、许可、稳定 artifact URL 和撤回策略。hash 是完整性，不是发布者认证；版本/commit/source metadata 是可追踪性，不应包装成身份认证。需要可信推荐时，再评估签名/provenance 的真正信任根与 key 管理。

同步实现补充总字节预算、文件数/单文件限制、超时、崩溃恢复与并发同步保护测试。

### D3. 发布与证据 CI 分层

- 每次 PR：离线单测、生产源码 coverage、合成 corpus 的 export/sync、package smoke。
- Docker 集成：受控 fixture，失败分类明确；网络依赖失败不冒充代码回归。
- 手动/受控计划任务：真实第三方目标探测，不携带 npm 发布凭据，不默认上传点名结果。
- 发布：维护者选择受支持的可信发布方式或受限 token；凭据由维护者配置，禁止写入仓库。

验收：干净 checkout 有自包含验证入口；真实 corpus 不可用时明确 skipped/blocked 而非成功；发布干跑能验证打包/门禁但不发布；真正发布和 registry 安装验收单独授权。

## 8. 阶段 E：只读体验增强（建议 4–6 工作日，可延期）

1. 证据详情：精确版本、DSH/composition、tools/prompt、trust/freshness、来源和限制；复用既有字段。
2. 将 client.js 拆为 API adapter、view model、字典和展示组件；先冻结当前行为，不重做视觉设计。
3. 消除 locale JSON 与内置 DICT 的双份事实源，并保持独立 panel 发布边界。
4. 结构化错误：code、message、retryable；生产错误不得泄漏路径、凭据和原始输出。
5. panel 更新检查正确处理 prerelease；遵守独立包边界，不能直接 import 根包未发布文件。
6. 跨 DSH diff 作为新模式而非“修复”现有 diff：同 artifact、同 composition，分别选择源/目标 DSH；证据不齐报告 notComparable，不作失败推断。

验收：旧的同环境 diff 语义不变；UI 明确历史证据与实时状态；无新增安装/卸载写操作。

## 9. 横向质量门禁

- 保留现有 458 测试基线、官方零 error/warn 和 package smoke。
- 新 bug 必须先有失败回归用例，再修实现；新增用例不得依赖真实 registry。
- 新增生产源码 coverage 报告，试运行后再确定模块级门槛；避免盲目把 aggregate 95% 当每个模块都达标。
- 重点模块：matrix CLI/verify/conflicts、Docker adapter、panel payload 和 sync。
- 对 validator、缓存资格和推荐资格做少量有针对性的 mutation/negative tests。
- 外部网络、Docker 及 GitHub Action 版本固定策略独立评估；零运行时依赖不意味着构建/CI 无供应链。
- 报告演进优先 additive；消费者、schema、CLI 输出及独立 panel 包一起验收。
- 不把历史报告中的缺陷当现存 bug；对当前提交逐项复现。

## 10. 排期与依赖

| 阶段 | 工作量估算 | 依赖 | 退出条件 |
| --- | --- | --- | --- |
| A 可靠性补丁 | 2–3 工作日 | 无 | 测试盲点关闭、错误 cell 回归通过、文档当前状态一致 |
| B 证据与缓存 | 4–6 工作日 | A；先定报告/identity 兼容策略 | legacy/error/fresh/trust 不混淆，缓存资格可证明 |
| C 真实闭环 | 3–5 工作日 + 跑批 | B；Docker 与执行授权 | fixture 全链通过；真实矩阵有完整对账 |
| D 分发与运维 | 3–5 工作日 + 审批 | 合成 CI 可并行；真实数据接 C | 默认聚合路径诚实可用，受控发布链可验收 |
| E 体验增强 | 4–6 工作日 | B/D 数据契约稳定 | 可解释证据，无新增高风险写操作 |

建议首期仅批准 A–C，约 9–14 有效工作日，分阶段验收，不承诺两周内完成全部第三方跑批。D 中合成 CI 与文档可以提前，公开点名和发布凭据不能默认通过。E 放后续版本。

## 11. 建议的首个执行批次

第一批只做：A1 非法 payload 测试；A3 同步失败边界；A2 错误 cell 复验回归；A4 当前发布状态对账。独立范围复核已完成；同步失败边界已由主流程对照当前源码确认，运行复现和所有产品代码修复留待实施。

完成后交付：变更 diff、回归测试证据、未覆盖边界和下一批 B 的数据契约草案。先不 bump 版本，不 commit/push/publish，除非用户另行要求。

## 12. 成功标准

本期成功不以新增规则数、代码行数或总测试数衡量，而以以下事实衡量：

- 非法输入真的被测试；基础设施错误不使复验流程崩溃。
- 用户能区分“有记录、可复验、可推荐、是否过期”。
- 不同采集能力和隔离条件不会错误复用证据。
- 干净环境能重建最小全链，不依赖私有历史语料。
- npm 安装用户知道自己处于何种数据模式以及证据限制。
- 执行、公开数据和发布行为都有明确授权边界。
