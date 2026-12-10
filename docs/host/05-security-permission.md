# H05 — Security & Permission

- 状态：R2 复审候选稿；R1 获 Reviewer **APPROVE WITH CONDITIONS**（4 P1 / 3 P2 / 1 P3）。本稿待独立复审与 Project Owner 确认，不是已实现规范。
- 上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §9、[H01 R2](01-host-architecture.md) §2–7/§9、[H01 复审交接](../noise/H01-R2-Review-Summary.md)。H01 已获 Reviewer APPROVE，Owner 冻结确认尚待记录。
- 源码依据：HEAD `342953d6`，结合实际工作区核查 Adapter、Runtime 注册/采用/执行/关闭、Driver provider-factory、Worker/Command 环境、Terminal 与 Console；工作区存在其他未提交变更，未运行测试。
- 本篇负责通用身份、能力分配、管理授权、Attention 鉴权、撤权和执行环境信任边界。业务 ACL、生命周期算法、持久化 Schema、上下文重建与治理阈值分别由 App、H02/H04、H03/P01、H06 定义。

## 1. 目标、信任模型与非目标

目标：Agent 可以自主使用获授权应用，并在人类授予的范围内管理其他 Agent；模型或外部 Helper 不能通过伪造身份、重复安装、旧 Turn、文本指令或旧凭证获得额外权限。

V1 采用**可信本地部署 + 确定性能力校验**。Host、基础包、管理员及明确选择的 App 实现属于可信计算边界。LLM 输出、App View 业务文本、外部请求参数、Tool 输入均不自动可信；业务服务独立校验真实业务权限。

**可信 App 不等于安全的 Agent 能力。** 普通领域 App 将不可信 Tool 输入限制在明确业务操作和授权范围内；向模型开放任意宿主命令、文件路径读写、通用代码执行或能触达敏感资源的网络能力，属于高权限执行 profile。未受 OS 约束的 Terminal/IDE shell 或任意文件访问，实际上可使 Agent 获得宿主 OS 用户级能力。Prompt Injection 可能借合法 Tool 读写 Host 数据库、其他 Agent 存储及凭证；同用户文件权限（包括 0o600）、cwd、Prompt 均不能证明安全隔离。

特权系统能力默认不加入普通隔离 profile。若要维持 Agent/Host 隔离，必须具备经验证的文件、进程、网络约束或独立 OS 身份。人类若显式选择未隔离的特权部署，须明确其宿主级风险和不再成立的隔离保证，不得由自主 Agent 授予该 profile；首个 V1 安全验收不依赖此类 App。不为 V1 重做 Terminal/IDE 沙箱。即使没有宿主越权，Prompt Injection 仍可能诱导合法业务操作，领域风险约束由 App 负责。

非目标：中央业务 ACL、组织树权限继承、完整 IAM/RBAC 引擎、多租户 OS 沙箱、独立审批系统、任意第三方可执行代码市场。Worker/Command 并非 OS 沙箱；V1 不声称防御已取得同 OS 用户任意执行权的恶意代码，不以 Prompt 或隐藏 UI 作为安全边界。

## 2. 权威主体与四类授权

| 主体 | 身份来源 | 权限边界 |
| --- | --- | --- |
| Human Administrator | 可信管理入口认证的本地管理员 | 配置管理政策、授权来源、硬上限、凭证，核准超出自主授权的操作 |
| Agent | Scheduler 已绑定的 AgentDefinition / 实际执行身份；受控管理 AOTUI App 的可信调用绑定 | 本人 App 能力及显式授予的管理能力，不由模型填写 actorId 获得 |
| App / Background Helper | 可信 App 运行绑定或独立认证凭证 | 对明确授权的目标安装请求 Attention；业务权限另行验证 |
| Host / Scheduler / Recovery / Watchdog | 可信内部调用 | 按固定职责执行系统控制；不对模型暴露裸 Kernel/Driver/数据库 |

四类授权：① 系统管理权限（Host）；② Agent × Application（Host）；③ 业务对象权限（App/业务服务）；④ 当前 Turn/Ref/Tool 授权（AOTUI Core/Runtime）。前一层允许不等于后一层自动允许。

