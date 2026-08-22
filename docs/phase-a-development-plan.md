# CrochetGen Phase A 详细开发计划

> 对应 PRD：CrochetGen PRD v2.0.0，Phase A“创意项目与版本底座”  
> 计划状态：Ready for Development  
> 编制日期：2026-08-22  
> 建议周期：2026-08-24 至 2026-09-04，共 2 个一周迭代  
> 估算口径：单人开发配合 AI 编码；Story Point 为相对复杂度，不等同于固定工时

## 1. Phase A 目标

在不接入真实付费 LLM、图像或 3D 服务的前提下，建立 v2 后续开发依赖的项目、数据、版本、API 和界面底座。

Phase A 完成后，用户应能够：

1. 从“创意开始”创建一个创意项目。
2. 在项目内输入一句或多轮创意描述。
3. 通过可替换的本地假 AI 提供商得到结构化设计建议。
4. 在界面中编辑尺寸、风格、姿态、颜色和部件。
5. 明确确认一版设计规格。
6. 查看历史设计修订，并知道当前项目处于哪个阶段。
7. 刷新浏览器或重启服务后继续项目。

Phase A 的工程成果必须让 Phase B 可以直接接入真实 LLM、概念图和 3D 提供商，而不需要重写业务数据模型或界面主流程。

## 2. 默认假设与决策

以下作为开工默认值；除非后续明确修改，不作为阻断问题：

| 议题 | Phase A 默认决策 |
|---|---|
| 使用者 | 单机单用户、自用研究，无登录 |
| 存储 | 延续 `.tmp/web-data` 文件存储，新增仓储模块隔离路径和读写 |
| API | 延续当前 Node.js 原生 HTTP 服务和 REST 风格 |
| 前端 | 延续原生 HTML/CSS/ES Module，不引入框架和构建步骤 |
| 校验 | 维护版本化 JSON Schema 文件，同时实现无第三方依赖的服务端严格校验器 |
| AI | Phase A 使用确定性 `FakeCreativeProvider`；真实提供商进入 Phase B |
| 语言 | 中文界面和中文 AI 建议；内部枚举使用稳定英文值 |
| 单位 | 内部只存毫米；展示层后续可以增加单位切换 |
| 版本策略 | 每次保存设计产生不可变修订；确认是独立动作，不覆盖草稿 |
| 并发 | 使用 `baseRevision` 做乐观并发控制，冲突返回 HTTP 409 |
| 现有能力 | 原模型上传、图解、多部件项目、装配和 PDF 流程保持可用 |

## 3. Phase A 范围

### 3.1 必须交付

- `CreativeProject`、`ConversationThread`、`DesignSpec`、`PartSpec` 数据契约。
- 创意项目文件仓储、原子写入和重启恢复。
- 创意项目创建、列表、读取、消息、设计修订和确认 API。
- 可替换 AI Provider 接口及确定性假实现。
- 创意、设计、部件三个工作区。
- 结构化设计表单和部件编辑器。
- 用户确认门、版本历史和最小失效传播状态。
- 单元、HTTP 集成、静态 UI、浏览器和烟测覆盖。
- Phase A 数据和 API 技术文档。

### 3.2 明确不在本阶段

- 真实 GPT、Claude、Gemini 或其他 LLM API。
- 概念图生成、参考图管理和多视图。
- Tripo、Meshy、Hunyuan3D 或其他 3D 服务。
- GLB/GLTF/FBX 转换和模型标准化。
- AI 自动生成部件拆分方案。
- BOM 计算和实物耗线校准。
- 用户认证、多租户、云对象存储和数据库迁移。
- 修改现有 CrochetPARADE Remesher 算法。

## 4. 交付架构

```text
web/index.html
   ├── 创意项目入口
   ├── 创意工作区
   ├── 设计规格工作区
   └── 部件工作区
          │
          ▼
web/creative-workspace.js
          │
          ▼
src/web-server.mjs 路由边界
          │
          ├── src/creative-project-service.mjs
          ├── src/creative-project-store.mjs
          ├── src/design-spec.mjs
          └── src/creative-provider.mjs
                    └── FakeCreativeProvider
          │
          ▼
.tmp/web-data/creative-projects/<uuid>/
   ├── project.json
   ├── conversations/<thread-id>.json
   └── design-revisions/<revision>.json
```

### 4.1 模块责任

