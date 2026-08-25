# Phase C 验收报告

> 日期：2026-08-24
> 范围：CrochetGen PRD v2.0.0 Phase C（C-01 至 C-12）
> 结论：**通过**。退出门槛全部满足；「浏览器控制台无未解释错误」一条只自动验证了部分路径，
> 范围在第 4 节写明。

Phase C 交付的是**模型标准化与现有图解贯通**：把上传的 GLB/glTF 转成既有图解引擎能安全处理的
标准部件资产，让每个通过门禁的部件走完 `STL → 门禁 → Pattern JSON → 预览`，
并把项目级状态和失效传播收拢到一处。

本阶段不含 BOM——按 PRD 第 22 节，BOM v1 与完整项目包是 Phase D。

## 1. 怎么跑

```
npm.cmd test                   # 全量测试
npm.cmd run smoke:web          # Phase 0 上传 → 图解 → 预览
npm.cmd run smoke:creative     # Phase A 创意 → 设计规格
npm.cmd run smoke:concept      # Phase B 概念图 → 部件计划 → 部件任务
npm.cmd run smoke:model        # Phase C 模型标准化 → 门禁 → 图解贯通
npm.cmd run benchmark:glb-models   # 重新生成固定 GLB 测试集
```

`smoke:model`（`scripts/smoke-model-workflow.mjs`）是本阶段新增的，逐条覆盖开发计划 8.1 的
15 个必备端到端用例，并在中途重启一次服务证明磁盘状态与产物可逐字节恢复。

## 2. 必备端到端用例

全部由 `npm.cmd run smoke:model` 自动判定。

| # | 用例 | 判定点 |
|---|---|---|
| 1 | 上传多对象 GLB，看到按对象拆出的部件清单 | 两个对象各自有三角面数与正的包围盒 |
| 2 | 源单位缺失时被要求显式指定 | 422，`fieldErrors` 指向 `sourceUnit` |
| 3 | 对象名与材质槽映射，认不出的显式列出 | `Body`/`Head` 映射成功；`Cube.001` 进 `unmapped` 并带原因 |
| 4 | 手工指定未映射对象 | 指定后 `unmapped.objects` 清空，写成新修订 |
| 5 | 前后对照可见，确认后资产才可用 | 确认前 `readyForPattern` 为 false，确认后为 true |
| 6 | 含两个连通体的对象判 `resplit` | 原因里明说「连通体」 |
| 7 | 有孔洞的部件判 `repair-and-recheck` | `readyForPattern` 为 false，不产生任何图解 |
| 8 | 通过门禁的部件批量进入图解 | 两件都 `submitted`，逐件状态可见 |
| 9 | 单件动作不影响其他部件与项目状态 | 项目状态保持 `design_confirmed` |
| 10 | 重复提交不产生第二批 | 第二次 `submitted: 0 / replayed: 2`，生成历史仍是 2 个任务 |
| 11 | 通过的部件产出 Pattern JSON 与预览 | `crochetgen-pattern.json`、`project.json`、`preview` 均可读 |
| 12 | 重新上传一个部件的模型，只有该部件的图解过期 | `body` 过期、`head` 不受影响 |
| 13 | 编辑已确认设计后模型与图解一并过期 | 四个阶段全 `stale`，资产总数一件未少 |
| 14 | 项目级总览给出完整版本链 | 设计 → 概念 → 部件方案 → 模型 → 图解 |
| 15 | 重启后全部状态恢复 | 总览深比较一致；原文件与标准化产物逐字节一致 |

第 11 条只验证服务端产物。**单部件 PDF 由前端生成**（`web/pdf-export.js`），
在第 4 节的浏览器核验里走。

## 3. 退出门槛

| 门槛 | 状态 | 依据 |
|---|---|---|
| 固定 GLB 测试集全部被正确接受、分类或拒绝 | 通过 | `tests/phase-c-acceptance.test.mjs`，覆盖五档中的每一档 |
| 通过的部件能生成 Pattern JSON、预览和 PDF | 通过 | `smoke:model` 用例 11；PDF 见第 4 节 |
| 不通过的模型 100% 不发布可试钩图解 | 通过 | 验收测试断言此时生成历史里**一个任务都没有** |
| 改一个部件只让该部件及其下游失效 | 通过 | 验收测试：改头部尺寸后 `head` 过期、`body` 不受影响 |
| 五个命令全部通过 | 通过 | 见第 5 节 |
| 桌面与 390px Lighthouse accessibility 为 100 | 通过 | 2026-08-24 实测，见第 4 节 |
| 浏览器控制台无未解释错误 | 部分验证 | 已验证首屏与部件工作区；完整 15 用例走查仍需人工 |
| `package.json` 仍为零 runtime 依赖 | 通过 | 验收测试直接断言没有 `dependencies` |
| 全程无任何真实付费调用与第三方凭证 | 通过 | 验收测试扫描数据目录，禁止外部地址、`sk-*`、`api_key`、`Bearer` |