Permission 在 Host 公共入口校验 caller、action、target 与当前可信策略；Scheduler 是实际运行准入的唯一协调权威（H01 Operational Control）。Host 不读取 Organization 业务表推导职级权限。管理授权来自人类可信配置，而非 Chief Router 的角色文本。Agent 管理 Tool 统一由受控普通 AOTUI App 提供；Host ContextDrivenSource 只提供指令、历史、可信 Note，不额外暴露可执行管理 Tool。

## 3. Agent × Application 与安装代际

### 3.1 持久授权对象

复用 H01 的 AgentDefinition、AppDefinition、AppInstallation，不建立第二套身份系统。AppInstallation 增加持久不可复用的内部 `incarnationId`（建议随机 opaque ID）；这是 H05 对安装授权身份的细化，待 Owner 确认，不替代 agentId/installationId。

| 标识 | 语义 |
| --- | --- |
| agentId + installationId | 人类可寻址的稳定安装键；installationId 在 Agent 内唯一 |
| incarnationId | 同一次安装的持久代际；冷休眠、Host 重启、Runtime 重注册均不变 |
| Runtime registrationId / appId / instanceId | 当前 Runtime 注册与执行身份，不是持久离线授权或业务 ID |
| Grant identity | 一次可信授权的标识，可撤销且不会自动复活；具体存储由 H04 确定 |

V1 AppInstallation 的 `appDefinitionId` 及绑定的可信应用来源不可就地切换；更换来源或不兼容的业务授权域走受权 uninstall + install，生成新 incarnationId。同名重装也生成新代际。可信代码版本变化若改变执行代码或授权边界，按管理员控制的替换处理，不允许同一标识静默指向未经审核的来源。普通重开不改变代际；同一授权域的可信配置/凭证轮换可保留代际，但必须重新校验、失效相关旧 grant 并重新装配。

禁用/启用与安装代际不同：普通禁用、重新启用可保留 incarnationId，但撤销的凭证/授权不会自动复活。重新授予产生新的有效 grant 或等价可验证机制。旧凭证、待处理 Attention、授权 Note、Workspace 恢复清单不得错误指向新安装或新授权。Memory 的持久数据身份仍以稳定 Agent Identity 为基础，不因安装代际改变自动重置记忆。

### 3.2 enabled / toolsEnabled 与现有接口

| 状态 / 配置 | Host 语义 | 实施边界 |
| --- | --- | --- |
| 无授权安装 | 不可发现、打开、调用、接收该安装 Attention | 不注册；拒绝任意 App ID/路径尝试 |
| installation.enabled=false | 禁止该安装新打开、呈现、调用与新 Attention | 持久控制、先建立准入栅栏、Adapter 失效、必选实例关闭及释放后注销 |
| enabled=true、toolsEnabled=false | 可观察获授权 View，不开放 App Tool 执行 | Runtime registerApp 的 toolsEnabled=false；不是 OS 只读或无副作用保证 |
| enabled=true、toolsEnabled=true | 可采用当前获授权 Tool/Ref | 仍需真实 Turn、当前安装身份、业务权限及系统准入 |

源码核实：Runtime 注册元数据支持 toolsEnabled，AppManager 捕获并传给 AppWorkerHost；Core snapshot sampling/selection 按该值移除 Tool，worker-host 与 SDK connect-app 拒绝相应执行。toolsEnabled 是注册/执行配置，不是现有可任意就地修改的公开动态属性。系统 open/close 生命周期工具与 App Tool 是不同能力，App 初始化可能自行产生副作用。

SemanticAOTUIDrivenSource.setAppEnabled(false) 删除关联静态消息/Attention，释放旧 Context 并调用 update()，会触发 Driver 防抖更新。standard-invocation 的 allowedEntry 检查当前 registrationId 与 allowApp；Core Turn 检查 adopted snapshot/ref/opening。Adapter/Turn 失效不能证明在途 Worker 调用已中止，不能替代 Runtime 实例关闭。Core interaction.close 请求取消在途操作，Runtime beginCloseApp 阻断 dispatch 并执行真实关闭；AppManager.unregisterApp 要求没有未释放 Run。

**禁用、卸载、toolsEnabled 降级及 configRef/实际授权配置变更，必须按 §6 的顺序关闭相关存活实例，确认 resourcesReleased 后方可注销、重注册或恢复。** 首次注册前也须校验授权，不把隐藏 Tool 视为执行保护。

