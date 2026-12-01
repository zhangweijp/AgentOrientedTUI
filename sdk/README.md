# @aotui/sdk

用 TypeScript 为 Agent 编写 AOTUI App。App 管理业务状态，View 呈现可见状态，Tool 发起真实操作并返回结果。一次提交交付 App 当前打开的全部页面、Ref 与工具绑定。

## 构建第一个 App

在 Node ESM 项目中初始化作者环境。下面的例子只使用普通 JSON Schema。

```sh
npm init -y
npm pkg set name=aotui-notes type=module aotui.app_name=notes
npm install --save-dev --save-exact typescript@7.0.2
```

验证待发版本时，令 `aotui_sdk_tar` 和 `aotui_core_tar` 指向同批 SDK 和 Core 制品。App 的 `package.json` 记录 SDK 依赖版本，接收方需要能安装同批依赖。正式发布后可从 npm registry 安装对应版本。

```sh
npm install --no-save --package-lock=false "$aotui_sdk_tar" "$aotui_core_tar"
npm pkg set "dependencies.@aotui/sdk=$(node -p "require('./node_modules/@aotui/sdk/package.json').version")"
```

## 声明页面与工具

将代码存为 `src/app.ts`。便笺内容由当前 App 实例持有。编辑工具通过闭包访问它，页面类型和工具定义一次注册。

```ts
import { createApp, createView, defineViewType, type ToolResult } from '@aotui/sdk';

export default createApp({
  app_name: 'notes',
  initialize(app) {
    let text = 'Draft';
    const Note = defineViewType({
      name: 'Note', id: 'note', multiplicity: 'single',
      tools: {
        edit: {
          description: 'Replace the note, then read the current page.',
          inputSchema: {
            type: 'object', properties: { text: { type: 'string' } }, required: ['text'],
          },
          execute({ input }): ToolResult {
            text = input.text;
            const result = publish();
            return result.ok ? { success: true }
              : { success: true, data: { projection: 'failed', issue: result.issue.code } };
          },
        },
      },
    });
    app.defineViewTypes([Note]);
    const page = createView(Note);
    function publish() {
      return app.publish(() => [page.frame({ body: text })]);
    }
    const first = publish();
    if (!first.ok) throw first.cause ?? new Error(first.issue.message);
  },
});
```

将下方配置存为 `tsconfig.json`。`AbortSignal` 来自 SDK 的作者上下文，此配置使用标准类型库声明它。已有 Node 类型的项目可以使用自己的 Node 类型配置。

```json
{
  "compilerOptions": {
    "target": "ES2022", "module": "NodeNext", "lib": ["ES2022", "DOM"], "types": [],
    "strict": true, "exactOptionalPropertyTypes": true, "skipLibCheck": false,
    "declaration": true, "rootDir": "src", "outDir": "dist"
  },
  "files": ["src/app.ts"]
}
```

```sh
npm exec -- tsc -p tsconfig.json
npm pkg set main=./dist/app.js types=./dist/app.d.ts 'files[0]=dist' 'files[1]=aoapp.json'
npm exec -- generate-aoapp .
npm pack
```

`generate-aoapp` 检查入口并生成 `aoapp.json`。它从 `aotui` 读取 `app_name`、可选的 `whatItIs` 和 `whenToUse`，从包顶层读取 `version`、`description`、`main` 和 `types`。工厂和包清单使用相同的 `app_name`。宿主可安装生成的 App 包，用 `edit` 传入 `{"text":"Reviewed"}`，在下一次成功观察中读取新正文。

## 页面、工具与 Context

`initialize(app)` 内调用一次 `app.defineViewTypes([...])`，然后开始提交。不同 App 实例可分别闭包持有文件服务、数据库连接或内存状态。Handle 由 `createView(type)` 创建，拿同一 Handle 发布更新，用新 Handle 表达重新打开。正文直接传入 Markdown 原文，呈现边界统一包装并转义 XML，保留 Markdown 字面量。工具与 Ref 使用原业务值。类型名区分大小写，使用 ASCII 字母、数字、下划线，至少含一个字母。

