# Phase B 验收报告

> 日期：2026-08-23
> 范围：CrochetGen PRD v2.0.0 Phase B（B-01 至 B-12）
> 结论：**通过**。Phase B 的退出门槛全部满足；「浏览器控制台无未解释错误」一条只自动验证了部分路径，
> 范围在第 4 节写明。

Phase B 交付的是「已确认设计规格 → 概念图 → 部件计划 → 每部件一个模型任务」这一段离线闭环。
本阶段**不接任何真实付费服务**：3D 只做手工上传兜底，概念图同时支持用户上传和离线假 Provider。

## 1. 怎么跑

```
npm.cmd test              # 全量测试
npm.cmd run smoke:web     # Phase 0 上传 → 图解 → 预览
npm.cmd run smoke:creative # Phase A 创意 → 设计规格
npm.cmd run smoke:concept  # Phase B 概念图 → 部件计划 → 部件任务
```

`smoke:concept`（`scripts/smoke-concept-workflow.mjs`）是本阶段新增的，逐条覆盖开发计划 7.1 的
13 个必备端到端用例，并在中途重启一次服务证明磁盘状态可完整恢复。

## 2. 必备端到端用例

全部由 `npm.cmd run smoke:concept` 自动判定。

| # | 用例 | 判定点 |
|---|---|---|
| 1 | 确认设计规格后进入概念图工作区 | 未确认设计时上传概念图返回 `DESIGN_NOT_CONFIRMED` |
| 2 | 上传自己的设计图并选为主参考图 | `source: user-upload`、`provider: null`、选中后 `status: selected` |
| 3 | 离线 Provider 生成候选，拒绝一张、选择另一张 | `provider.name` 恒为 `fake`；被拒绝的图保留不删 |
| 4 | 标记一处「背面结构待确认」 | `unclearRegions` 原样保存并回读 |
| 5 | 未选择概念图时不能确认部件计划 | 返回 409 `CONCEPT_NOT_SELECTED` |
| 6 | 推导部件树并修改父装配部件 | 头部 `parentPartId` 改为 `body` 后写入新修订 |
| 7 | 父子成环被拒绝 | 422 且含 `PART_PARENT_CYCLE` 字段错误；不留下新修订 |
| 8 | 确认部件计划 | `status: confirmed`，并记住确认时用的 `conceptAssetId` |
| 9 | 批量创建任务，重复提交不产生第二批 | 第二次 `created: 0`，任务 id 集合完全一致 |
| 10 | 手工上传模型并绑定既有 job | 真跑一次本机 STL 生成，绑定后 `succeeded` 且费用为零 |
| 11 | 一个任务失败，其他部件不受影响 | 旁观部件仍为 `draft`，项目状态不变 |
| 12 | 编辑已确认设计后概念图与部件任务显示为过期 | 三层 `invalidation.stale` 均为 true；一件下游数据都没删 |
| 13 | 重启后全部状态恢复 | 项目、概念图、任务、计划历史深比较一致；图片逐字节一致 |

第 12 条同时验证「只更新状态，不删除任何下游数据」：过期后概念图仍是 `selected`、
任务仍绑着 `modelJobId`、资产总数和任务总数都不变。

## 3. 退出门槛

| 门槛 | 状态 | 依据 |
|---|---|---|
| 3 个固定创意稳定完成「设计规格 → 概念图 → 部件任务」 | 通过 | `tests/phase-b-acceptance.test.mjs` |
| 任务刷新可恢复；重复提交不产生重复任务 | 通过 | `smoke:concept` 用例 9、13；验收测试含并发重复提交 |
| 单部件失败不破坏项目或其他部件 | 通过 | `smoke:concept` 用例 11；验收测试含失败后重来清错 |
| `npm.cmd test`、`smoke:web`、`smoke:creative`、`smoke:concept` 全部通过 | 通过 | 见第 5 节记录 |
| 桌面与 390px Lighthouse accessibility 为 100 | 通过 | 2026-08-23 实测，均为 100，见第 4 节 |
| 浏览器控制台无未解释错误 | 部分验证 | 已验证首屏与部件工作区空态；完整 13 用例走查仍需人工，见第 4 节 |
| 全程无任何真实付费调用与第三方凭证 | 通过 | 验收测试扫描数据目录，禁止外部地址、`sk-*`、`api_key`、`Bearer` |

三个固定创意里第三个走的是**兜底路径**：假 Provider 认不出「小恐龙」，于是如实列出缺失项而不是
编造尺寸和部件，由用户补全后再确认。这条路径同样被计入「稳定走完」——系统在不知道时说不知道，
是它该有的行为，不是缺陷。