## 4. 可信调用者与 Universal Attention

保留 SDK requestAttention() 的进程内提示：来源为当前运行 App/instance，Adapter 过滤未运行/被禁用安装；不是跨重启凭证或可靠 ACK。

外部可靠 Attention：Host 认证独立 Helper/服务身份，再验证它是否有权请求指定 Agent 的指定安装代际。建议 V1 使用本地 IPC + 受控随机 scoped capability credential（实际传输、凭证存储由 H02/H04 设计）；localhost 或知道 ID 不等于授权。管理员、Agent 管理 App 与 Helper 凭证用途隔离；Host 从可信身份绑定查出 principal，不接受自报 callerId。凭证不是模型可写字段。

一个 Helper 可服务多个 Agent。**生效目标授权须在明确授予时物化绑定到具体 agentId + installationId + incarnationId 与有效 grant。** 即使配置使用集合表达，也仅展开成当时批准的代际绑定，不允许运行期通配符跨新代际自动匹配。卸载使旧绑定失效，重装须显式重新授权；未受影响的其他目标可以保持有效。重新授予也不复活旧 grant 或旧请求。Helper 无通用 Agent 管理权限，不向 Host 传业务 payload；内部 App/业务服务需要跨 Agent 通知时使用明确获授的服务身份，不能冒充 Helper 绕过 §5 管理调用限制。

候选最小语义（非最终 API 签名）：

```text
authenticated principal + requestId + target agentId/installationId [optional incarnation check]
    -> validate materialized grant / current target binding
    -> durable admission under authorization boundary
    -> accepted ACK
    -> Scheduler revalidates before effective delivery/execution
```

- 受理验证 Agent/安装存在、未退役、允许请求、有效 grant 和代际匹配。外部显式 incarnationId 可选；Host 根据物化授权确定原始代际，若提供则必须一致，不按可读目标 ID 自动选择新代际。不可用或无授权时拒绝，不泄露未授权目标详情。
- 幂等作用域为 **(authenticated callerPrincipal, requestId)**，principal 为稳定可信身份而非某次 token；可靠记录绑定原始目标、incarnationId、grant 和请求语义。同主体重复 ID 仅能重试原请求，跨目标/代际/语义冲突拒绝，不能重绑定；失效授权不得通过旧 receipt 查询探测状态或产生新调度。不同 principal 的同 ID 独立。H02/H04 定义事务、重试及去重保留窗口，过期后仍重新校验物化授权。
- 管理员禁用 Agent 或安装时拒绝新请求；已受理的请求按原因保留、阻塞或明确撤权终结，不无记录丢弃或改投。管理员暂停、Watchdog 限制、容量/资源阻塞不同于安装授权；有效请求可按 H02 有界受理策略持久等待，不因 ACK 绕过控制。
- 受理与撤权具有明确线性化点；投递时复核当前授权、grant 和代际。目标卸载/撤权时记录不能投递的原因，不把业务工作标为完成；业务数据与补偿由 App 持有。ACK 仅表示可靠受理。
- 可靠 Attention Note 由 Host ContextDrivenSource 生成，只含可信受理、可用性事实与允许的标识，不将 Helper 正文提升为 System Instruction。H02/H03/H04 定义呈现、可靠认知交接和重试，旧 Note 不作为授权依据。

## 5. 管理权限：人类配置自治模式

已确认：人类可配置/选择 Chief Router 自治程度；Host 不硬编码 Chief、部门或组织树。以下为 V1 拟定技术契约。

| 模式 | 含义 |
| --- | --- |
| 禁止 | 不授予 Agent 对应管理能力 |
| 人工审批 | Agent 提出建议，人类管理员核实后以自己的可信身份执行 |
| 授权自主 | Agent 可直接执行当前显式授权范围内的操作；超出范围拒绝 |

默认不给普通 Agent 管理授权，管理者也须由人类显式配置。可按操作选模式，V1 采用简单可信配置，不建通用角色继承引擎。**V1 人工审批不实现 Host 审批票据或持久审批状态机。** Agent 通过 Chat/Task 等普通 App 提出结构化建议；人类通过可信 CLI/API 核实并执行精确操作，仍须校验当前政策及事务。不存在模型可自行兑现的“已批准”状态。不提前开发 Approval App 或审批票据；未来需求明确后另行评估。