| 页面声明 | 创建与发布 | 调用 |
| --- | --- | --- |
| `{ name, multiplicity: 'single', id?, tools?, onClose? }` | `createView(type)`。公开 ID 取声明的 `id` 或类型名。重开沿用公开 ID，旧调用仍属于原来的打开实例。 | 传业务参数 |
| `{ name, multiplicity: 'multiple', tools?, onClose? }` | `createView(type, { idPrefix })`，前缀可省略。框架分配不复用的 ID。 | 选择接收页面的 `view_id` 并传业务参数 |
| `{ name, id?, staticText }` | `createView(type)` 后调用 `handle.frame()`。适合内容固定的说明页。 | 纯文本页面 |

没有 Ref 的普通页面用 `handle.frame({ body, name? })`。需要实例依据时使用 `defineViewType<FileContext>()({...})`，并在该类型的每个 Frame 中传入 `context`，例如文件名、版本和可写标志。Core 同步复制并深冻结 JSON Context。`enabled(context)`、`execute({ input, context })`、`onClose.execute({ context })` 使用同次提交的冻结数据。普通 direct 声明的 `enabled()` 是零参数函数。业务服务留在 App 实例闭包里，执行时复核当前对象、权限和版本。

两种普通 ViewType 声明写法（有 Context 时注意中间的 `()`）：

```ts
import { createView, defineViewType } from '@aotui/sdk';

// 无 Context：直接传配置，Frame 不提供 context。
const Panel = defineViewType({
    name: 'Panel', multiplicity: 'single',
    tools: { refresh: {
        description: 'Refresh the panel.',
        execute: () => ({ success: true }),
    } },
});
const panel = createView(Panel);
panel.frame({ body: 'Panel' });

// 有 Context：先指定类型，再传配置，每个 Frame 提供实际 context。
type FileContext = { path: string; version: string };
const File = defineViewType<FileContext>()({
    name: 'File', multiplicity: 'multiple',
    tools: { inspect: {
        description: 'Inspect the selected file version.',
        execute: ({ context }) => ({ success: true, data: { version: context.version } }),
    } },
});
const file = createView(File);
file.frame({ body: 'File', context: { path: 'test.txt', version: 'v1' } });
```

Context 是 App 自有的 JSON 执行依据，不是 Tool Input Schema 或默认值。声明有 Context 的页面漏传时报告 `Supply the instance context object for this ViewType`；无 Context 页面多传时报 `This ViewType does not accept context`。不要用类型断言或默认空对象掩盖错误。

同类型页面共用 Tool Schema。多页调用时，框架把 `view_id` 解析为接收页面，工具收到的 `input` 是校验后的业务参数。一个文件页关闭后，其他文件页仍可使用同一工具。用打开时的身份、冻结 Context 和业务版本区分可见目标与当前外部数据。[双文件 App](examples/files/author-plain.ts)

可关闭页面在 ViewType 中声明 `onClose` 及可选 `enabled`。回调根据被冻结的原页面依据处理关闭，并提交移除该页的完整投影。Host 折叠页面时，页面仍由 App 持有。

## 提交与资源

`app.publish(() => [handle.frame(...), ...])` 同步构建并提交完整投影。成功时可用返回的 `viewId(handle)` 读取本次提交的路由 ID，`app.readViewId(handle)` 查询当前健康提交。失败返回 `{ ok: false, issue, cause? }`。构建或校验失败会使投影不可正常观察，下一次完整成功提交可恢复。首次提交失败应让初始化失败。

在 App 初始化时注册一次 ViewType 的工具与关闭行为。每次发布捕获并冻结 Ref 值和页面 Context。后续调用和关闭根据实际采用的观察使用原 Context；业务服务可通过闭包读取当前状态。Host 的普通快照和模型呈现只使用已发布的公开投影。

本地发布检查实际 JSON 捕获所需的资源，`PublishResult` 报告本地失败。Runtime 采样另行接纳实际传输和快照持有，可能在本地提交成功后返回容量错误。App 可据业务需要提供导航和正文范围，Host 按最终模型请求计算 token 预算。

需要用开页或关页控制导航时，先计算下一份页面状态，提交后根据结果决定是否更改 App 自己的导航状态。外部写入成功后，即使投影提交失败，ToolResult 仍记录真实写入结果并附上投影故障。Host 在下一次成功观察中取得新投影。

`app.signal` 是真实的 `AbortSignal`，可以传给支持中止的业务 API。使用 `app.registerLifecycle({ close })` 登记实例清理。关闭回调可等待 App 已开始的保存或释放资源。登记后获取资源时，关闭需要能处理部分初始化。后台任务有值得关注的变化时，提交更新后用零参数 `app.requestAttention()` 提醒 Host。