| 模块 | 责任 | 不负责 |
|---|---|---|
| `design-spec.mjs` | 输入归一化、字段约束、Schema 语义校验 | 文件 IO、HTTP、AI 请求 |
| `creative-project-store.mjs` | 路径安全、原子持久化、列表和读取 | 业务状态机、用户文案 |
| `creative-project-service.mjs` | 项目状态、修订、确认、并发和失效传播 | HTTP 解析、页面渲染 |
| `creative-provider.mjs` | Provider 契约、超时、结果标准化、假实现 | 项目持久化、用户确认 |
| `web-server.mjs` | HTTP 路由、状态码、请求体限制 | 具体业务规则 |
| `creative-workspace.js` | 创意、设计、部件 UI 状态与 API 调用 | 几何生成、BOM 计算 |

## 5. 数据契约

### 5.1 CreativeProject

```json
{
  "schemaVersion": "2.0.0",
  "id": "uuid",
  "name": "坐姿小狐狸",
  "status": "designing",
  "activeWorkspace": "creative",
  "activeDesignRevision": 2,
  "confirmedDesignRevision": null,
  "downstreamState": {
    "concept": "not-started",
    "partPlan": "not-started",
    "models": "not-started",
    "patterns": "not-started",
    "assembly": "not-started",
    "bom": "not-started"
  },
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```

### 5.2 DesignSpec

Phase A 最小字段：

- `schemaVersion`
- `projectId`
- `revision`
- `name`
- `promptSummary`
- `targetDimensionsMm.height/width/depth`
- `style[]`
- `pose`
- `difficulty`
- `palette[]`
- `parts[]`
- `accessories[]`
- `fieldSources`
- `status`
- `createdAt`
- `confirmedAt`

字段规则：

- 尺寸必须为有限数值，单项范围 10 至 2,000 mm。
- 项目目标高度必填；宽度和深度允许草稿阶段为空，确认时必须完整。
- `style` 最多 12 项，每项 1 至 40 个字符。
- 调色板最多 24 色；ID 在项目内唯一；颜色值使用 `#RRGGBB`。
- 部件 1 至 24 种；部件 ID、名称唯一；数量 1 至 20。
- 可钩织部件必须有尺寸、主轴、起针端和调色板引用。
- 对称重复部件只定义一次，通过 `quantity` 表示。
- `fieldSources` 只允许 `user-entered`、`ai-suggested`、`user-confirmed`。

### 5.3 状态机

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> designing: 首条创意消息
    designing --> design_ready: 保存完整设计规格
    design_ready --> design_confirmed: 用户确认
    design_confirmed --> designing: 基于已确认版本创建新草稿
    designing --> archived: 用户归档
    design_confirmed --> archived: 用户归档