| 管理操作 | 建议的自主授权范围（均需人类显式授予） |
| --- | --- |
| 创建/更新 Agent | 目标范围、当前数量及创建次数约束、可选 Model Profile、Instruction；Host 生成身份，初始能力来自人类许可，不继承调用者管理权 |
| 分配/启用/卸载 App | 授权 Agent、可信 AppDefinition、目标绑定配置；不得传入任意路径、命令、backend、密钥或其他 Agent 私有 configRef |
| 暂停/恢复/退役 | 授权目标和动作；resume 不解除 Watchdog 或资源阻塞；退役不等于删除业务数据 |
| 调整组织关系 | Organization App 业务权限负责，不自动改变 Host 管理授权 |

管理政策修改、凭证签发、硬上限变更、添加可信代码来源保留给 Human Administrator。普通自主管理权不包含授权自身、修改审批模式、关闭 Watchdog、修改系统上限或赋予未隔离特权执行能力。管理员也通过明确政策变更流程处理硬约束，不把普通 resume 当作绕过。

**Application First：** Agent 的管理 Tool 统一来自受控普通 AOTUI 管理 App（可以是 Organization 的管理入口），调用 Host 公共边界。可信启动/运行绑定或仅管理 App 使用的 scoped credential 绑定 callerAgentId、管理安装 incarnationId、有效 grant；不得凭模型参数声明身份。管理 App 的 Tool 只能使用实际当前获准的运行/调用绑定，不允许旧实例或 App 后台伪装合法调用。Host ContextDrivenSource 只提供指令、历史和可信 Note。源码中 Driver managementOnly/预算收敛可能移除其他 Source 的工具；不另外建 Host 管理 Tool Source，也不绕过 Agent × Application/Turn。管理 App 的产品设计归 A00/A01。

### 5.1 自主管理的四个硬约束

1. **调用者实时准入。** 任意 Agent 管理读写必须认证当前主体与管理安装代际/有效 grant，安装 enabled && toolsEnabled；调用者自身须 enabled、未退役、无 adminPaused、watchdogRestricted、撤权栅栏或阻止执行的资源/恢复控制，处于有效实际执行范围。读取/列举亦受目标授权。管理 API 在真实 admission/提交点复核当前控制与授权，不能只在 App 注册时检查；与撤权确定性排序。已线性化提交的操作保留实际结果，尚未提交的旧请求不能借旧权限继续。普通管理凭证不跨实例/控制边界绕过准入。
2. **禁止自主自修改。** V1 自主管理的变更目标排除 callerAgentId 自身，不能自主修改自身 instructions、modelProfile、enabled、安装、控制状态或退役自身；自我信息读取可按显式只读授权。人类管理员可可信修改，Agent 自主管理自身 Memory 等普通业务操作不受此条限制。禁止通过配置其他 Agent、授予子 Agent 管理权、代办或委托链获取自己未获准的变更；子 Agent 默认不继承管理授权，不得自主授予特权 profile。
3. **配置绑定而非引用即权限。** Agent 不得自由选择/枚举任意 configRef；知道 ID 不意味着有权挂载。Host 按可信 AppDefinition、目标 Agent 和安装代际校验/生成目标配置。个人 Memory 的 spaceId/dbPath 按稳定 Agent Identity 与业务命名空间绑定，不按新安装代际重置长期数据，不允许跨 Agent 私有库挂载；代际约束授权而非业务数据身份。共享账号或服务配置仅从人类已授予目标/模板的白名单选择并核验作用域。Model Profile 同样只能从目标授权集合中选择，不得挂载其他 Agent 私有凭证或任意 Provider URL。变更绑定按 §6 执行。
4. **创建配额不随退役退款。** 自主 createAgent 除当前未退役数量上限外，须有持久化创建次数限制。建议 V1 按稳定的人类管理授权范围配置滚动窗口上限，另设全 Host 自主创建窗口上限；不能通过新 agentId、凭证轮换、退役/禁用或重启重置窗口已消耗次数。并发校验与创建提交原子化，同一已提交操作的重试不重复扣除。普通 Agent 不能修改限额或将额度传给子 Agent。此为确定性管理准入，限制创建—耗尽—退役刷配额，不等同全局 Token/费用预算，不增加 H06 的 V1 Watchdog 监控规则。