## 4. 需要真实浏览器的两条

这两条无法在 Node 测试里判定，按下面的方式核验，每次改动界面后重跑：

```
npm.cmd start                      # 默认 http://127.0.0.1:4173
```

**Lighthouse accessibility**：Chrome DevTools → Lighthouse，分别以桌面和移动端（390px）跑 accessibility 类别。
要求两个都是 100。

2026-08-23 实测（Chrome DevTools Lighthouse，navigation 模式）：

| 设备 | Accessibility | 通过 / 失败 |
|---|---|---|
| 桌面 | **100** | 51 / 0 |
| 移动端 390×844 | **100** | 51 / 0 |

A-11 曾因未选中工作区标签页对比度 4.01（要求 4.5）失分，修复方式是引入
`--muted-on-deep` 变量统一用于米色底上的小字；新增界面沿用这个变量即可。

Phase B 新增元素的可访问性要点：

- 概念图卡片的状态用**文字标签**表达（候选 / 已选择 / 已拒绝 / 已过期），符号和颜色只是辅助。
- 部件任务的「已过期」是独立于任务状态的第二个徽章，不与「失败」共用颜色：过期用虚线中性色，
  失败保持错误色。两者抢同一种视觉强调会互相削弱。
- 上传控件、生成按钮、状态迁移按钮都带 `aria-label`，并在标签里带上部件名，
  避免屏幕阅读器连读出一串同名的「重试」。

**浏览器控制台**：走一遍 7.1 的 13 个用例，控制台不得出现未解释的错误。
已知且可接受的输出只有一类：没有部件计划时前端**先查修订列表再取计划**，
就是为了避免 `GET /part-plan` 404 在控制台留下无法解释的红字——如果看到这个 404，说明这段逻辑被改坏了。

2026-08-23 实测：首屏加载、创建创意项目、切换到「部件」工作区（此时既无设计修订也无部件计划，
正是最容易漏出 404 的路径）三个动作之后，控制台的 error / warn / issue 均为空。
本次只走了这一段而不是完整 13 个用例——完整走查仍需人工，本行只声明已验证的范围。

## 5. 本次验证记录

2026-08-23，Node 24.14.1，Windows 11：

- `npm.cmd test`：**296 项通过，0 失败**
- `npm.cmd run smoke:web`：pass
- `npm.cmd run smoke:creative`：pass
- `npm.cmd run smoke:concept`：pass（3 张概念图、3 个计划修订、2 个部件任务、1 个绑定模型）

## 6. 验收中发现并修复的问题

**二进制响应被挂上 `charset=utf-8`。** `send()` 无条件给所有响应加 `; charset=utf-8`，
于是概念图下载返回 `image/png; charset=utf-8`。charset 只对文本类型有意义，
给 PNG、STL 这类二进制挂 charset 会让严格的客户端尝试按文本解码。已改为只对
`text/*`、`application/json|javascript|xml` 和 `+json`/`+xml` 后缀追加 charset，
并在 `tests/concept-asset-api.test.mjs` 加了回归断言。

## 7. Phase B 没有做的事

以下是**明确不做**，不是遗漏：

- **不接任何真实 3D 生成服务。** 模型只能由用户在既有 OBJ/STL 流程里跑出来后手工绑定。
  `PartTask` 的状态机、幂等键和 `cost` 结构已经就位，接入付费提供商时不需要迁移数据。
- **不接真实概念图服务。** 只有用户上传和离线假 Provider 两条路径。
- **不做图解、装配说明和线材包 BOM。** 这些是 Phase C 的范围；
  项目的 `downstreamState` 里 `patterns`、`assembly`、`bom` 三个阶段始终是 `not-started`，
  界面不会对尚未发生的事做任何表述。
- **`downstreamState` 的 `partPlan` 和 `models` 两个阶段仍由 Phase A 的规则维护**，
  即上游设计改动时从已产出降级为 `stale`。B-11 的实体级失效（`invalidation`）是更精确的一层，
  两者并存不冲突；把这两个阶段也改成读时推导属于 Phase C 的整理范围。

## 8. 相关文档

- `docs/phase-b-development-plan.md`：任务拆分、数据契约、测试矩阵与退出门槛
- `docs/adr/002-concept-assets-and-part-plans.md`：概念图资产与部件计划的设计取舍
- `docs/adr/003-invalidation-propagation.md`：失效传播为什么按需推导而不落盘
- `docs/creative-projects-v2.md`：创意项目的数据目录与 HTTP 契约