```

约束：

- `design_confirmed` 只能指向一个不可变的设计修订。
- 编辑已确认设计时必须创建新草稿，旧确认版本继续有效。
- Phase A 不自动删除任何下游数据，只更新 `downstreamState`。
- 任何非法状态转换返回 409，不静默修正。

## 6. API 详细契约

### 6.1 项目 API

| 方法 | 路径 | 成功状态 | 说明 |
|---|---|---:|---|
| POST | `/api/creative-projects` | 201 | 创建项目 |
| GET | `/api/creative-projects` | 200 | 按更新时间倒序列出项目 |
| GET | `/api/creative-projects/:id` | 200 | 返回项目、活动设计和摘要 |
| PATCH | `/api/creative-projects/:id` | 200 | 修改名称或当前工作区 |
| POST | `/api/creative-projects/:id/archive` | 200 | 归档项目，不物理删除 |

创建请求：

```json
{
  "name": "坐姿小狐狸",
  "initialIdea": "做一只 22cm 高、大头短肢的坐姿小狐狸"
}
```

### 6.2 对话 API

| 方法 | 路径 | 成功状态 | 说明 |
|---|---|---:|---|
| GET | `/api/creative-projects/:id/messages` | 200 | 获取当前线程消息 |
| POST | `/api/creative-projects/:id/messages` | 201 | 保存用户消息并获取结构化建议 |

消息请求：

```json
{
  "content": "高度改成 24cm，耳朵短一点",
  "baseDesignRevision": 1,
  "requestId": "client-generated-id"
}
```

规则：

- `content` 为 1 至 5,000 字符。
- `requestId` 在同一项目内幂等。
- Provider 失败时保存用户消息和失败状态，但不创建设计修订。
- Provider 返回建议必须先通过设计校验，再创建 `ai-suggested` 修订。

### 6.3 设计修订 API

| 方法 | 路径 | 成功状态 | 说明 |
|---|---|---:|---|
| GET | `/api/creative-projects/:id/design-revisions` | 200 | 列出修订摘要 |
| GET | `/api/creative-projects/:id/design-revisions/:revision` | 200 | 读取完整修订 |
| PUT | `/api/creative-projects/:id/design-spec` | 201 | 基于当前修订创建新修订 |
| POST | `/api/creative-projects/:id/design-revisions/:revision/confirm` | 200 | 确认指定完整修订 |

保存请求必须包含 `baseRevision`。当服务端活动修订与请求不一致时返回：

```json
{
  "code": "DESIGN_REVISION_CONFLICT",
  "message": "设计已在其他页面更新，请刷新后比较两个版本。",
  "currentRevision": 4
}
```

### 6.4 统一错误格式

```json
{
  "code": "STABLE_ERROR_CODE",
  "message": "面向用户的中文说明",
  "fieldErrors": [
    { "path": "parts[0].quantity", "message": "数量必须为 1 至 20" }
  ],
  "requestId": "server-request-id"
}
```

Phase A 至少定义：

- `INVALID_JSON`
- `REQUEST_TOO_LARGE`
- `CREATIVE_PROJECT_NOT_FOUND`
- `DESIGN_SPEC_INVALID`
- `DESIGN_SPEC_INCOMPLETE`
- `DESIGN_REVISION_CONFLICT`
- `INVALID_STATE_TRANSITION`
- `CREATIVE_PROVIDER_FAILED`
- `CREATIVE_PROVIDER_TIMEOUT`
- `DUPLICATE_REQUEST`

## 7. Backlog 总览

| ID | 优先级 | 任务 | 估算 | 主要依赖 | 建议迭代 |
|---|---|---|---:|---|---|
| A-01 | P0 | 数据契约、Schema 与架构决策 | 3 SP | 无 | A1 |
| A-02 | P0 | 创意项目文件仓储与原子版本存储 | 5 SP | A-01 | A1 |
| A-03 | P0 | 创意项目、消息和设计修订 API | 5 SP | A-01、A-02 | A1 |
| A-04 | P0 | Creative Provider 契约与确定性假实现 | 3 SP | A-01 | A1 |
| A-05 | P0 | 对话编排、校验和失败恢复 | 5 SP | A-03、A-04 | A1/A2 |
| A-06 | P0 | 创意项目入口、工作区导航和恢复 | 3 SP | A-03 | A2 |
| A-07 | P0 | 创意对话界面 | 3 SP | A-05、A-06 | A2 |
| A-08 | P0 | 结构化设计规格编辑与确认 | 5 SP | A-03、A-06 | A2 |
| A-09 | P0 | 部件与颜色编辑器 | 3 SP | A-08 | A2 |
| A-10 | P0 | 修订历史、可信状态与失效传播 UI | 3 SP | A-03、A-08 | A2 |
| A-11 | P0 | 端到端测试、浏览器验收、烟测和文档 | 5 SP | A-01 至 A-10 | A2 |
| A-12 | P1 | 设计版本字段级差异查看 | 3 SP | A-10 | Stretch |

P0 总量：43 SP。建议每周名义容量 26 SP，承诺不超过 22 SP，保留约 15% 至 20% 缓冲。A-12 仅在全部 P0 验收通过后进入。

## 8. 详细开发任务

### A-01 数据契约、Schema 与架构决策

**目标**：冻结 Phase A 的稳定数据边界，避免后续 UI、API 和真实 AI 接入各自定义字段。

**预计改动**：

- 新增 `schemas/design-spec-v2.schema.json`。
- 新增 `src/design-spec.mjs`。
- 新增 `docs/adr/001-creative-project-storage-and-revisions.md`。
- 新增 `tests/design-spec.test.mjs`。

**开发子任务**：

1. 定义 `CreativeProject`、`DesignSpec`、`PartSpec` 和公共枚举。
2. 定义草稿校验和确认校验两个级别。
3. 实现字符串、数字、数组、唯一 ID、调色板引用和部件引用校验。
4. 实现输入归一化，只清理首尾空白，不改写用户语义。
5. 确定文件目录、原子写入、修订号和并发策略并记录 ADR。
6. 固定 Schema 版本与未来迁移入口。

**验收标准**：

- 合法最小草稿和合法完整设计均通过。
- 缺失确认必填字段时返回所有字段错误，而不是只返回第一个。
- `NaN`、无穷大、负尺寸、重复 ID、非法颜色和悬空颜色引用均被拒绝。
- 校验错误包含稳定路径和中文说明。
- 同一合法输入重复归一化结果完全一致。

**测试要求**：

- 至少 1 个完整狐狸样例和 20 个边界/非法样例。
- 100% 覆盖所有枚举值和确认门必填规则。
- 测试不访问网络或真实文件仓储。

**完成提交建议**：`feat: define creative project schemas`

### A-02 创意项目文件仓储与原子版本存储

**目标**：提供可恢复、不可串项目、不会部分写入的文件存储层。

**预计改动**：

- 新增 `src/creative-project-store.mjs`。
- 新增 `tests/creative-project-store.test.mjs`。

**开发子任务**：

1. 创建和读取项目元数据。
2. 按更新时间倒序列出项目并过滤损坏记录。
3. 追加对话消息，使用不可猜测线程 ID。
4. 写入和读取不可变设计修订。
5. 使用同目录临时文件加 rename 原子发布。
6. 对所有 UUID、修订号和子路径做白名单校验。
7. 服务重启后从磁盘恢复，不依赖内存 Map。
8. 对损坏 JSON 返回可诊断错误，不覆盖原文件。

**验收标准**：

- 两个项目的消息和修订不会交叉读取。
- 重复写同一修订号被拒绝。
- 模拟写入中断后，旧版本仍可读取且不会出现半截 JSON。
- `../`、编码路径穿越、符号链接逃逸和非法 UUID 被拒绝。
- 100 个项目列表结果稳定按 `updatedAt` 倒序。

**测试要求**：

- 每个测试使用独立临时目录。
- 覆盖重启恢复、损坏文件、并发写入和路径攻击。
- 测试结束不在仓库留下数据文件。

**完成提交建议**：`feat: persist versioned creative projects`

### A-03 创意项目、消息和设计修订 API

**目标**：通过明确 HTTP 契约开放 Phase A 数据能力，同时避免继续把业务逻辑堆入 `web-server.mjs`。

**预计改动**：

- 新增 `src/creative-project-service.mjs`。
- 在 `src/web-server.mjs` 增加薄路由。
- 新增 `tests/creative-project-api.test.mjs`。

**开发子任务**：

1. 实现第 6 节列出的项目、消息和修订端点。
2. 提取统一 JSON 请求体解析、大小限制和错误响应辅助函数。
3. 使用 `baseRevision` 实现乐观并发控制。
4. 实现设计确认状态机和确认时间。
5. 实现归档，不做物理删除。
6. 项目聚合接口返回活动设计、确认设计和修订摘要，不返回重复完整历史。
7. 为所有响应保持 `no-store`、CSP 和现有安全响应头。

**验收标准**：

- 创建、列表、读取、编辑、确认、归档均返回约定状态码。
- 不存在资源返回 404；非法输入返回 400/422；修订冲突和非法转换返回 409。
- 超出请求大小在解析完整正文前终止。
- 两个并发更新中只有基于当前修订的请求成功。
- 服务重启后 API 返回的数据与重启前一致。
- 现有 `/api/jobs`、`/api/projects` 和 trial profile 测试不退化。

**测试要求**：

- HTTP happy path 至少覆盖完整创建到确认流程。
- 覆盖错误状态、内容类型、超大正文和重复请求。
- 将当前 `web-server.test.mjs` 中与创意项目无关的测试保持通过。

**完成提交建议**：`feat: expose creative project APIs`

### A-04 Creative Provider 契约与确定性假实现

**目标**：让 Phase B 可以替换为真实 LLM，而不改变业务服务和前端 API。

**预计改动**：

- 新增 `src/creative-provider.mjs`。
- 新增 `tests/creative-provider.test.mjs`。
- 新增 `tests/fixtures/creative-provider/*.json`。

**Provider 契约**：

```js
provider.suggestDesign({
  project,
  messages,
  currentDesign,
  locale,
  requestId,
  signal
})
```

返回内容必须包含：

- `provider`
- `model`
- `promptVersion`
- `suggestion`
- `missingInformation[]`
- `usage`，Phase A 可以为 `null`

**开发子任务**：

1. 定义 Provider 接口、标准成功值和标准错误。
2. 实现 `FakeCreativeProvider`，对固定输入产生确定性狐狸/兔子/通用样例。
3. 支持超时和 AbortSignal。
4. 故意提供无效输出 fixture，验证业务层会拒绝。
5. 明确 Provider 只返回建议，不直接写项目。

**验收标准**：

- 同一输入和 fixture 版本产生相同建议。
- 超时映射为 `CREATIVE_PROVIDER_TIMEOUT`。
- 提供商异常不暴露堆栈、环境变量或内部路径。
- 无效建议可以由调用方识别，不能伪装成合法设计。
- 测试和本地开发完全不访问公网。

**完成提交建议**：`feat: add creative provider contract`

### A-05 对话编排、校验和失败恢复

**目标**：把用户消息、Provider 建议、Schema 校验和新修订写入组成一个 fail-closed 工作流。

**预计改动**：

- 扩展 `src/creative-project-service.mjs`。
- 扩展 `tests/creative-project-api.test.mjs`。

**开发子任务**：

1. 先持久化用户消息，再调用 Provider。
2. 将 Provider 原始响应保存在内部诊断字段，公开响应只返回安全摘要。
3. 对建议执行归一化和草稿级校验。
4. 合法建议创建新修订，并给建议字段标记 `ai-suggested`。
5. 无效建议保留失败消息，不创建修订。
6. 使用 `requestId` 防止页面重试产生重复消息或重复修订。
7. 返回最多 3 个关键缺失信息问题。

**验收标准**：

- 成功消息形成 `user → assistant → designRevision` 的可追溯关系。
- Provider 失败、超时和非法响应都不改变活动设计修订。
- 用户消息在 Provider 失败后仍可恢复并重新提交。
- 同一 `requestId` 重试返回第一次结果，不产生重复数据。
- 用户在旧页面提交时得到冲突提示，不覆盖新修订。

**测试要求**：

- 覆盖成功、超时、异常、非法 Schema、幂等和修订冲突。
- 验证自由文本中的 HTML、脚本和路径字符只作为文本存储。

**完成提交建议**：`feat: orchestrate creative design suggestions`

### A-06 创意项目入口、工作区导航和恢复

**目标**：在现有页面中建立 v2 工作区入口，同时保持当前模型到图解流程可访问。

**预计改动**：

- 修改 `web/index.html`、`web/app.css`、`web/app.js`。
- 新增 `web/creative-workspace.js`。
- 更新 `src/web-server.mjs` 静态资源白名单。

**开发子任务**：

1. 顶部导航新增创意、设计、部件三个入口。
2. 新增“从创意开始”和“导入已有模型”双入口。
3. 新增创意项目列表、空状态和新建表单。
4. 用 `crochetgen.activeCreativeProjectId` 恢复最近项目。
5. 项目状态条显示名称、保存状态、设计修订和下一步。
6. 将创意功能隔离到新 ES Module，避免继续扩大主 `app.js`。

**验收标准**：

- 用户可以创建项目并进入创意工作区。
- 刷新页面后恢复同一项目和最近工作区。
- 无项目、加载中、加载失败和已归档状态都有明确界面。
- 原有上传、图解、多部件和历史导航不失效。
- 390px 宽度无横向溢出，键盘焦点顺序符合视觉顺序。

**完成提交建议**：`feat: add creative project workspace shell`

### A-07 创意对话界面

**目标**：提供类似智能体但受项目约束的最小对话体验。

**预计改动**：

- 修改 `web/creative-workspace.js`、`web/index.html`、`web/app.css`。

**开发子任务**：

1. 展示用户、助手和失败消息。
2. 提供多行输入、发送按钮和字符计数。
3. 发送期间禁用重复提交，但允许浏览其他工作区。
4. 显示 Provider 名称为“本地研究模拟器”，避免用户误认真实 AI。
5. 显示最多 3 个缺失信息问题，可点击带入输入框。
6. 失败时提供重试且复用相同 `requestId`。
7. 所有消息使用 `textContent` 渲染。

**验收标准**：

- 从创建项目到得到第一版结构化建议不超过 3 次操作。
- Enter 发送、Shift+Enter 换行；发送行为有可访问名称。
- 空消息和超长消息在客户端及服务端均被拒绝。
- 网络失败、超时、非法建议和修订冲突显示不同恢复建议。
- 页面刷新后消息顺序和失败状态保持一致。

**完成提交建议**：`feat: add creative design conversation`

### A-08 结构化设计规格编辑与确认

**目标**：让用户直接控制设计意图，使对话不成为唯一编辑入口。

**预计改动**：

- 修改 `web/creative-workspace.js`、`web/index.html`、`web/app.css`。

**开发子任务**：

1. 展示项目名称、提示摘要、总尺寸、风格、姿态和难度字段。
2. 展示字段来源：用户输入、AI 建议、用户确认。
3. 实现保存草稿和确认设计两个明确动作。
4. 客户端显示字段级错误，并将焦点移动到第一个错误。
5. 确认前展示摘要和将被锁定的修订号。
6. 编辑已确认版本时创建新草稿并说明旧版本仍保留。

**验收标准**：

- 用户无需回到对话即可修改所有 Phase A 设计字段。
- 保存草稿允许部分字段缺失；确认必须通过完整校验。
- 保存成功后显示确切修订号和保存时间。
- 服务器冲突时不丢失本地编辑内容，并提供刷新比较入口。
- 未确认和已确认状态不能只靠颜色区分。

**完成提交建议**：`feat: edit and confirm design specifications`

### A-09 部件与颜色编辑器

**目标**：在 Phase A 手工建立后续自动拆件和 3D 生成依赖的部件数据。

**预计改动**：

- 修改 `web/creative-workspace.js`、`web/index.html`、`web/app.css`。

**开发子任务**：

1. 新增、重命名、复制和删除部件。
2. 编辑数量、长宽高、主轴、起针端、主色和 construction 类型。
3. 管理项目调色板和 `#RRGGBB` 颜色。
4. 对称部件通过数量和可选对称标签表达，不复制模型记录。
5. 实时检查重复名称、重复 ID、颜色悬空和部件上限。
6. 提供常用部件模板：头、身体、手臂、腿、耳朵、尾巴。

**验收标准**：

- 可建立包含头、身体、双手、双腿的有效部件清单。
- 复制手臂时默认建议数量 2，不创建两个不同模型部件。
- 删除仍被部件引用的颜色时必须先改映射或取消删除。
- 超出数量、尺寸和部件上限时不能确认设计。
- 手机端可以完成查看和轻量编辑，不要求同时显示整张表格。

**完成提交建议**：`feat: add part and palette editor`

### A-10 修订历史、可信状态与失效传播 UI

**目标**：让用户理解当前使用的是哪一版设计，以及上游修改对后续阶段的影响。

**预计改动**：

- 修改 `src/creative-project-service.mjs`。
- 修改 `web/creative-workspace.js`、`web/index.html`、`web/app.css`。

**开发子任务**：

1. 展示修订号、来源、创建时间、状态和摘要。
2. 允许打开历史修订只读查看。
3. 允许以历史修订为基础创建新草稿。
4. 设计修改时更新 `downstreamState`，Phase A 显示未来阶段为未开始或已过期。
5. 项目总览显示“当前状态、下一步、确认版本、草稿版本”。
6. 不实现字段级 diff，保留 A-12 作为 stretch。

**验收标准**：

- 用户能明确区分活动草稿和最后确认版本。
- 查看历史不会改变活动修订。
- 从历史创建草稿产生新修订号，不覆盖历史文件。
- 已确认设计被编辑时显示“需要重新确认”，但旧确认版本仍可查看。
- 状态文本不使用“模型已通过”“图解已验证”等尚未发生的表述。

**完成提交建议**：`feat: expose design revision lineage`

### A-11 端到端测试、浏览器验收、烟测和文档

**目标**：证明 Phase A 满足退出门槛，并给 Phase B 提供稳定接入文档。

**预计改动**：

- 新增 `scripts/smoke-creative-workflow.mjs`。
- 更新 `package.json`，增加 `smoke:creative`。
- 新增 `docs/creative-projects-v2.md`。
- 更新 `README.md`。
- 扩展相关测试文件。

**开发子任务**：

1. 运行完整创建、消息、AI 建议、人工修改、确认、重启恢复烟测。
2. 添加静态 DOM 和关键脚本边界测试。
3. 浏览器验证桌面和 390px 手机布局。
4. 运行 Lighthouse accessibility、best practices、SEO 和 agentic browsing。
5. 检查控制台错误、网络失败状态和键盘流程。
6. 检查 API 密钥、环境变量、堆栈和内部路径不会泄漏。
7. 编写数据目录、API、状态机、恢复和 Phase B Provider 接入说明。

**验收标准**：

- `npm.cmd test` 全部通过。
- `npm.cmd run smoke:web` 和 `npm.cmd run smoke:creative` 通过。
- 桌面和移动端 Lighthouse accessibility 为 100。
- 浏览器控制台无未解释错误或警告。
- 服务重启后恢复已确认项目和消息。
- 文档中的请求/响应样例与实际 API 测试一致。

**完成提交建议**：`test: verify phase a creative workflow`

### A-12 Stretch：设计版本字段级差异查看

**目标**：帮助用户理解 AI 建议或人工修改具体改变了哪些字段。

**进入条件**：A-01 至 A-11 全部完成且无 P0 缺陷。

**开发子任务**：

1. 对尺寸、风格、姿态、调色板和部件分别生成结构化差异。
2. 使用“新增、删除、修改”文字标签，不只依赖颜色。
3. 不对自由文本做复杂逐字 diff。

**验收标准**：

- 两个任意修订可比较。
- 部件改名不会被错误显示为另一个部件数量变化。
- 差异查看完全只读，不改变项目状态。

**完成提交建议**：`feat: compare design revisions`

## 9. 建议迭代安排

### Sprint A1：契约与后端底座

**建议日期**：2026-08-24 至 2026-08-28  
**Sprint Goal**：能够通过 HTTP 创建创意项目、提交消息、产生合法设计修订，并在重启后恢复。

| 顺序 | 任务 | 计划点数 | 退出证据 |
|---:|---|---:|---|
| 1 | A-01 数据契约与 Schema | 3 | Schema 单测通过 |
| 2 | A-02 文件仓储 | 5 | 重启、并发和路径测试通过 |
| 3 | A-04 Provider 契约和假实现 | 3 | 确定性、超时和无效输出测试通过 |
| 4 | A-03 创意项目 API | 5 | HTTP 主流程和错误矩阵通过 |
| 5 | A-05 对话编排与失败恢复 | 5 | 成功、失败、幂等和冲突场景通过 |

承诺范围：21 SP。保留其余容量处理现有 `web-server.mjs` 解耦和测试反馈。

### Sprint A2：用户工作区与交付验收

**建议日期**：2026-08-31 至 2026-09-04  
**Sprint Goal**：用户可在浏览器完成创意输入、设计和部件编辑、版本确认与恢复。

| 顺序 | 任务 | 计划点数 | 退出证据 |
|---:|---|---:|---|
| 1 | A-06 工作区导航与恢复 | 3 | 项目创建、刷新恢复通过 |
| 2 | A-07 创意对话 UI | 3 | 多轮消息和错误恢复通过 |
| 3 | A-08 设计规格编辑确认 | 5 | 草稿、校验、确认和冲突通过 |
| 4 | A-09 部件与颜色编辑器 | 3 | 完整玩偶部件方案可保存 |
| 5 | A-10 修订与状态 UI | 3 | 历史、分支和失效状态正确 |
| 6 | A-11 验收、烟测和文档 | 5 | Phase A 退出门槛全部有证据 |

计划范围：22 SP。若发生容量不足，先缩减 A-10 的历史展示细节；不得削减 Schema 校验、原子存储、确认门、恢复和测试。

## 10. 依赖与关键路径

```mermaid
flowchart LR
    A01[A-01 Schema] --> A02[A-02 Store]
    A01 --> A04[A-04 Provider]
    A02 --> A03[A-03 API]
    A04 --> A05[A-05 Orchestration]
    A03 --> A05
    A03 --> A06[A-06 Workspace]
    A05 --> A07[A-07 Chat UI]
    A06 --> A07
    A06 --> A08[A-08 Spec Editor]
    A08 --> A09[A-09 Parts Editor]
    A03 --> A10[A-10 Revisions]
    A08 --> A10
    A07 --> A11[A-11 QA]
    A09 --> A11
    A10 --> A11
```

关键路径：`A-01 → A-02 → A-03 → A-05 → A-07/A-08 → A-10 → A-11`。

Phase B 可在以下接口稳定后准备真实 Provider，但不得提前合并真实付费调用：

- `CreativeProvider.suggestDesign()`。
- `DesignSpec` v2 Schema。
- 对话请求幂等和 Provider 错误映射。
- 项目资产和任务未来扩展字段。

## 11. 测试矩阵

| 层级 | 重点 | 对应任务 |
|---|---|---|
| 单元 | Schema、状态机、归一化、Provider 标准化 | A-01、A-04、A-05 |
| 仓储 | 原子写、重启、损坏 JSON、路径和并发 | A-02 |
| HTTP | 状态码、大小限制、幂等、冲突和错误格式 | A-03、A-05 |
| 静态前端 | 必需 DOM、标签、required、模块入口 | A-06 至 A-10 |
| 浏览器 | 创建、对话、编辑、确认、历史、刷新恢复 | A-06 至 A-11 |
| 回归 | 现有上传、图解、项目、装配、PDF、试钩 | A-11 |
| 安全 | XSS 文本、路径穿越、密钥泄漏、超大正文 | A-02、A-03、A-07、A-11 |
| 可访问性 | 键盘、焦点、错误关联、状态播报、对比度 | A-06 至 A-11 |

### 11.1 必备端到端用例

1. 创建“小狐狸”项目。
2. 提交初始创意，假 Provider 返回建议。
3. 修改高度、颜色和部件数量。
4. 保存草稿，得到修订 2。
5. 尝试确认缺失尺寸的草稿并看到字段错误。
6. 补全后确认修订 3。
7. 基于旧修订提交更新并收到 409。
8. 刷新页面并恢复修订 3 和全部消息。
9. 重启服务并再次恢复。
10. 编辑确认版本，创建修订 4，项目显示“需要重新确认”。
11. 归档项目后不再作为默认活动项目，但历史仍可读取。

## 12. 风险与处理

| 风险 | 触发信号 | 处理 |
|---|---|---|
| `web-server.mjs` 继续膨胀 | 创意业务逻辑直接写入路由文件 | 路由只调用 service；新增逻辑移至模块 |
| Schema 过早过宽 | 大量可空字段和自由对象 | 只定义 Phase A 必需字段；额外字段默认拒绝 |
| 假 Provider 与真实 LLM 差异太大 | 契约只支持固定 fixture | 使用标准 provider、model、usage、missingInformation 和 AbortSignal |
| 设计确认语义混乱 | 保存草稿后自动显示已确认 | 保存与确认分成两个 API 和两个按钮 |
| 并发覆盖 | 两个标签页最后写入覆盖前一个 | 所有修订写入要求 `baseRevision` |
| 自由文本 XSS | 消息直接插入 `innerHTML` | 只使用 `textContent`；加入恶意字符串浏览器测试 |
| 文件存储未来难迁移 | 业务层直接调用 `fs` | 所有 IO 只存在于 store 模块 |
| Phase B 内容渗入 | 开始接真实 API 或图片资产 | 严格按 3.2 节排除；只保留接口和扩展字段 |
| 现有用户流程退化 | 新工作区遮挡上传和结果 | 保留“导入已有模型”入口并跑完整回归 |

## 13. Definition of Ready

任务进入开发前必须满足：

- 上游依赖任务已完成或有稳定接口。
- 验收标准可由自动化测试或浏览器步骤验证。
- 已列出预期改动文件，不与未完成任务交叉修改同一核心区域。
- 不需要真实外部密钥或付费服务。
- 涉及状态变化时已定义成功、失败、重试和恢复状态。

## 14. Phase A Definition of Done

- [ ] A-01 至 A-11 全部完成，A-12 不阻断。
- [ ] 用户可从一句创意创建项目并得到结构化建议。
- [ ] 用户可直接编辑并确认完整设计规格和部件清单。
- [ ] 非法 AI 输出和非法用户输入均被服务端拒绝。
- [ ] 每次保存产生新修订，旧版本不可变。
- [ ] 并发冲突不会覆盖数据。
- [ ] 刷新和服务重启能够恢复项目、消息和修订。
- [ ] 现有模型导入到图解流程继续可用。
- [ ] 完整自动化测试、现有烟测和创意烟测通过。
- [ ] 桌面与移动端无阻断交互问题，可访问性达到既定要求。
- [ ] API、Schema、存储结构、Provider 接口和状态机已有文档。
- [ ] 工作区无未提交文件，Phase A 提交已推送远程仓库。

## 15. Phase A 结束评审材料

结束评审只需要准备以下证据，不额外制作演示型功能：

1. 从空项目到确认设计的浏览器录屏或现场演示。
2. 一份完整 `CreativeProject`、对话和 3 个设计修订样例。
3. 合法、非法和冲突 API 测试结果。
4. 完整测试、`smoke:web`、`smoke:creative` 输出。
5. 桌面和移动端 Lighthouse 结果。
6. Phase B 如何实现真实 `CreativeProvider` 的接口说明。
7. 未解决问题和对 Phase B 的影响清单。