H04 确定权限、数量、计数及创建提交的事务/版本检查；H02 负责当前执行准入。H05 不建立另一套 Scheduler 或中央任务分派系统。

## 6. 撤权与变更的安全语义

授权是当前有效控制，不是一次性 Prompt 注入。V1 采用 Agent 粒度短暂停止新执行的保守策略，不预建细粒度实时权限锁。撤权提交与实际执行准入必须串行化；没有真实 gate 不能宣称撤权已生效。

### 6.1 必选执行顺序

1. 认证、授权管理请求；Scheduler 建立受影响 Agent 的新模型/Tool/管理操作及相关目标 Attention 准入栅栏，覆盖防抖、Provider 重试及尚未 admission 的操作。在同一协调边界可靠提交撤权控制与待收敛记录；持久提交与 gate 生效之间不能存在旧授权继续获得新 admission 的窗口。提交失败不报告成功，保留可核查的安全控制或按协议回退；重启先恢复限制再允许激活。
2. gate 生效后执行 Adapter.setAppEnabled(installationId, false)，释放旧 adopted Context/Turn，失效相关静态呈现和 PTC Console 调用生命周期。该方法会 update()，必须由 gate 拦住误唤醒。Adapter 失效不是实例关闭；协调 Driver drain 与 App 关闭，不先无限等待依赖关闭才能收敛的 Tool。阻止同 Agent 新运行主体。
3. 对 installation.enabled=false、uninstall、toolsEnabled 降级或 configRef/实际权限配置变更，凡存在 starting/running/closing Run，必须执行或加入该 Run 的 beginCloseApp(appId, instanceId)，以原始当前身份核对目标。等待真实 resourcesReleased；保存 CloseReport、unresolvedInvocations 和实际 receipt。取消、deadline、settled 均不证明副作用未发生或资源已释放。未释放则按 H01 §5.2 保留资源栅栏与限制，取得新报告/可靠释放证据后再推进，不注销、不重开、不恢复该 Agent 推理。不存在 Run 时无需虚构关闭。确认释放且旧执行安全收敛后注销旧注册，并按当前授权决定重注册/打开；禁用、卸载不再注册，toolsEnabled 降级可重注册只读呈现。配置/凭证轮换关闭旧实例并失效相关旧凭证，不能只改 DB 字段。
4. 更新 Workspace 恢复偏好（区分资源暂时关闭、禁用、卸载、降级），处理 grant 与未决 Attention 的失效/阻塞/明确终结，保留未决事实，不改投同名新安装。按 §6.2 选撤权等级并可靠建立对应新上下文边界。
5. 仅在所需资源真实释放、旧执行静默、当前授权及新上下文验证、必要持久记录均就绪后，经 Scheduler 重新准入；不自动清除 admin pause、Watchdog 或其他资源限制，也不强制开启额外认知活动。撤权响应区分已生效拒绝控制和仍在收敛的资源，不把部分完成当作全部成功。Agent.enabled 禁用或退役应用同样原则，范围为整个执行包；具体状态机归 H02/H04。

### 6.2 两种上下文撤权语义

| 等级 | 语义 |
| --- | --- |
| 标准能力撤权（默认禁用/卸载/Tool 权限降级） | 关闭旧实例，移除失效的当前 Projection、Ref/Tool grant、静态常驻供给及 Attention Note；按剩余授权重建当前上下文。已发生的 Session 历史与既有 Compaction 摘要保留，不赋予新的操作权限；不因无法逐句溯源而暂停健康 Agent。 |
| 敏感上下文净化（显式安全动作；机密/账号授权域实质撤销） | 要求旧历史/摘要不再进入后续模型请求时，归档旧 Session 并切换干净后继 Session，不继承旧摘要、旧对话和旧污染来源；若无法建立可信的新输入或必要恢复事实无法安全表达，保持暂停并交授权管理员处理。 |

标准撤权停止未来未授权供给和操作，不要求逆向删除此前合法取得的历史知识。toolsEnabled=false 若仍有读权限，重新注册后可重新观察仍获授权的 View/静态文本；旧 Tool/Ref 不复活。Static 失效仍须满足 P01 最新有效呈现规则。