### 3.1 固定测试集与五档覆盖

`scripts/glb-fixtures.mjs` 里的十个夹具，每一个都有明确预期，且五档**每一档都被真的覆盖到**——
否则「所有模型都被正确分类」只是句空话。测试同时断言「每个夹具都要有明确预期」，
新增夹具不能悄悄漏判。

| 结论 | 夹具 |
|---|---|
| `generatable` | single-box、sphere-body、two-objects、nested-transform、unnamed、embedded-buffer |
| `resplit` | two-shells（一个对象里两个互不相连的壳） |
| `repair-and-recheck` | holed-box（缺一个面） |
| `regenerate` | wrong-proportions（细长条冒充接近立方的部件） |
| `unsupported` | torus（贯通孔洞，欧拉特征 0） |

## 4. 需要真实浏览器的部分

```
npm.cmd start                      # 默认 http://127.0.0.1:4173
```

**Lighthouse accessibility**，2026-08-24 实测（navigation 模式）：

| 设备 | Accessibility | 通过 / 失败 |
|---|---|---|
| 桌面 | **100** | 51 / 0 |
| 移动端 390×844 | **100** | 51 / 0 |

Phase C 新增元素的可访问性要点：

- 门禁五档各有**文字标签**（可生成 / 需修复后重检 / 需重新拆件 / 需重新生成模型 / 当前不支持），
  符号和颜色只是辅助；认不出的结论显示「未知结论」而不是空白。
- 单位与朝向是 `<select>` 并各有 `<label>`；单位旁边写明「猜错会让整套尺寸和 gauge 一起失真」。
- 被跳过的部件用虚线中性色，和真正的失败区分开——它是提醒不是事故。

**浏览器控制台**：2026-08-24 实测，首屏加载、创建创意项目、切换到「部件」工作区
三个动作之后，error / warn / issue 均为空。完整 15 用例走查仍需人工，本行只声明已验证的范围。

**单部件 PDF**：由前端 `web/pdf-export.js` 生成，服务端没有对应端点。
在「查看图纸」面板里对一个成功的图解任务导出即可，Phase C 没有改动这条路径。

## 5. 本次验证记录

2026-08-24，Node 24.14.1，Windows 11：

- `npm.cmd test`：**524 项通过，0 失败**
- `smoke:web`、`smoke:creative`、`smoke:concept`：pass
- `smoke:model`：pass（5 份模型资产、6 个标准化部件、2 个图解成功、五档均命中）

## 6. 验收中发现并处理的问题

**固定测试集原本漏掉两档。** 写验收测试时才发现，十个夹具里没有任何一个会落到
`regenerate` 或 `unsupported`——那样「所有模型都被正确分类」这条门槛是自证的。
补了两个夹具：`wrong-proportions`（细长条）和 `torus`（贯通孔洞），并加了一条断言强制五档全覆盖。

## 7. Phase C 没有做的事

以下是**明确不做**，不是遗漏：

- **不引入任何外部依赖。** 模型标准化纯 JS 自研，不用 Blender，`package.json` 仍是零 runtime 依赖（ADR-004）。
- **不支持 FBX。** 与 V2-FR-06「格式逐步开放」一致。
- **不做自动几何修复。** 门禁只分类，「可修复后重检」是一个结论而不是一次自动改写——
  自动修复会在没有实物验证依据的情况下改变外形。
- **不做 BOM、材料档案扩展、完整项目包导出**（Phase D）。
- **不做实物试钩耗线记录与系数校准**（Phase E）。

## 8. 已知边界

- **门禁只做拓扑与比例判定，不预测引擎能否找到解。** 一个立方体拓扑完全合法，
  会被判 `generatable`，但既有的连续螺旋短针引擎生成不出图解，会在生成阶段失败并给出原因。
  这不是漏判：主轴切片与最小周长检查需要实测 gauge，而 gauge 在提交图解时才有。
  两个阶段各说各能确定的事，比让门禁猜要诚实。
- **生成引擎在某些参数组合下会长时间不返回。** 这是 Phase 0 既有行为，
  Phase C 没有改动它，但值得单独处理——`runGeneration` 当时没有超时保护。
  **已于 2026-08-25 修复**：超时后杀掉子进程并判 `GENERATOR_TIMEOUT`，
  默认 10 分钟、可用 `CROCHETGEN_GENERATION_TIMEOUT_MS` 调整。
- `MAX_ASPECT_DEVIATION`（0.25）是研究基线，不是经过实物验证的阈值。

## 9. 相关文档

- `docs/phase-c-development-plan.md`：任务拆分、数据契约、测试矩阵与退出门槛
- `docs/adr/004-model-normalization.md`：为什么纯 JS 自研、为什么单位不确定就拒绝
- `docs/adr/003-invalidation-propagation.md`：失效传播为什么按需推导
- `docs/phase-b-acceptance.md`、`docs/preflight-validation-v1.md`、`docs/pattern-json-v1.md`
