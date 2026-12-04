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
import { createApp, defineViewType, type ToolResult } from '@aotui/sdk';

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
    function publish() {
      return app.publish(() => [Note.frame({ body: text })]);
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

`generate-aoapp` 检查入口并生成 `aoapp.json`。它从 `aotui` 读取 `app_name`、可选的 `whatItIs` 和 `whenToUse`，从包顶层读取 `version`、`description`、`main` 和 `types`。`createApp` 的配置只接受 `app_name` 和 `initialize`。工厂和包清单使用相同的 `app_name`。宿主可安装生成的 App 包，按标准入口传入 `{"args":{"text":"Reviewed"}}`（低级 Core/stdio 显式传 `viewId: "note"` 和 `args: {"text":"Reviewed"}`），在下一次成功观察中读取新正文。

## 页面、工具与 Context

`initialize(app)` 内调用一次 `app.defineViewTypes([...])`，然后用原注册的 ViewType 构建 Frame。独立安装 SDK 的组件可提供 ViewType 和 Frame。不同 App 实例可在闭包中各自持有文件服务、数据库连接或内存状态。正文传入 Markdown 原文，呈现边界负责 XML 转义。ViewType 名区分大小写，使用 ASCII 字母、数字和下划线，至少含一个字母。Tool 名使用相同字符集，可全为数字。

| 页面声明 | 创建与发布 | 调用 |
| --- | --- | --- |
| `{ name, multiplicity: 'single', id?, tools?, onClose? }` | `Type.frame({ body, name?, key? })`，使用固定公开 ID。 | 标准入口传 `{ args }`（低级入口仍显式传 `viewId`） |
| `{ name, multiplicity: 'multiple', idPrefix?, tools?, onClose? }` | `Type.frame({ key, body, name? })`，框架为新打开的页面分配 `<前缀>_<序号>`。 | 标准入口传 `{ view_id, args }` 选择接收页并隔离业务参数 |
| `{ name, id?, staticText }` | `Type.frame()`，使用固定公开 ID。 | 纯文本页面 |

固定 ID 和前缀默认取类型名。相邻成功提交里同一类型的同一个 `key` 延续原打开身份，重排页面也如此。成功省略页面后，再提交相同 `key` 会打开新实例。单页切换 `key` 时保留固定公开 ID，同时更换打开身份。常驻单页可省略 `key`。为可重命名且需要保留同一打开页的文件使用稳定的打开槽位作为 `key`。框架按原字符串精确匹配非空 `key`。需要 Agent 区分多个页面中的业务对象时，请在正文显示有意义的文件名或计划名，`name` 用作页面元数据。

需要实例依据时使用 `defineViewType<FileContext>()({...})`，在每个 Frame 中传入 JSON 对象 `context`，例如文件名、版本和可写标志。`frame()` 返回前同步复制并深冻结 Context。具名 interface 和可选字段可以直接使用。类型检查会提示 Date、函数、bigint、Map、Set 等常见非 JSON 类型，运行时检查实际值。工具和关闭的 `enabled({ context })` 以及 `execute` 使用原提交依据。无 Context 的声明使用零参数 `enabled()` 和关闭回调，Tool 回调接收 `{ input }`。业务服务留在 App 实例闭包里，执行时复核当前对象、权限和版本。

两种普通 ViewType 声明写法（有 Context 时注意中间的 `()`）：

```ts
import { defineViewType } from '@aotui/sdk';

// 无 Context：直接传配置，Frame 不提供 context。
const Panel = defineViewType({
    name: 'Panel', multiplicity: 'single',
    tools: { refresh: {
        description: 'Refresh the panel.',
        execute: () => ({ success: true }),
    } },
});
Panel.frame({ body: 'Panel' });

// 有 Context：先指定类型，再传配置，每个 Frame 提供实际 context。
type FileContext = { path: string; version: string };
const File = defineViewType<FileContext>()({
    name: 'File', multiplicity: 'multiple', idPrefix: 'file',
    tools: { inspect: {
        description: 'Inspect the selected file version.',
        execute: ({ context }) => ({ success: true, data: { version: context.version } }),
    } },
});
File.frame({ key: 'slot-1', body: 'File', context: { path: 'test.txt', version: 'v1' } });
```

Context 是 App 自有的 JSON 执行依据，不是 Tool Input Schema 或默认值。声明有 Context 的页面漏传时报告 `Supply the instance context object for this ViewType`；无 Context 页面多传时报 `This ViewType does not accept context`。不要用类型断言或默认空对象掩盖错误。

同类型页面共用 Tool Schema。标准入口把外层路由（`multiple` 的 `view_id`）与内层业务 `args` 隔离，工具收到的 `input` 是校验后的业务参数，`view_id`、`args`、`refSlots` 等名字均可作为普通业务字段声明。一个文件页关闭后，其他文件页仍可使用同一工具。用打开时的身份、冻结 Context 和业务版本区分可见目标与当前外部数据。[双文件 App](examples/files/author-plain.ts)

可关闭页面在 ViewType 中声明 `onClose` 及可选 `enabled`。回调根据被冻结的原页面依据处理关闭，并提交移除该页的完整投影。Host 折叠页面时，页面仍由 App 持有。

## 提交与资源

`app.publish(() => [Type.frame(...), ...])` 同步提交所有打开的页面。成功结果的 `result.viewId(Type, key?)` 查询该次提交，`app.readViewId(Type, key?)` 查询当前健康提交。多页必须传 `key`，单页省略时只匹配默认槽，静态页只传类型。查询未打开的合法页面返回 `undefined`。失败返回 `{ ok: false, issue, cause? }`，保留上次成功的打开身份和序号，故障期间当前查询返回 `undefined`。下一次完整成功提交可恢复。初始化完成时必须具备健康首帧。


在 App 初始化时注册一次 ViewType 的工具与关闭行为。`ref()` 和 `frame()` 固定构帧时的值，已构建的页面可以在失败后裁剪并重新提交。每次完整提交仍整体核对页面、Ref、Context 和预算，全部捕获后才运行 `enabled`。后续调用和关闭根据实际采用的观察使用原 Context。Host 的普通快照和模型呈现只使用已发布的公开投影。

一次同步 `publish()` 中，所有已登记 ViewType 新捕获的 Ref 和 Context 共用本地捕获预算，包括使用独立安装 SDK 的组件。完整提交仍检查所有页面的总量，包括已构建的 Frame。在本地检查 `PublishResult.cause` 可以定位捕获异常的原始字段。对外的诊断只提供安全的错误码、说明和位置，私有 Context 定位止于 Context 根。Runtime 采样另行接纳实际传输和快照持有，可能在本地提交成功后返回容量错误。App 可据业务需要提供导航和正文范围，Host 按最终模型请求计算 token 预算。

需要用开页或关页控制导航时，先计算下一份页面状态，提交后根据结果决定是否更改 App 自己的导航状态。外部写入成功后，即使投影提交失败，ToolResult 仍记录真实写入结果并附上投影故障。Host 在下一次成功观察中取得新投影。

`app.signal` 是真实的 `AbortSignal`，可以传给支持中止的业务 API。使用 `app.registerLifecycle({ close })` 登记实例清理。关闭回调可等待 App 已开始的保存或释放资源。登记后获取资源时，关闭需要能处理部分初始化。后台任务有值得关注的变化时，提交更新后用零参数 `app.requestAttention()` 提醒 Host。

作者可以在同一次登记中传入 `app.registerLifecycle({ close, onDiagnostic })`。工具写入后抛错时，用 `onDiagnostic` 的 `phase`、`tool` 和进程内的 `cause` 定位处理函数。工具返回非法结果时，`path` 会指出具体字段，例如 `$.result.data`。页面关停和应用清理的阶段分别为 `closeView` 和 `close`。这些详情仅交给当前 App 的订阅者。工具或关页操作的原收据仍可为 `unknown`，应用清理失败时报告 `APP_CLEANUP_FAILED`。正常的业务失败 `{ success: false, error }` 会交付给调用方。框架不会等待诊断回调返回的 Promise。

**单 App 实例同时只执行一个业务操作。** 需要在运行期间查询、交互或取消的长任务（如构建、终端命令）不要在 `execute()` 中等待整个任务结束，否则同 App 的取消工具也无法进入。由 App 确认真正启动、发布运行状态并返回启动收据，后台更新 View，值得关注时调用 `app.requestAttention()`；通过普通 Tool 提供独立取消操作。启动成功不等于任务完成，取消请求成功不等于实际停止。后台任务、并发冲突和关闭清理由 App 负责，复用上述生命周期能力。无需中途交互且必须确认完成的操作仍可 await，框架不规定固定时长。

## 声明业务参数和 Ref 值

默认使用普通 JSON Schema，可用 `as const` 保留字面类型。完整公开规则、线协议要求及跨语言向量由 `@aotui/core` 的 Schema 小节维护（`core/README.md`、`@aotui/core/schema-contract-vectors.json`、`@aotui/core/ref-conformance-vectors.json`），TypeBox 仅为 Core 私有校验实现，作者无需安装。第三方库可使用 Standard JSON Schema v1 导出 draft-2020-12。缺少公开输入类型信息时，SDK 的输入类型是 `JsonValue`。工具输入根是带 `properties` 的对象，省略 `inputSchema` 时接受空对象。根字段 `additionalProperties` 缺省为 `false`（SDK 导出并规范化为显式布尔值），显式 `true` 允许附加属性。嵌套声明与 Ref 根保持自身规则。普通字段可用 `{}` 接受有界 JSON。`ArgsOf<typeof Type.tools.operation>` 可获取实际回调的只读输入类型。

框架支持对象、数组、固定元组、`enum`、`const`、`anyOf` 和常见范围约束。Standard Schema 可放在 Tool 输入根、Ref 值或 `refParam` 值的位置，作为普通子属性时先导出 JSON Schema。Schema 声明中使用 `pattern` 关键字会报错。App 可以使用同名普通业务字段，并自行校验格式。

在同一个 `Type.frame(({ ref }) => ...)` 回调中声明 Ref 并构建正文。回调同步执行一次，返回正文和该 ViewType 所需的 `key`、`context` 等参数。`ref(id, value, { scope, schema, refType?, itemType? })` 将只读 JSON 值登记到该 Frame。`link(label)` 生成 `[标签](id)`。数组的 `link(label, index)` 必须在同一回调内调用，生成 `[标签](id[index])`。一项 Ref 可生成多个标记，也可省略标记。同步辅助函数可用 SDK 导出的 `FrameRef` 类型接收 `ref`。

每项 Ref 都声明完整值的 Schema，使用 `type`、`enum`、`const` 或带明确备选形状的 `anyOf`。`ref()` 返回前捕获 Schema 和冻结后的值，数组下标使用这份值。Core 提交时核对 Schema 和实际值。同一 Frame 内重复 ID 会报错，回调结束后登记函数失效。Ref 的 scope 为 `private`（发布页）、`protected`（同一 App 实例）或 `public`（可跨 App）。实际可用范围取决于原观察、采用时的选择及接收者授权。

```ts
import { defineViewType } from '@aotui/sdk';

const PersonSchema = {
  type: 'object', properties: { email: { type: 'string' } }, required: ['email'],
} as const;
const PeopleSchema = { type: 'array', items: PersonSchema } as const;
const Contacts = defineViewType({ name: 'Contacts', id: 'list', multiplicity: 'single' });
Contacts.frame(({ ref }) => {
  const people = ref('people', [{ email: 'reader@example.test' }], {
    scope: 'public', schema: PeopleSchema, refType: 'Contacts', itemType: 'Person',
  });
  return { body: `${people.link('联系人')}\n${people.link('第一项', 0)}` };
});
```

若 App ID 为 `contacts`，地址 `contacts.list.people` 选中整个数组，`contacts.list.people[0]` 选中首个元素，后接 `.email` 可选中邮箱字符串。`refParam('Contacts', PeopleSchema)` 要求实际已发布的 `Contacts` 根值。`refParam('Person', PersonSchema)` 可选实际标记为 `Person` 的数组元素。根名义与元素名义分别由 `refType` 和 `itemType` 声明。

Native Tool 用 `"$ref.contacts.list.people[0]"` 表达引用，Console 用 `ref("contacts.list.people[0]")`。Native 的顶层参数或直接数组元素如果要传以一个或多个 `$` 紧跟 `ref.` 开头的字面量，再加一个 `$`，例如用 `$$ref.x` 传入 `$ref.x`。用 `["display.name"]` 选择含点号的对象键，用 `[0]` 选择数组元素。[SDK 声明](dist/index.d.ts)