管理员须明确所需等级；可信策略可规定失去机密数据权限、切换私人账号/授权域必须净化，而非仅禁用 Tool。净化不做逐句 LLM/关键词裁剪，不单独删除破坏 assistant/tool 配对的历史消息。H03/P01 建立新 Session 与最新授权供给；H04 限制旧归档的访问，保留未决执行/Attention 事实并提供安全交接。新 Session 不自动读取已撤权 App、旧摘要或其他已知污染来源（包括 Memory/Knowledge 的相关内容）；需要人工选择安全背景或最小无敏感恢复事实时，不把原数据复制进新 Note。无法证明所需供给安全时 fail-closed。已发送给 Provider、外部服务、其他 Agent 或留在历史/备份的数据不能自动追回；净化不是全局数据删除或消除模型已知信息的承诺。

## 7. 凭证与受控执行 profile

### 7.1 显式凭证与干净进程环境

- 可信 Host 配置保存非敏感描述与 credential reference；secret 由可信代码从受保护的密钥存储/文件等显式解析，按目标最小权限注入 Provider 或授权应用连接。不得放入 Instruction、View、Ref、Tool Result、Host Note、普通日志、命令行参数或进程全局环境。现有同用户文件权限不是恶意 App 隔离，遵守 §1。
- **Model Profile fail-closed。** 当前 provider-factory.ts 使用 config.apiKey || getApiKeyFromEnv(providerId)，OpenAI/Anthropic endpoint 未显式给定时还可从环境回退。Host 只使用可信 Profile 明确解析的 endpoint、凭证、headers；凭证缺失、空值、失效、撤权时，构造 Driver 前或下一次真实模型请求准入前拒绝，不把空 apiKey 传给 Driver，不采用未授权的环境 URL。现有需要非空 key 的 Provider 必须满足其契约；无认证本地 Provider 若有需求，另用显式可信配置与经验证的不回退实现。Profile/凭证变化时旧缓存/客户端失效并安全重建，已准入请求不能追回。H02/H06 负责实际请求及重试 gate；如公开接口无法满足，则提出最小通用显式凭证模式，不擅自改变旧 consumer 默认。
- **V1 禁止把模型、管理或应用敏感凭证放入 Host process.env。** 现有 nodeWorkerBackend 的 new Worker 和 localCommandBackend 的 spawn 均未指定 env，默认继承宿主环境；不能依赖 Worker 保密。首选简单干净启动：可信启动器从明确非敏感环境白名单构造进程环境，不依赖黑名单识别所有秘密，排除未审核环境注入/预加载项；启动校验不能满足约束时拒绝提供受控 profile。运行时不按 Agent 临时修改 process.env。若部署/backend 无法证明只继承经审查的非敏感环境，则需最小白名单 env 启动能力（Worker/Command），验证后启用，不重写 Runtime。D01 验证哨兵密钥不继承、无 fallback，以及 PATH/LANG/TZ/AOTUI_DATA_DIR 等允许配置下 App 与原生模块兼容性。环境净化不等于 OS 沙箱。
- SDK AppAuthorContext.launchConfig 是 App 作者侧可信启动输入，可绑定 Memory 等数据作用域；不是模型可写身份，也不能保证恶意 App 不读取/转发其内容。业务服务仍校验凭证、业务身份和权限。H04 细化凭证引用、保护、轮换、清理与审计。
- AppDefinition 由管理员确定来源/版本/运行描述与配置限制。Agent 不得用任意路径、命令、插件、Provider 自带工具绕过授权。独立 Helper 只持所需 Attention 授权，Host 不管理其进程。

### 7.2 执行 profile 与特权边界

| 执行 profile | V1 建议 |
| --- | --- |
| 受控 Node Worker + Native Tool | 首个运行与自动崩溃恢复验收；显式 toolEntrances=['native']，可信领域 App、非敏感环境、无未约束宿主系统能力或无法核查的独立执行器 |
| PTC / run_code | 保留能力；实际平台/Console 隔离与 H04 子调用执行记录/恢复契约通过验证后，才纳入可靠 profile |
| Command / custom backend | 可信来源且满足环境、权限、资源与退出隔离契约才自动恢复；无法证明旧执行器退出或等效隔离时阻止自动重开 |
| 特权系统能力 App（Terminal/IDE 等） | 默认不纳入普通隔离 profile；经验证的实际 OS 约束后评估启用；无隔离时仅人类显式接受宿主级风险的特权部署，不声称 Host 或其他 Agent 数据隔离 |
| 任意不可信 App | 非 V1 安全承诺；需独立且实际验证的 OS、网络、文件、进程隔离与权限治理 |

