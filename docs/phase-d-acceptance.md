# Phase D 验收报告

对应 `docs/phase-d-development-plan.md` 第 8 与第 9 节。日期：2026-08-24。

Phase D 交付的是 **BOM v1 与完整项目包**：从锁定图解算出线材、填充棉和辅料用量，
标出置信等级，并把概念、图解、装配和 BOM 打成一份可独立使用、可追溯的项目包。

## 1. 这一阶段最要紧的一件事

PRD 24.1 有两条阻断 Phase D 的领域顾问决策至今没有确认：

- P0 通用针法耗线系数与默认损耗率如何取得；
- 填充程度对应的克数采集规范与容许误差。

**它们没有阻塞开工，但决定了产物长什么样。** 系数被外置到
`configs/bom-coefficients-v1.json`，每一项都要带 `source`；任一项的 `source` 为空，
引擎就拒绝给出对应的克数与购买团数，把该条目降为置信等级 D「规格不完整」，
并列出缺的是哪一项。所以当前仓库状态下：

- BOM **算得出结构**——有几项线材、几项辅料一目了然；
- 但**一个克数、一个购买团数都没有**；
- 每一条都指名缺的是哪个系数。

补上实测数据是一次**数据变更**，不是代码变更：填上 `value` 与 `source` 即可，
无需改动任何逻辑。这一点由 `tests/phase-d-acceptance.test.mjs` 的
「引擎代码里没有字面量系数」一条锁死。详见 `docs/adr/005-bom-coefficients.md`。

## 2. 退出门槛逐条

| 门槛 | 结论 | 依据 |
|---|---|---|
| 固定黄金样例的材料汇总、重复件累计、包装取整 100% 正确 | 通过 | `tests/bom.test.mjs`、`tests/yarn-usage.test.mjs`（同色跨部件汇总、不同档案分项、数量倍乘、只有购买团数向上取整） |
| 页面、PDF 和 JSON 的 BOM 完全一致 | 通过 | 四处出口都消费 `buildProjectPackage` 产出的同一份模型；`tests/project-package-service.test.mjs` 逐字段比对 ZIP 与 `/package.json`，`tests/project-package-pdf.test.mjs` 比对 PDF 模型与包内 BOM |
| 所有 BOM 项可追溯到锁定输入和公式版本 | 通过 | `lockedInputs`（计划修订 + 每份图解 jobId/sha256 + 材料档案 id/修订 + 调色板修订）与 `bomFormulaVersion` 落盘；`tests/bom-store.test.mjs`、`tests/bom-service.test.mjs` |
| **任一系数无来源时，对应数值一律为空并标注缺失项** | 通过 | `src/bom-coefficients.mjs` 的 `assessAvailability` 是唯一实现；`tests/bom-coefficients.test.mjs`、`tests/bom-regression.test.mjs`、验收测试「免责声明不能代替空值」 |
| 相同输入与公式版本产出逐字节相同的 BOM | 通过 | `tests/bom-store.test.mjs` 比对两份只差修订号的原文；验收测试「8.1-9」验汇总顺序无关 |
| `npm.cmd test` 与五个烟测全部通过 | 通过 | 见第 4 节 |
| 桌面与 390px Lighthouse accessibility 为 100 | 通过 | 第 5 节：四个场景实测均为 100，关键审计项确认实际执行 |
| `package.json` 仍为零 runtime 依赖 | 通过 | 验收测试直接断言 `dependencies`/`devDependencies`/`peerDependencies` 均为空；PDF 与 ZIP 都自研 |
| 浏览器控制台无未解释错误 | 通过 | 第 5 节：无错误无警告；首轮那条 404 已核实为遗留的浏览器状态 |
| 全程无任何真实付费调用与第三方凭证 | 通过 | 验收测试扫描 Phase D 全部源文件，无外部地址、无疑似凭证 |

## 3. 8.1 端到端用例对照

