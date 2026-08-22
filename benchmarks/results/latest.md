# CrochetGen Phase 0 基准结果

生成时间：2026-08-21T16:16:21.869Z

通过条件：Remesher 无致命 warning、单线、零 sewing seam、所有 loop 闭合、CrochetPARADE validator 通过。

摘要：3/3 个模型至少有一个可用 profile；14/18 个模型/profile 组合通过全部门槛。

| 模型 | Profile | 次数 | 耗时 ms | L | 面数 | Yarn | Seam | Loop/未闭合 | Validator | 候选 | SHA-256 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| drop | 01-auto-ccw-top-x | 1 | 4208 | 0.04000000074340648 | 4922 | 1 | 2 | 2/0 | PASS | FAIL | ecbbea537c3e |
| drop | 01-auto-ccw-top-x | 2 | 4196 | 0.04000000074340648 | 4922 | 1 | 2 | 2/0 | PASS | FAIL | ecbbea537c3e |
| drop | 02-auto-cw-top-x | 1 | 4135 | 0.04000000074340648 | 4914 | 1 | 0 | 1/0 | PASS | PASS | 42ae86974769 |
| drop | 02-auto-cw-top-x | 2 | 4389 | 0.04000000074340648 | 4914 | 1 | 0 | 1/0 | PASS | PASS | 42ae86974769 |
| drop | 03-auto-ccw-bottom-x | 1 | 4248 | 0.04000000074340648 | 4946 | 1 | 0 | 1/0 | PASS | PASS | deafdcc9acf7 |
| drop | 03-auto-ccw-bottom-x | 2 | 4158 | 0.04000000074340648 | 4946 | 1 | 0 | 1/0 | PASS | PASS | deafdcc9acf7 |
| drop | 04-auto-ccw-side-y | 1 | 6082 | 0.04000000074340648 | 4910 | 1 | 3 | 1/0 | PASS | FAIL | 480d6fcad009 |
| drop | 04-auto-ccw-side-y | 2 | 6118 | 0.04000000074340648 | 4910 | 1 | 3 | 1/0 | PASS | FAIL | 480d6fcad009 |
| drop | 05-coarse-ccw-top-x | 1 | 1792 | 0.05 | 3144 | 1 | 0 | 1/0 | PASS | PASS | 4ee808418a31 |
| drop | 05-coarse-ccw-top-x | 2 | 1734 | 0.05 | 3144 | 1 | 0 | 1/0 | PASS | PASS | 4ee808418a31 |
| drop | 06-fine-ccw-top-x | 1 | 13930 | 0.0333333333 | 7102 | 1 | 0 | 1/0 | PASS | PASS | 4cb99c63957c |
| drop | 06-fine-ccw-top-x | 2 | 18533 | 0.0333333333 | 7102 | 1 | 0 | 1/0 | PASS | PASS | 4cb99c63957c |
| egg | 01-auto-ccw-top-x | 1 | 5847 | 0.039999998324799044 | 5238 | 1 | 0 | 1/0 | PASS | PASS | 62d41fe63601 |
| egg | 01-auto-ccw-top-x | 2 | 5412 | 0.039999998324799044 | 5238 | 1 | 0 | 1/0 | PASS | PASS | 62d41fe63601 |
| egg | 02-auto-cw-top-x | 1 | 5356 | 0.039999998324799044 | 5236 | 1 | 0 | 1/0 | PASS | PASS | fa093a9f8d02 |
| egg | 02-auto-cw-top-x | 2 | 5350 | 0.039999998324799044 | 5236 | 1 | 0 | 1/0 | PASS | PASS | fa093a9f8d02 |
| egg | 03-auto-ccw-bottom-x | 1 | 5406 | 0.039999998324799044 | 5248 | 1 | 0 | 1/0 | PASS | PASS | 1e4f860b83be |
| egg | 03-auto-ccw-bottom-x | 2 | 5227 | 0.039999998324799044 | 5248 | 1 | 0 | 1/0 | PASS | PASS | 1e4f860b83be |
| egg | 04-auto-ccw-side-y | 1 | 6910 | 0.039999998324799044 | 5234 | 1 | 4 | 3/0 | PASS | FAIL | ade11db54811 |
| egg | 04-auto-ccw-side-y | 2 | 6457 | 0.039999998324799044 | 5234 | 1 | 4 | 3/0 | PASS | FAIL | ade11db54811 |
| egg | 05-coarse-ccw-top-x | 1 | 1725 | 0.05 | 3356 | 1 | 0 | 1/0 | PASS | PASS | 2030f2eafbf6 |
| egg | 05-coarse-ccw-top-x | 2 | 1823 | 0.05 | 3356 | 1 | 0 | 1/0 | PASS | PASS | 2030f2eafbf6 |
| egg | 06-fine-ccw-top-x | 1 | 24052 | 0.0333333333 | 7590 | 1 | 0 | 1/0 | PASS | PASS | dd1d5bee31ee |
| egg | 06-fine-ccw-top-x | 2 | 23556 | 0.0333333333 | 7590 | 1 | 0 | 1/0 | PASS | PASS | dd1d5bee31ee |
| sphere | 01-auto-ccw-top-x | 1 | 5664 | 0.03999999928207074 | 5436 | 1 | 0 | 1/0 | PASS | PASS | 4140bc8c69ad |
| sphere | 01-auto-ccw-top-x | 2 | 5757 | 0.03999999928207074 | 5436 | 1 | 0 | 1/0 | PASS | PASS | 4140bc8c69ad |
| sphere | 02-auto-cw-top-x | 1 | 6112 | 0.03999999928207074 | 5446 | 1 | 0 | 1/0 | PASS | PASS | 8b546af3ad41 |
| sphere | 02-auto-cw-top-x | 2 | 6193 | 0.03999999928207074 | 5446 | 1 | 0 | 1/0 | PASS | PASS | 8b546af3ad41 |
| sphere | 03-auto-ccw-bottom-x | 1 | 5765 | 0.03999999928207074 | 5438 | 1 | 0 | 1/0 | PASS | PASS | 7967caf50838 |
| sphere | 03-auto-ccw-bottom-x | 2 | 5953 | 0.03999999928207074 | 5438 | 1 | 0 | 1/0 | PASS | PASS | 7967caf50838 |
| sphere | 04-auto-ccw-side-y | 1 | 5855 | 0.03999999928207074 | 5434 | 1 | 0 | 1/0 | PASS | PASS | 3af7d9792381 |
| sphere | 04-auto-ccw-side-y | 2 | 5935 | 0.03999999928207074 | 5434 | 1 | 0 | 1/0 | PASS | PASS | 3af7d9792381 |
| sphere | 05-coarse-ccw-top-x | 1 | 1953 | 0.05 | 3456 | 1 | 0 | 1/0 | PASS | PASS | 428c3c33e753 |
| sphere | 05-coarse-ccw-top-x | 2 | 1828 | 0.05 | 3456 | 1 | 0 | 1/0 | PASS | PASS | 428c3c33e753 |
| sphere | 06-fine-ccw-top-x | 1 | 23348 | 0.0333333333 | 7826 | 1 | 0 | 1/0 | PASS | PASS | 8d466d9352af |
| sphere | 06-fine-ccw-top-x | 2 | 18857 | 0.0333333333 | 7826 | 1 | 0 | 1/0 | PASS | PASS | 8d466d9352af |

## 确定性

- drop/01-auto-ccw-top-x: PASS
- drop/02-auto-cw-top-x: PASS
- drop/03-auto-ccw-bottom-x: PASS
- drop/04-auto-ccw-side-y: PASS
- drop/05-coarse-ccw-top-x: PASS
- drop/06-fine-ccw-top-x: PASS
- egg/01-auto-ccw-top-x: PASS
- egg/02-auto-cw-top-x: PASS
- egg/03-auto-ccw-bottom-x: PASS
- egg/04-auto-ccw-side-y: PASS
- egg/05-coarse-ccw-top-x: PASS
- egg/06-fine-ccw-top-x: PASS
- sphere/01-auto-ccw-top-x: PASS
- sphere/02-auto-cw-top-x: PASS
- sphere/03-auto-ccw-bottom-x: PASS
- sphere/04-auto-ccw-side-y: PASS
- sphere/05-coarse-ccw-top-x: PASS
- sphere/06-fine-ccw-top-x: PASS