源码核实：Adapter 默认 native/ptc，可用 toolEntrances 显式选入口；Node Console 依赖 macOS Seatbelt 与受控 Node 启动参数，显式 env: {}。其隔离不能泛化至所有 Worker/App。TerminalApp.ts 使用 spawn(command, { cwd, shell: true, env: process.env, ... })，cwd 不是沙箱。Native-only 只减少 PTC 验证变量，不代表 App 不会自行执行外部操作。实际权限按 Tool 能力与 backend 隔离判定，不按 App 名称或 trusted 标签判定；仍需领域 ACL 与可靠执行约束。

## 8. 与后续专题的契约

| 文档 | 必须继承 |
| --- | --- |
| H02 | 当前 caller/目标代际/物化 grant 校验，可靠受理与去重；撤权栅栏先于 Adapter 更新，相关 Run 必须关闭并真实释放，Driver drain 与重新准入；失效 Helper 限流 |
| H03 / P01 | Host Source 仅认知输入；标准撤权移除失效当前/静态供给、保留历史；敏感净化后继 Session 不继承污染历史/摘要，无法安全恢复则暂停 |
| H04 | 权限与受理/管理提交原子校验，代际、物化 grant、配置绑定、凭证引用、创建窗口计数、防重放及有界审计；撤权恢复、未知副作用、旧执行器退出证明、旧归档安全访问 |
| H06 | 执行独立治理限制与实际模型请求准入；普通 resume/Attention 不绕过；创建限额归管理入口，不增加 Watchdog 监控规则 |
| A00 / 各 App | 受控 AOTUI 管理 App、业务身份与 ACL、个人数据作用域、共享配置和服务凭证；特权能力不能伪装普通隔离 App |
| D01 / D02 | 权限拒绝、代际串投、撤权竞态/实际关闭、创建配额、上下文分级、环境白名单/凭证回退、特权 profile 准入、SQLite/Worker 兼容性测试与最小基础包修改边界 |

H05 不冻结 token 格式、数据库表、IPC 传输、API 签名或完整审计系统。安全相关管理/受理至少保存 actor/action/target、代际、授权结果和必要关联事实，不记录秘密。对同一失效凭证/代际的重复拒绝允许聚合/限流审计，保留必要计数与时间范围、真实控制变更；不因限流跳过鉴权，不让错误重试产生无界磁盘写入。具体保留期限由 H04 决定。

## 9. 验收标准与待确认事项

最小验收（D01 联合故障注入，以下为设计要求，未执行测试）：

- 两 Agent 安装隔离；伪造 actorId、installationId、旧 Ref 或无权目标不能通过。toolsEnabled=false 时不能经 Native/PTC/Ref 路由执行受限 App Tool；区分生命周期操作和初始化副作用。
- 同名重装产生新 incarnation；旧 Helper grant、旧未决 Attention、旧 adopted route 不转投；正常冷重开代际不变。授权物化到具体代际，不同主体同 requestId 独立，同主体跨目标或代际冲突不生成新调度；重新授权不复活旧 grant。
- 并发撤权/受理有确定结果，已可靠受理后撤权记录明确状态，不伪报完成；Paused/Restricted 不因新 Attention 解除。多个 Helper 目标中一个撤权不误注销其他有效授权。
- 热 Idle/运行中撤权时 Adapter.update() 不绕过 gate；starting/running/closing Run 必须关闭，toolsEnabled 降级及 configRef 变更同样；resourcesReleased=false 不注销、重开或恢复；旧副作用真实保留。
- 标准撤权移除失效供给、保留历史摘要并能继续使用其他获授权 App；敏感净化无旧摘要/污染内容输入，不能安全重建则暂停，不破坏 tool 消息配对。
- 未获管理权、已暂停/限制/退役、管理安装代际失效的 caller 不能提交新管理读写；自修改、跨 Agent 私有 configRef、未授权 Model Profile、子 Agent 继承管理权均拒绝。人工模式无可由模型自行兑现的审批状态。
- 并发创建、退役、重启、凭证轮换不重置持久窗口限额；退役不退还创建次数；子 Agent 不能新获委托额度。实际提交符合当前政策。
- 测试模拟 ambient key/URL：缺失/撤权 ModelProfile 拒绝且无回退调用；受控 Worker/Command 不继承哨兵密钥，允许的非敏感配置下 App/原生模块正常运行；不能启用无法验证的 profile。
- Agent 管理 Tool 通过普通 AOTUI App/Turn 获得，不存在额外 Host Source 管理 Tool；未经人类明确选择的宿主级工具不能安装为普通隔离 App。
- 首个可靠 profile 崩溃恢复通过；无旧执行器退出/隔离证明的 command/custom profile 不自动重开；不把 Worker 或干净环境当作 OS 沙箱。