| # | 用例 | 依据 |
|---|---|---|
| 1 | 系数无来源时给结构与针法计数，不给克数团数 | `smoke:bom` 第 4 段；`tests/bom-service.test.mjs` |
| 2 | 缺失项报告指出缺的是哪一个系数 | `smoke:bom` 断言缺失文本含 `sc`；`tests/bom-coefficients.test.mjs` |
| 3 | 补上一项来源后只有依赖它的升级 | 验收测试「8.1-3」：补齐线材六项后线材升 B，填充棉仍 D |
| 4 | 材料档案缺每团米数时购买团数为空并标规格不完整 | `tests/yarn-usage.test.mjs`「包装规格不全时给得出米数，但给不出克数与团数」 |
| 5 | 设计色未映射时标为未映射而不是按设计色估算 | `tests/yarn-usage.test.mjs`；`tests/project-palette.test.mjs` |
| 6 | 重复部件按数量倍乘 | `tests/stitch-usage.test.mjs`、`tests/yarn-usage.test.mjs` |
| 7 | 同色同规格跨部件汇总成一项；不同色号分两项 | `tests/yarn-usage.test.mjs`（按材料档案 id 分组，不按色号看起来像不像） |
| 8 | 只有购买团数向上取整 | `tests/yarn-usage.test.mjs`「计算过程保留未取整值」 |
| 9 | 相同输入与公式版本逐字节相同 | 验收测试「8.1-9」；`tests/bom-store.test.mjs` |
| 10 | 改一个部件图解后只有该部件参与的项过期 | `tests/bom-invalidation.test.mjs`（按内容哈希比对，并点名部件） |
| 11 | 系数表升版后既有 BOM 标为按旧公式计算且不自动重写 | 验收测试「8.1-11」；`tests/bom-invalidation.test.mjs` |
| 12 | 页面、PDF、JSON 三处数量色号置信完全一致 | `tests/project-package-service.test.mjs`、`tests/project-package-pdf.test.mjs`、`tests/creative-workspace.test.mjs`；`smoke:bom` 第 5 段比对 ZIP 与 JSON |
| 13 | 任一部件结构错误时整套包不得标为可开始试钩 | 验收测试「8.1-13」；C-08 已保证不通过门禁的模型不产出图解 |
| 14 | 未规划装配时可导出草稿但缺失内容醒目标记 | 验收测试「8.1-14」；`tests/project-package.test.mjs`；README 与 PDF 封面把缺口放在最前 |
| 15 | 重启后 BOM 修订、装配版本与项目包内容逐字节恢复 | `smoke:bom` 第 7 段；`tests/bom-store.test.mjs`、`tests/assembly-store.test.mjs` |

## 4. 实测

- `npm.cmd test`：**874 项通过，0 失败**。
- `npm.cmd run smoke:web`：pass
- `npm.cmd run smoke:creative`：pass
- `npm.cmd run smoke:concept`：pass
- `npm.cmd run smoke:model`：pass
- `npm.cmd run smoke:bom`：pass —— `bomConfidence: "D"`、`bomItems: 3`、
  `bomMissingReasons: 8`、`packageEntries: 6`、`packageComplete: false`、
  `staleAfterRemap: true`、`restoredAfterRestart: true`
- `git diff --check`：干净
- `package.json`：`dependencies` 与 `devDependencies` 均为空

`smoke:bom` 是本阶段新增的那一条，补的正是此前唯一没有端到端覆盖的一段：
**成功路径**。D-09 与 D-11 的接口测试只走到各条拒绝路径为止，
计算本身只在服务层用假件验过。这个脚本从一份创意开始，一路走到能下载的 ZIP，
中途不使用任何假件。

## 5. Lighthouse accessibility 与控制台（实测）

2026-08-24 用 Chrome DevTools 实测，服务运行在 `127.0.0.1:4173`。