**单 App 实例同时只执行一个业务操作。** 需要在运行期间查询、交互或取消的长任务（如构建、终端命令）不要在 `execute()` 中等待整个任务结束，否则同 App 的取消工具也无法进入。由 App 确认真正启动、发布运行状态并返回启动收据，后台更新 View，值得关注时调用 `app.requestAttention()`；通过普通 Tool 提供独立取消操作。启动成功不等于任务完成，取消请求成功不等于实际停止。后台任务、并发冲突和关闭清理由 App 负责，复用上述生命周期能力。无需中途交互且必须确认完成的操作仍可 await，框架不规定固定时长。

## 声明业务参数和 Ref 值

默认使用普通 JSON Schema（TypeScript 中可用 `as const` 保留字面类型）声明工具参数与 Ref 值。也接受可导出 draft-2020-12 的 Standard JSON Schema v1；现有 TypeBox 作者用法继续受支持，但新 App 和示例优先普通 JSON Schema，无须为此安装 TypeBox。工具输入根是带有 `properties` 的对象，省略 `inputSchema` 时接受空对象。工具根上的 `additionalProperties` 缺省为 `false`，显式 `true` 允许附加属性。嵌套声明保持自身规则。`{}` 可用于接受有界 JSON 的普通字段。缺省可选键保持缺席。Core 处理实际导出的业务 Schema，自定义业务规则由 App 执行。

框架支持对象、数组、固定元组、`enum`、`const`、`anyOf` 和常见范围约束。Standard Schema 可放在 Tool 输入根、Ref 值或 `refParam` 值的位置，作为普通子属性时先导出 JSON Schema。Schema 声明中使用 `pattern` 关键字会报错。App 可以使用同名普通业务字段，并自行校验格式。

在同一个 `handle.frame(({ ref }) => ...)` 回调中声明 Ref 并构建正文。回调同步执行一次，返回 `body`、可选的 `name`，以及 ViewType 要求的 `context`。`ref(id, value, { scope, schema, refType?, itemType? })` 把只读 JSON 值登记到该 Frame。`link(label)` 生成 `[标签](id)`。数组的 `link(label, index)` 必须在同一回调内调用，生成 `[标签](id[index])`。一项 Ref 只声明一次，可以生成多个标记，也可以省略标记。复杂页面可把 `ref` 传给同步辅助函数，参数类型用 SDK 导出的 `FrameRef`。

每项 Ref 都声明完整值的 Schema，使用 `type`、`enum`、`const` 或带明确备选形状的 `anyOf`。在回调内登记时捕获 Schema，Core 提交时复制、校验并冻结实际值。同一 Frame 内重复 ID 会报错，回调结束后登记函数失效。Ref 的 scope 为 `private`（发布页）、`protected`（同一 App 实例）或 `public`（可跨 App）。实际可用范围取决于原观察、采用时的选择及接收者授权。

```ts
import { createView, defineViewType } from '@aotui/sdk';

const PersonSchema = {
  type: 'object', properties: { email: { type: 'string' } }, required: ['email'],
} as const;
const PeopleSchema = { type: 'array', items: PersonSchema } as const;
const Contacts = defineViewType({ name: 'Contacts', id: 'list', multiplicity: 'single' });
const page = createView(Contacts);
page.frame(({ ref }) => {
  const people = ref('people', [{ email: 'reader@example.test' }], {
    scope: 'public', schema: PeopleSchema, refType: 'Contacts', itemType: 'Person',
  });
  return { body: `${people.link('联系人')}\n${people.link('第一项', 0)}` };
});
```

若 App ID 为 `contacts`，该页的地址 `$ref.contacts.list.people` 选中整个数组，`$ref.contacts.list.people[0]` 选中首个元素，后接 `.email` 可选中邮箱字符串。`refParam('Contacts', PeopleSchema)` 要求实际已发布的 `Contacts` 根值。`refParam('Person', PersonSchema)` 可选实际标记为 `Person` 的数组元素。根名义与元素名义分别由 `refType` 和 `itemType` 声明。

普通字段接收兼容字面值或获准的 Ref 路径。在具名参数的最外层或直接数组元素位置，以一个或多个 `$` 紧跟 `ref.` 开头的字面值需要再加一个 `$`，例如用 `$$ref.x` 传入字面量 `$ref.x`。用 `["display.name"]` 选择含点号的对象键，用 `[0]` 选择数组元素。[SDK 声明](dist/index.d.ts)