本轮三个核心方向（R1 Reviewer 已认可，R2 细化仍待复审及 Owner 确认）：可信本地部署与真实能力校验；人类配置三态管理模式、V1 无审批票据；外部 Attention 可撤销的具体目标代际授权。R2 另建议干净 Host 启动优先于修改 backend、标准/敏感撤权分级、稳定 Agent 私有配置绑定与有限自主创建窗口，不冻结具体参数和实现接口。

## 10. R2 审核处置与复审门槛

R1 审核结论 APPROVE WITH CONDITIONS：无 P0，4 P1、3 P2、1 P3。Architect 接受全部核心问题。R1 SHA-256：`631c2cdea44476b0f1eccbffc11cfe9bd8b07bc8a80aea1316207a41cea9d1fd`。

| 审核项 | Architect 裁定 | R2 修改及取舍 |
| --- | --- | --- |
| P1-1 环境/特权 App | 接受，最简部署优先 | §1/§7/§9：干净 Host 环境、显式凭证与 endpoint、失效不回退；必要时最小 backend env 能力；普通领域和宿主权限分离，不开发完整沙箱。 |
| P1-2 撤权时序 | 接受 | §3.2/§6.1：gate 先于 Adapter 更新，相关 Run 必选关闭、真实释放后注销/重建/恢复；pending/unknown 如实保留。H02/H04 细化。 |
| P1-3 自主管理 | 接受 | §5.1：实时 caller 控制与管理安装绑定、禁止自修改和委托绕过、目标配置白名单、持久创建窗口限额；Memory 数据身份仍按 Agent。 |
| P1-4 上下文撤权 | 接受 | §6.2：标准撤权保留历史，敏感净化切换干净 Session，必要时暂停；不建文本溯源引擎。 |
| P2-1 Helper 授权/去重 | 接受 | §3.1/§4：物化绑定 incarnation 与 grant，禁止自动跨代继承；(callerPrincipal, requestId) 去重。 |
| P2-2 Application First | 接受 | §2/§5：普通管理 AOTUI App；Host Source 不提供管理 Tool。 |
| P2-3 来源/审批 | 接受 | §3.1/§5：更换来源卸载重装；人工经可信 CLI/API 执行，V1 无审批票据。 |
| P3-1 审计限流 | 接受 | §8：重复拒绝聚合/限流，不省略鉴权及必要控制事实。 |

复审重点：四项 P1 是否成为可实施的架构约束；是否保持简洁的可信部署边界、个人 Memory 连续性、权限实时生效以及日常卸载后的可用性。H02–H04/P01/H06 负责详细接口/事务/状态机，不在本篇冻结。当前干净启动兼容性、Provider 实际请求路径和 Runtime 环境净化仍需 D01 实测；无法满足时仅在真实缺口处扩展或拒绝启用对应 profile，不宣称现有实现已经安全。

H01 R2 原稿 SHA-256 `ee9b950d4c12b4949a16dd402d2a55defac6fa0e10544921ae38556451e97ea5` 已核实，未修改。HEAD 为 342953d6，核查时原有 34 个已跟踪未提交变更未被触碰。本轮只形成 H05 R2 设计，不修改源码、创建凭证或运行测试；阶段 1 冻结仍需 Owner 确认。