| 场景 | 尺寸 | Accessibility | Best Practices | 失败项 |
|---|---|---|---|---|
| 首页（导航模式） | 桌面 | **100** | 100 | 0 |
| 首页（导航模式） | 390×844 | **100** | 100 | 0 |
| 部件面板 · 项目包一节可见且有内容 | 桌面 1440×900 | **100** | 100 | 0 |
| 部件面板 · 项目包一节可见且有内容 | 390×844 | **100** | 100 | 0 |

**第一轮测的不是这一节。** 首轮导航模式跑出 100 之后核对 DOM 才发现，
`#project-package` 的祖先 `#creative-panel-parts` 在首页是 `display: none`，
元素尺寸 0×0——那个 100 里根本没有这一节。所以后两行是重新测的：
先建项目、打开项目、切到「部件」面板、点「检查项目包内容」，
让缺口列表真正渲染出 `blocked` 与 `neutral` 两种行，再用 snapshot 模式测当前状态。

关键审计项确认是**实际执行**的（`scoreDisplayMode: "binary"`，不是 `notApplicable`）
并全部通过：`color-contrast`、`button-name`、`list`、`listitem`、`heading-order`、
`label`、`aria-allowed-attr`、`aria-valid-attr-value`，移动端另加 `target-size`。

键盘：三个按钮都是原生 `<button>`，启用状态下均可获得焦点；
禁用的两个拿不到焦点是正确语义——它们此刻不能用，不该让键盘用户停在上面。

控制台：**无错误、无警告**。

首轮导航模式曾报过一条 `errors-in-console`（Best Practices 96），来源是
`GET /api/jobs/<uuid>` 404。核查后确认是浏览器里遗留的 localStorage 指向了
一个在全新数据目录下并不存在的 job；在隔离的干净浏览上下文中复测，
四项全部 100、零失败。这不是页面缺陷。

## 6. 已知边界

- **两条领域顾问决策仍未确认**（PRD 24.1）。在它们确认之前，任何 BOM 的置信等级
  最高只能是 D，因为线材那几项系数没有来源。这不是缺陷，是当前事实的如实呈现。
- **填充估算封顶在 C**（PRD 13.3）。即使填充密度系数来自实测样片，
  填充手感的个体差异不是多测几个样本能收敛掉的，所以 `computeStuffingItem`
  把置信写死为 C，不跟随系数来源升到 B。
- ~~**`DesignSpec.accessories` 只记数量不记长度**~~ **已修（2026-08-25，`2499414`）**：
  增加可选的 `purchasedBy`（piece / length）与 `lengthMm`。按长度买且量过的
  算得出总长度；按长度买却没量的那一条降 D 并说明缺什么。
  仍然**不解读规格文本**——把「12mm 黑色」里的 mm 当成长度，
  会把一副安全眼算成一段铁丝。
- **PDF 仍是浏览器端图片式**（沿用 Phase 0 的实现，见 `docs/export-v1.md`）。
  好处是中文与钩针符号无需外挂字体即可正确打印；代价是 PDF 内的文字选择与搜索
  不保证可用。它的输入就是 `/package.json` 返回的那一份，所以与 ZIP、JSON 同源。
- ~~**生成引擎仍没有超时保护**~~ **已修（2026-08-25，`c6647c3`）**：
  超时后杀掉子进程并判 `GENERATOR_TIMEOUT`，默认 10 分钟、可用
  `CROCHETGEN_GENERATION_TIMEOUT_MS` 调整。以前任务会永远停在 running。
- **`smoke:bom` 的装配圈号取自图解实际圈数**，而不是一个写死的数字。
  引擎产出的圈数随几何和 gauge 变化，写死会让这条烟测在无关改动下随机失败。

## 7. 结论

Phase D 的 12 项任务（D-01 至 D-12）全部完成，退出门槛逐条有依据并全部通过。

这一阶段最值得留下的一句话：**没有一个数字是猜出来的。**
系数没有来源就不给数值，设计色没绑线就不估算，装配关系没填就不补，
图解过期就不放进包里——每一处「不知道」都说成了「不知道」，
并且说清楚了缺的是哪一项。
