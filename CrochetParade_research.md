# CrochetPARADE / CrochetPARADE Remesher 技术尽调与 CrochetGen 复用评估

> 调研日期：2026-08-21  
> 对照文档：`CrochetGen_PRD_v1.1.0.md`  
> 调研范围：官方仓库、许可证、README/Manual、源码、构建文档、提交记录  
> 结论性质：产品与技术尽调，不构成法律意见；许可证方案上线前应由专业律师确认。

## 1. 执行结论

**CrochetPARADE 值得用，而且它很可能能省掉 CrochetGen 最难、研究风险最高的算法工作；但不建议直接把整个 CrochetGen 建在原项目 UI 上。**

更准确地说，需要评估的是两个官方项目：

1. [CrochetPARADE](https://github.com/stassev/CrochetPARADE)：负责钩针 DSL 解析、图结构校验、2D/3D 渲染、张力/松紧诊断、SVG 符号图和 GLTF 等输出。
2. [CrochetPARADE Remesher](https://github.com/stassev/CrochetPARADE_Remesher)：负责把 STL 三角网格转换成 CrochetPARADE 钩针指令和近似 3D 结果。它才是 CrochetGen“3D 模型 → 候选图纸”的直接算法基座。

对 CrochetGen PRD 的 P0 需求，复用结论是：

- **1 项可作为核心算法基座**：FR-05 图纸生成。
- **6 项有可复用代码或设计，但需要明显改造**：FR-01、FR-03、FR-06、FR-07、FR-08、FR-09。
- **4 项基本需要新建**：FR-02、FR-04、FR-10、FR-11。

因此，“大部分功能都能直接拿来”并不准确；更准确的说法是：

> **最难的算法链路已有很强的开源起点，但 PRD 中大部分面向用户、可交付、可追溯和商业化能力仍需 CrochetGen 自己建设。**

建议技术策略：

- 以 **Remesher 的 Rust 核心算法**为第一优先级做 POC，不先复用它的完整 UI。
- 以 **CrochetPARADE DSL、validator、3D renderer 和 SVG chart**作为第二层运行时/校验工具。
- CrochetGen 自建输入验证、gauge/尺寸模型、Pattern Schema、项目版本、PDF、反馈、账号与安全边界。
- 如果 CrochetGen 计划闭源商业化，优先联系作者谈 **双重许可/商业许可**。在授权未澄清前，不应把 GPL 的 WASM、JS 或桌面包直接并入闭源前端发布。

## 2. 官方项目与版本快照

| 项目 | 官方仓库 | 本次核查提交 | 技术定位 | 许可证 | 成熟度信号 |
|---|---|---|---|---|---|
| CrochetPARADE | [stassev/CrochetPARADE](https://github.com/stassev/CrochetPARADE) | [`06e987b`](https://github.com/stassev/CrochetPARADE/commit/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687)（2026-05-26） | DSL → 钩针图结构 → 2D/3D 渲染、分析、导出 | GPL v3 或更高版本；Manual 另为 CC BY-NC-SA 4.0 | 316 commits、8 stars、1 fork；无正式 Release/Tag；主干仍更新，但工程形态偏研究工具 |
| CrochetPARADE Remesher | [stassev/CrochetPARADE_Remesher](https://github.com/stassev/CrochetPARADE_Remesher) | [`81f921d`](https://github.com/stassev/CrochetPARADE_Remesher/commit/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2)（2026-02-15） | STL → CrochetPARADE 指令 + Pattern JSON + GLTF | GPL-3.0-or-later | `0.1.0`、仅 5 次公开提交、0 stars、1 fork、无 Release/Tag；明显是早期 alpha |

来源：主项目的 [README](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/README.md)、[LICENSE](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/LICENSE)；Remesher 的 [README](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/README.md)、[Cargo.toml](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/Cargo.toml) 和 [LICENCE](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/LICENCE)。

### 2.1 维护活跃度判断

- CrochetPARADE 官方页面显示 316 次提交；本次浅克隆核查到的最近 50 次提交均来自 Svetlin Tassev。最新提交是 2026-05-26 的 README 更新；最近一次较明显的功能提交是 2026-03-13 的 English → CrochetPARADE translator。
- Remesher 在 2026-02-13 首次公开，至 2026-02-15 共 5 次提交，全部来自同一作者。
- 两个仓库都没有正式版本发布、版本标签或可见 CI 工作流。

**推断：**项目不是无人维护，但当前应按“单维护者、低采用量、无稳定版本承诺”的研究型依赖管理，不能按成熟基础设施依赖管理。需要固定 commit、自建镜像、自建测试与升级审查。

## 3. 许可证与商业使用

### 3.1 代码与文档不是同一许可证

- 主 CrochetPARADE 代码采用 GPL v3 或更高版本；仓库 LICENSE 末尾的项目声明明确写明“version 3 or any later version”。
- Remesher 每个主要源码文件都有 `SPDX-License-Identifier: GPL-3.0-or-later`。
- CrochetPARADE Manual 采用 **CC BY-NC-SA 4.0**；项目同时声明 DSL grammar 本身属于 public domain。参见 [Manual 的 License and Copyright](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/Manual.md#license-and-copyright)。
- Showcase patterns 按项目说明为 public domain 或由作者投入 public domain。

这意味着：

- 可以采用 CrochetPARADE DSL 作为数据交换语言，但若复制 parser/renderer/Remesher 源码，必须处理 GPL。
- 不应把 Manual 的大段文字、图表或说明直接复制进商业产品帮助中心，因为其许可证含 `NC`（非商业）限制；需要重新撰写或取得作者授权。

### 3.2 对 CrochetGen 的实际影响

GPL 不是“不能商业使用”，但它会约束分发方式：

- 如果把 GPL 的 JS/WASM、桌面程序或组合后的应用交付给用户，通常需要按 GPL 提供相应源代码，并使组合工作符合 GPL。GNU 的官方说明见 [GPL FAQ](https://www.gnu.org/licenses/gpl-faq.en.html#GPLRequireSourcePostedPublic) 和 [GPLv3 正文](https://www.gnu.org/licenses/gpl-3.0.html)。
- 普通 GPL 不像 AGPL 那样仅因网络服务访问就自动触发向远程用户提供源代码；GNU 对 GPL 与 AGPL 区别的说明见 [Why the GNU Affero GPL](https://www.gnu.org/licenses/why-affero-gpl.html)。
- 但“独立程序通过 CLI/进程/API 通信”是否足够形成法律上的独立作品，取决于通信方式和语义；GNU 也明确指出边界最终是法律判断，参见 [GPL FAQ：聚合与组合程序](https://www.gnu.org/licenses/gpl-faq.en.html#MereAggregation)。

### 3.3 可选商业路径

| 路径 | 可行性 | 优点 | 主要约束 |
|---|---|---|---|
| CrochetGen 整体开源并按 GPL 发布 | 高 | 复用最直接、法律边界相对清楚 | 不符合闭源产品策略时不可接受 |
| 联系作者取得商业/双重许可 | **最高优先级** | 可直接使用核心代码并保持商业产品许可策略 | 取决于作者是否拥有全部权利并愿意授权；价格与条款未知 |
| GPL Remesher 作为服务端独立进程，闭源产品通过窄接口调用 | 中 | 可隔离算法进程；普通 GPL 的纯服务端运行不等同于 AGPL | 是否构成独立作品需律师确认；不能把 GPL WASM/前端一起发给用户；客户私有化部署会重新触发分发问题 |
| Clean-room 重写算法，只采用公开思想和 public-domain DSL | 中低 | IP 边界最干净、可完全控制架构 | 成本最高，且会失去直接复用算法的主要价值 |

**建议：**在正式排期前，把“是否能获得商业许可”设为法律/商务阻断项。POC 可在内部使用 GPL 代码，但不要因为 POC 可运行就默认生产分发方案也成立。

### 3.4 第三方许可证待核实

主仓库直接 vendored 多个 JS/C++/WASM 文件，并在文档中提到 SVG.js、Three.js、Viz.js/Graphviz；但没有 package manifest、SBOM 或完整第三方许可证清单。Manual 声称存在 Graphviz 例外，而 LICENSE 文件中未发现独立、清晰的例外文本。参见 [README acknowledgements](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/README.md#acknowledgements) 与 [Manual](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/Manual.md)。

Remesher 的 Rust/npm 依赖有 manifest 和 lockfile，情况更好，但也没有仓库级 SBOM/THIRD_PARTY_NOTICES。正式采用前应运行 `cargo deny`、`cargo audit`、`npm audit` 和许可证清单生成。

## 4. 技术栈与架构

### 4.1 CrochetPARADE 主项目

主项目是一个本地浏览器计算的静态 Web 应用：

- 大约 332 KB 的单体 `index.html` 承载大量 UI 和业务胶水代码。
- `parse64.js`：自定义 CrochetPARADE DSL parser。
- `graph.cpp` → Emscripten/WASM：基于目标边长的图节点布局/物理近似。
- `mesh64.js` + Three.js：3D stitch graph 渲染。
- `periphery.cpp`/WASM：边界/外围检测与曲面输出。
- SVG.js：图表导出。
- 新增 Python/pyodide 的 English pattern translator。

项目官方描述其核心数据模型为 stitch graph：节点近似针目位置，边近似纱线/针目连接并具有目标长度；布局引擎在 2D/3D 中寻找尽量满足目标边长的节点位置。参见 [Manual Overview](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/Manual.md#introduction) 和 [node layout 文档](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/docs/node_layout_documentation_v2.md)。

构建依赖 Emscripten，官方仅提供两条手工编译命令，最大 WASM 内存配置为 4 GB；没有 package manifest、统一构建系统、自动测试或 CI。参见 [compilation_instructions.txt](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/compilation_instructions.txt)。

**适合复用：**DSL/parser、stitch graph、3D renderer、图表导出、诊断思路。  
**不适合直接作为 CrochetGen 产品壳：**代码单体、模块边界弱、依赖来源不够清晰、无稳定 API 和测试保障。

### 4.2 CrochetPARADE Remesher

Remesher 是更现代、模块化程度更高的独立项目：

- Rust `0.1.0`：`nalgebra`、`serde`、`serde_json`、`stl_io`、`slotmap`、`clap`。
- React 18 + TypeScript + Vite 5 + Three.js 0.160。
- Tauri 2 桌面应用。
- Rust → `wasm32-unknown-unknown` 浏览器版本。
- Rust CLI，可作为独立进程运行。

来源：[Cargo.toml](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/Cargo.toml)、[UI package.json](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/ui/package.json)、[BUILD_AND_RUN.md](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/BUILD_AND_RUN.md)。

核心算法不是 CrochetGen PRD 当前暗示的“沿主轴逐层切片并推导每圈针数”，而是：

1. 读取并归一化 STL。
2. 在曲面上选择 point seed 或 slit-chain seed。
3. 将目标曲面建立 BVH，用最近点投影把候选节点贴回表面。
4. 维护 `PatchMesh` 与开放的 `Frontier`。
5. 通过局部 0/1/2 操作、角度决策、几何 guard、搜索与回溯逐步生长三角 stitch patch。
6. 用 zipper/kink/hole-fill 机制闭合边界，必要时开始新 yarn 或添加 sewing edge。
7. 输出内部 Pattern JSON、CrochetPARADE DSL、GLTF/BIN 和日志。

官方结构图和数据模型见 [backend_overview.dot](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/architecture/backend_overview.dot) 与 [backend_data_model.dot](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/architecture/backend_data_model.dot)。

这个算法方向比简单轴向切片更通用，但也带来两个产品差异：

- 对复杂表面，结果可能包含多根 yarn 和缝合边，不天然满足 CrochetGen MVP 的“单主体、单根纱线、连续螺旋”。
- 它使用归一化目标边长 `L`，并没有直接实现 CrochetGen 所需的横向 stitches/10cm 与纵向 rounds/10cm 两维 gauge 模型。

### 4.3 Remesher 数据模型

Remesher 的 `Pattern` 主要是算法调试/渲染模型，包括：

- `l`、阈值、traversals/steps；
- patch vertices/faces；
- zip、kink、hole-fill、yarn-start faces；
- yarn/loop 信息；
- stitch edge factors/targets；
- 内嵌 CrochetPARADE 指令文本。

参见 [`src/pattern.rs`](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/src/pattern.rs)。

它不等同于 CrochetGen PRD 需要的版本化 Pattern JSON：缺少项目/生成器/Schema 版本、原模型 hash、物理尺寸、双向 gauge、规范 rounds 数组、用户状态、校验错误/警告和误差摘要。需要建立转换层，不能直接把 Remesher 的 `pattern.json` 暴露为 CrochetGen 公共格式。

### 4.4 参数与 UX

Remesher 默认配置包含 **73 个底层参数**，涉及 seed、方向、角度、边长、搜索预算、回溯、relaxation、zip、overlap、closure、输出折叠和 debug 等。

这说明算法具备大量调节能力，但也说明它还没有收敛成适合普通 CrochetGen 用户的产品 API。CrochetGen 不应把这些参数直接暴露给用户；应把它们冻结为算法 profile，只保留尺寸、gauge、方向、质量/速度档位等少量产品参数。

## 5. 已实现能力清单

### 5.1 CrochetPARADE 主项目可复用能力

官方 [README](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/README.md) 和 [capabilities.md](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/capabilities.md) 显示其已实现：

- 自定义精确 DSL、变量、计数器、repeat、用户自定义 stitch。
- 多种内置针法、前后半针、post stitches、增减针。
- 多对象、连接/缝合对象。
- 语法高亮和解析错误提示。
- 2D/3D stitch graph 渲染、旋转/平移/缩放和生成动画。
- stitch hover 信息、行/针目高亮和隐藏。
- 松紧/张力诊断。
- 球体和轴对称形状生成器。
- SVG 标准符号图和连接结构图导出；但官方仍将标准符号图标为 work in progress。
- GLTF、DOT-like graph、STL、debug info、指令文本和打印视图导出。
- 浏览器本地计算，不把 pattern 上传到中心服务器。

### 5.2 Remesher 可复用能力

官方 [README](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/README.md)、[TODO](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/TODO.md) 与源码显示其已实现：

- 读取 STL、归一化、三角面统计。
- point seed 与 slit-chain seed；可选择方向。
- 闭合曲面上的 round-based 生长，无 turning chain。
- 以 sc 为主要目标，基于几何操作生成 inc/dec；内部也可按 edge coefficient 映射到 ss/hdc/dc/tr/dtr。
- 搜索、回溯、relaxation、overlap guard、kink/zip/hole-fill、seam。
- 对复杂形状使用多 yarn，并输出缝合边。
- CrochetPARADE DSL、内部 Pattern JSON、GLTF/BIN、日志输出。
- 输入 STL 和输出 patch 的 Three.js 预览。
- Rust CLI、Tauri、静态 Web/WASM 三种运行形态。
- 任务取消、WASM OOM 后 worker 重启、输出保存。
- 桌面端 CrochetPARADE validator。

尚未完成或未产品化：

- turning chains；
- 稳定支持开放边界/孔洞；
- 从已有 CrochetPARADE 部分图纸继续 remesh；
- 跨平台确定性复现保证；
- 面向最终用户的有限参数模型；
- PRD 级拓扑预检、结果置信度与 fail-closed 状态机。

## 6. P0 逐项复用映射

状态定义：

- **基座复用**：核心能力已存在，建议以其源码为主要起点，但仍需产品适配和验证。
- **部分复用**：有相关实现，可复用组件或思路，不能直接满足验收标准。
- **新建**：现有项目没有 PRD 所需能力，或改造成本接近重写。

| PRD P0 | 现有能力 | 结论 | CrochetGen 仍需完成 |
|---|---|---|---|
| FR-01 项目创建与模型上传 | Remesher UI 可选 STL、读取三角面并预览 | **部分复用** | 新增 OBJ；25 MB/50k 面硬限制；文件内容校验；项目/用户模型；错误码；服务端安全上传 |
| FR-02 模型验证与支持性判定 | Remesher 只假设输入闭合 watertight；`prepare_stl_bytes` 主要检查有无 faces 并归一化 | **新建** | 连通分量、开放边、非流形、贯穿孔、退化面、法线、切片多轮廓、细小结构；三态结果；修复预览/确认；fail-closed |
| FR-03 方向、尺寸和单位确认 | 有 seed axis、seed point、slit axis、CW/CCW 和 Three.js 交互；保留原包围盒 diag | **部分复用** | 明确主轴/底顶语义；STL 单位确认；50–500 mm；目标尺寸到规范化空间换算；预计圈数/最大针数 |
| FR-04 Gauge 与材料参数 | 核心参数是规范化 stitch edge `L`；没有双向 gauge 和材料元数据 | **新建** | `stitchesPer10cm`、`roundsPer10cm`；材料/钩针元数据；横纵异性如何映射到算法；参数变更使结果失效 |
| FR-05 图纸生成 | Remesher 正面实现 STL → stitch patch → CP DSL/JSON/GLTF | **基座复用** | 增加单 yarn/连续螺旋硬门槛；MR/sc/inc/dec/FO 规范输出；round 聚合；稳定错误状态；确定性；算法 profile；真实试钩校准 |
| FR-06 图纸校验报告 | Remesher 桌面版能用 `parse59.js` + Rust debugger 比较 DSL 与内部 JSON | **部分复用** | Web 版目前不可用；新增 CrochetGen Schema/token/针数守恒/MR/FO/孤立针校验；错误/警告/提示分级；错误时禁止可试钩 PDF |
| FR-07 三维预览与误差提示 | 主项目有 stitch graph 3D；Remesher 有输入 STL 和输出 GLTF patch 两套 viewer | **部分复用** | 同坐标叠加、透明度切换、圈层/inc/dec 高亮、轮廓误差指标与高度区间热区、静态降级、性能验收 |
| FR-08 文字图纸与符号图 | Remesher 输出 CP DSL；主项目可输出 SVG chart | **部分复用** | CP DSL 转用户可读逐圈 US instructions；统一术语表；标准符号复核；文字/2D/3D 同步；不能把 WIP chart 当生产级标准图 |
| FR-09 PDF 与 JSON 导出 | 已有内部 JSON、GLTF、SVG、文本、打印视图 | **部分复用** | 新建公共 Pattern Schema 和 adapter；正式 A4 PDF；版本/hash/gauge/材料/警告；多输出一致性；敏感信息规则 |
| FR-10 项目保存与可追溯性 | Remesher 可保存配置和输出文件；前端会保留部分本地设置 | **新建** | 用户项目、对象存储、版本链、生成器版本、内容 hash、结果状态、刷新/登录恢复、旧版本保留 |
| FR-11 试钩反馈 | 无 | **新建** | 反馈表单、版本绑定、授权说明、实际尺寸、阻断圈数、分析数据闭环 |

### 6.1 FR-05 的关键不兼容点

Remesher 是最值得复用的部分，但不能原样宣称满足 FR-05：

1. README 明确说复杂形状可能使用多 yarn 或 sewing edges，而 MVP 要求单根纱线连续螺旋。
2. 输出是 CrochetPARADE DSL 和算法内部 Pattern，不是逐圈用户图纸 Schema。
3. `L` 是规范化边长，不是横向/纵向两维 gauge。
4. `src/api.rs` 中 traversal 未正常结束或 final cleanup 失败时，当前逻辑只写入 Warning，随后仍然构造 Pattern、GLTF 和 DSL 并返回成功对象。参见 [`src/api.rs`](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/src/api.rs)。这直接违反 PRD“失败不得生成看似成功结果”的要求。
5. Remesher TODO 明确提出仍需消除 `HashMap`/`HashSet` 迭代顺序对输出的影响，说明跨平台确定性尚未被项目自身确认。

## 7. P1 复用映射

| P1 能力 | 结论 | 说明 |
|---|---|---|
| 编辑单圈 inc/dec 分布 | **部分复用** | CrochetPARADE 本身是可编辑 DSL 并能重新解析/渲染；但 CrochetGen 需要 round editor、守恒校验和编辑后的全链路一致性 |
| UK 术语 | **新建** | 现有核心主要是 DSL token，不是 US/UK 双术语产品层 |
| Gauge/材料预设 | **新建** | 可参考配置 JSON 保存，但语义数据模型不存在 |
| 轮廓误差热力图与前后对比 | **部分复用** | 有输入/输出 3D viewer 和松紧诊断；没有 PRD 定义的目标轮廓误差计算与对比 UI |
| 公开只读分享与批注 | **新建** | 本地静态应用没有用户、权限、公开链接和评论数据模型 |
| 自动轴向建议 | **部分复用** | 能按 axis 找极值点作为 seed，但没有对不同轴向做可生成性评分并向用户推荐 |

## 8. P2 复用映射

| P2 能力 | 结论 | 说明 |
|---|---|---|
| 自然语言/图片生成 3D | **新建** | 主仓库新增的是英文钩针图纸 → CP DSL translator，不是文本/图片 → 3D |
| 多主体、附件、缝合与装配 | **较强部分复用** | CrochetPARADE 支持多对象和 stitching；Remesher 可多 yarn/seam，但缺面向普通用户的部件拆分和装配说明 |
| 多色、更多针法、前后半针 | **较强部分复用** | 主项目已有颜色和大量 stitch/loop/post 表达；Remesher 的几何生成仍以 sc 为主要目标，需要扩展反向生成算法 |
| 分叉、开放口、非球面拓扑 | **实验性部分复用** | Remesher 可尝试复杂闭合表面；开放曲面在 TODO 中明确为“partially works”，turns 未实现，不能承诺交付 |
| 材料、填充、手劲物理仿真 | **有限参考** | CrochetPARADE 是目标边长驱动的 graph layout，可诊断松紧；不是纱线材料、填充体和个体手劲的高保真物理模拟 |
| 商业排版、水印、销售、授权 | **新建** | 无商业发布、支付、授权和版权工作流；且先要解决 GPL 商业分发路径 |

## 9. 工程成熟度与质量风险

### 9.1 Remesher 测试与 CI

- 源码只发现 **4 个 Rust 单元测试**：3 个测试交互 action script parser，1 个测试 attachment vertex 语义；没有覆盖 STL 解析、几何投影、search/backtracking、zip、closure、DSL 输出或端到端 remesh。
- 仓库没有 `.github` CI。
- 没有固定的 golden model regression suite。
- 本次环境没有安装 Rust/Cargo，因此没有执行编译和运行验证；本报告对运行行为的判断来自源码与官方文档，不应替代 POC 实测。

### 9.2 主 CrochetPARADE 工程形态

- 单体 `index.html`、vendored JS、C++/WASM 为主，没有 npm/cargo 等统一依赖清单。
- 没有自动测试、CI、正式 release 或稳定 API。
- 文件名带 `64` 等内部版本后缀，Remesher desktop validator 又使用 `parse59.js`，暴露出跨仓库 parser 版本同步风险。
- 文档中存在“帮助页可能有错误、只作为 guide 而非 spec”的明确提示。参见 Remesher [README Notes](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/README.md#notes)。

### 9.3 Web 与桌面能力不一致

Remesher README 明确写明 web build 不包含 CrochetPARADE validation；源码中浏览器 runtime 在缺少 Tauri 后端时返回：`CrochetPARADE validation requires Tauri backend in this build.` 参见 [`ui/src/runtime.ts`](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/ui/src/runtime.ts)。

这意味着不能直接把官方静态 Web bundle 当 CrochetGen MVP：最关键的“输出图纸是否与内部 patch 一致”的校验在 Web 产品形态里缺失。

### 9.4 性能与资源风险

- 主 CrochetPARADE 官方说明几万针可能计算几分钟，旧硬件会明显卡顿。
- 主项目 Emscripten 配置允许增长到 4 GB WASM 内存。
- Remesher Web runtime 专门处理 WASM OOM、memory access out of bounds 和 worker 重启，说明大输入资源风险是真实存在的。
- Remesher 未实现 PRD 的 25 MB/50k 面业务上限和服务端资源隔离。

CrochetGen 如果服务端执行，必须增加：文件/面数/节点数限制、CPU/内存/时间预算、进程隔离、取消、队列并发限制、审计日志与恶意样本回归。

## 10. 安全与数据风险

### 10.1 可继承的优点

- CrochetPARADE 和 Remesher Web 版默认在本地浏览器/WASM 计算，模型和图纸无需上传中心服务器；这天然降低隐私和跨租户泄漏风险。
- Remesher browser runtime 对下载路径做了基本 traversal 防护，并为 WASM worker 提供取消/重启能力。

### 10.2 CrochetGen 不能直接继承的部分

- PRD 需要用户项目、登录恢复、版本保存和反馈，这会把本地工具变成多租户服务；原项目没有这套权限和隔离模型。
- `prepare_stl_bytes` 只做基础解析、空 face 检查、包围盒与归一化，没有 PRD 要求的拓扑安全验证，也没有源码级文件大小/面数上限。
- 如果将 parser/remesher 放到服务端，需要防止 CPU/内存耗尽、无限搜索、异常 mesh、超大 JSON/log 和子进程滥用。
- 主仓库 vendored 第三方文件缺少清晰版本/来源锁定，供应链审计难度较高。

## 11. 建议的 CrochetGen 目标架构

```text
CrochetGen Web / API（自建、产品许可）
├── 用户、项目、版本、权限、对象存储
├── OBJ/STL 安全解析与拓扑验证
├── 尺寸、双向 Gauge、材料参数
├── 任务队列、隔离、配额、取消、审计
├── Pattern Schema / PDF / 反馈
└── Generator Adapter
    ├── Remesher Worker（Rust，固定 commit，GPL/商业许可）
    │   ├── normalized STL + algorithm profile
    │   └── internal Pattern + CP DSL + GLTF + logs
    ├── CrochetPARADE Validator（服务端/Tauri 能力移植）
    ├── CrochetGen Invariant Validator（针数、round、MR/FO、单 yarn）
    └── Pattern Converter（内部输出 → CrochetGen versioned JSON）
```

关键边界：

1. **输入先验证，再进 Remesher。**不要让 Remesher 的“假设 watertight”替代产品级预检。
2. **Remesher 只作为候选生成器。**它输出成功不等于 CrochetGen 成功。
3. **生成后双重校验。**先跑 CrochetPARADE graph validator，再跑 CrochetGen 的业务不变量。
4. **Fail closed。**traversal/cleanup warning、multi-yarn、seam、开放 frontier、validator fail 一律先判不可导出，而不是带 warning 继续生成“可试钩 PDF”。
5. **公共 Schema 与开源内部结构隔离。**避免产品 API 被 Remesher 的研究型数据结构锁死。
6. **固定算法 profile。**73 个参数由算法团队管理，用户只看到少量产品参数。

## 12. 建议的落地计划

### Phase A：许可与可行性 POC（先做，1–2 周量级）

- 联系 Svetlin Tassev，确认商业/双重许可意愿、价格、维护支持、Graphviz 例外和第三方权利链。
- 固定两个仓库的 commit，不跟随 `main` 漂移。
- 建立 20 个支持模型 + 10 个拒绝模型，与 PRD Phase 0 数据集一致。
- 在可用 Rust 环境编译 CLI，记录每个模型的成功/失败、耗时、内存、yarn 数、seam 数、frontier 状态和 CP validator 结果。
- 至少试钩球、蛋形、水滴 3 个模型；不能仅看 3D viewer 判断可钩织性。
- 验证 `L` 与横/纵 gauge 的映射；如果无法建立两维 gauge，明确算法改造范围。

**Phase A 退出条件：**

- 许可路径可接受；
- 基准模型中至少 80% 能稳定输出单 yarn、无 seam、validator pass 的候选结果；
- 相同 commit/config/input 重复运行输出语义一致；
- 3 个实物样本无阻断性错误；
- traversal/cleanup 异常可被机器可靠识别并阻止导出。

### Phase B：算法服务化与 Schema 适配

- 优先封装 Rust library/CLI，不移植完整 Remesher React UI。
- 建立稳定 job input/output contract。
- 将所有 warning 结构化为错误码、警告码和诊断位置。
- 新建 Pattern Converter 和 CrochetGen validator。
- 把 CP validator 移到服务端可执行路径，解决 Web build 缺失。
- 建立 golden regression 和跨平台确定性测试。

### Phase C：产品能力

- 自建上传/拓扑预检、尺寸/gauge、结果状态机、项目版本、PDF 和试钩反馈。
- 选择性复用 CrochetPARADE renderer/chart；若许可或模块化成本不合适，基于 CrochetGen Pattern Schema 自建 viewer/chart。
- 只有经过自动校验和实物门槛的结果才允许标记“可试钩”；机器永不自动标记“实物已验证”。

## 13. 决策门槛

建议只有以下问题得到肯定答案，才在 PRD 中写“以 CrochetPARADE 为基座”：

1. 商业许可或 GPL 产品策略是否已确定？
2. Remesher 能否在 MVP 目标模型上稳定输出单 yarn、连续 rounds、无 seam 的结果？
3. 能否把 traversal/cleanup warning 变成明确失败，而不输出误导图纸？
4. 双向 gauge 是否能映射到算法，还是必须修改几何目标函数？
5. CP validator 能否在目标部署形态中运行？
6. 生成结果能否可靠转换成 CrochetGen Pattern Schema 并满足针数守恒？
7. 团队是否愿意承担单维护者、无 release、少测试的长期 fork 维护成本？

如果第 1 项未解决，不应进入生产架构；如果第 2–6 项有两项以上未通过，应把 Remesher 降级为“算法参考/研究原型”，而不是产品基座。

## 14. 推荐写入 PRD 的一句话

在 POC 和许可确认前，建议写：

> CrochetGen Phase 0 将 CrochetPARADE 及 CrochetPARADE Remesher 作为优先技术基线进行验证，重点复用 STL 到 CrochetPARADE 指令的 remeshing、图结构校验和 3D/SVG 可视化能力。是否将其作为生产基座，取决于商业许可、单纱连续圈输出成功率、双向 gauge 适配、失败状态封闭性和实物试钩门槛；未经这些验证，不承诺直接采用其生产代码。

通过 Phase A 后，才改成确定性表述：

> CrochetGen 图纸生成器基于固定版本的 CrochetPARADE Remesher 二次开发；CrochetPARADE 用作图结构校验与可视化运行时。CrochetGen 自建输入拓扑验证、双向 gauge、Pattern Schema、项目版本、PDF、反馈和安全隔离。开源组件的许可、修改披露和源代码提供方式按已批准的法律方案执行。

## 15. 一手来源索引

- [CrochetPARADE 官方仓库](https://github.com/stassev/CrochetPARADE)
- [CrochetPARADE README](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/README.md)
- [CrochetPARADE Manual](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/Manual.md)
- [CrochetPARADE capabilities](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/capabilities.md)
- [CrochetPARADE LICENSE](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/LICENSE)
- [CrochetPARADE node layout documentation](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/docs/node_layout_documentation_v2.md)
- [CrochetPARADE compilation instructions](https://github.com/stassev/CrochetPARADE/blob/06e987b13ccfc94cfdfcebc1fe4664d37d2c6687/compilation_instructions.txt)
- [CrochetPARADE Remesher 官方仓库](https://github.com/stassev/CrochetPARADE_Remesher)
- [Remesher README](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/README.md)
- [Remesher BUILD_AND_RUN](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/BUILD_AND_RUN.md)
- [Remesher TODO](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/TODO.md)
- [Remesher Cargo.toml](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/Cargo.toml)
- [Remesher UI package.json](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/ui/package.json)
- [Remesher backend overview](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/architecture/backend_overview.dot)
- [Remesher backend data model](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/architecture/backend_data_model.dot)
- [Remesher API implementation](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/src/api.rs)
- [Remesher Pattern model](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/src/pattern.rs)
- [Remesher browser runtime](https://github.com/stassev/CrochetPARADE_Remesher/blob/81f921d1ad2a5c2c975589361bd4e971f4c1c2c2/ui/src/runtime.ts)
- [GNU GPL FAQ](https://www.gnu.org/licenses/gpl-faq.en.html)
- [GNU GPLv3 正文](https://www.gnu.org/licenses/gpl-3.0.html)
- [GNU 对 GPL/AGPL 网络服务差异的说明](https://www.gnu.org/licenses/why-affero-gpl.html)

