# 有界内存 / 句柄的稳定外排序

同一份确定性数据集，只改内存与文件句柄预算，观察运行段数量、归并层数、磁盘写入放大，以及相同键是否保持原先的到达顺序。
失败会停在**具名阶段**，绝不返回看似正确的片段。

```
npm install                # 只有 UI 端到端测试需要 Playwright
npm test                   # 引擎 / 失败路径 / 预算对照 的 node:test 套件
npm run serve              # http://127.0.0.1:4317 运行页
npm run sort -- --count 50000 --memoryMB 0.2 --handles 4 --out /tmp/sorted.jsonl
npm run sweep              # 复跑 docs/budget-matrix.{json,csv}
npm run strategy           # 复跑 docs/strategy-compare.{json,md}
npm run measure-memory     # 用 --expose-gc 校准内存估算模型
npm run test:ui            # Playwright 打开真实页面逐项检查（需要已安装 chromium）
```

## 保证

1. **稳定性与分段方式无关。** 每条输入记录带一个全局唯一的到达序号 `seq`。排序键是 `(key, seq)`：
   在 chunk 内排序、每一层中间归并、最终归并都用同一个比较器；发布前还会从磁盘重新读取输出再验证一遍。
   同键记录因此总是按到达顺序出现——无论分成 2 段还是 500 段，无论 `auto-fit` 还是 `fixed-records`。
   实测结果见 `docs/strategy-compare.md`：四种可行分段方式的输出**逐字节相同**，且与内存内 `(key, arrival)` 排序完全一致；
   第五种（固定 40,000 条/段）因为单段估算内存超预算，在 `generate-runs` 以 `chunk-exceeds-memory-budget` 失败。
2. **文件句柄是硬上限。** 所有 reader/writer 都从同一个 `HandlePool` 里取句柄，容量是
   `handleBudget - reservedHandles`；归并扇入就是 `capacity - 1`（留一个给写入方）。所以池子永远不会被超额使用；
   Linux 上还会独立采样 `/proc/self/fd`，把真实进程描述符峰值写进报告。
3. **不完整分段不会被当成"短一点的正确结果"。** 每个运行段都有 header magic、footer magic、footer 校验和以及
   覆盖整个 body 的 CRC32。读到被截断/翻转字节的段会在 `validate-runs` 以 `run-truncated` / `run-corrupt` 失败；
   失败时输出临时文件、所有运行段与中间文件都会被删除，`externalSort` 抛出的 `SortFailure` 附带
   `partialReport`（失败前产出了什么）和 `partialOutputRemoved: true`。
4. **发布前回读。** 合并结果先写到 `<out>.tmp`，再用流式（O(1) 内存）读一遍：重算记录数、记录集合摘要、
   键单调性、同键到达顺序，只有全部通过才 `rename` 成正式输出。

## 阶段

| 阶段 | 做什么 | 典型失败 |
|---|---|---|
| `plan` | 校验预算，推导 chunk 字节上限与归并扇入 | `invalid-memory-budget`、`handle-budget-too-small`、`invalid-chunk-records` |
| `generate-runs` | 按到达顺序读源，切段、段内排序、封缄 | `invalid-source-record`、`record-exceeds-maximum`、`chunk-exceeds-memory-budget` |
| `inject-faults` | 仅演示用：截断/翻转最后一个运行段 | `fault-target-missing`、`unknown-fault` |
| `validate-runs` | 打开每个段，核对封条并按需重算 CRC | `run-truncated`、`run-corrupt`、`run-record-count-mismatch` |
| `merge` | 按扇入做 k 路归并，必要时多趟 | `handle-budget-exceeded` |
| `finalize` | 发布前检查条数、集合摘要、单调、稳定 | `record-count-mismatch`、`record-set-mismatch`、`duplicate-order-unstable` |
| `verify-output` | 从磁盘回读临时输出再验一遍，然后 rename | `output-line-not-json`、`keys-not-monotonic`、`duplicate-order-unstable` |

## 分段策略对稳定性的影响

分段只决定「哪些记录一起进入内存排序」，不决定「同键谁先谁后」。

- `auto-fit`：按估算保留堆字节数封口（预算的 90%），一段写满就落盘。段大小自适应记录宽度。
- `fixed-records`：固定每段 N 条记录，但仍受同一个内存上限约束；超了就在 `generate-runs` 以
  `chunk-exceeds-memory-budget` 失败，而不是悄悄超出预算。

同键记录可能被切到不同段里；但每段内部按 `(key, seq)` 排好，归并时堆的比较器仍是 `(key, seq)`，
所以跨段的同键顺序依然按 `seq`。**改变分段方式只会改变段数 / 层数 / 写放大，不会改变同键顺序。**
反例也实现了：把 `tieBreak` 设为 `none`（只按键比较）会真的打乱同键顺序，并在 `verify-output`
以 `duplicate-order-unstable` 拒绝发布——这正是稳定比较器存在的理由。

## 预算对照（可复跑）

`docs/budget-matrix.{json,csv,md}` 固定同一份 120,000 条记录、seed 20261127、keySpace 900、20 B payload 的数据集，
只改内存（0.5 / 1 / 2 / 4 / 8 / 16 MB）与句柄（4 / 8 / 16）。字节量、段数、层数在同一数据集与预算下是确定的；
`wallMs` 只作参考。重跑：`npm run sweep`（`SWEEP_COUNT=...` 可换数据量）。

要点（完整表格见文末）：

- 内存 0.5 MB、句柄 4（扇入 2）：52 段、6 层、写放大 **6.77×**——段太小，同样的数据被反复读写。
- 内存 16 MB：2 段、1 层、写放大 **1.77×**，但单段估算内存已达 14.4 MB，离 16 MB 预算很近。
- 同内存下句柄越多，扇入越大、层数越少：0.5 MB 时 4→8→16 个句柄把层数从 6 降到 3 再到 2。
- 所有行的 `handlesPeak` 都 ≤ 预算，`stable` 都为真。

内存估算模型是 `144 + 1.12·keyBytes + 1.12·lineBytes`，用 `npm run measure-memory` 实测校准：
五种记录形状下估算/实测比值 1.12–1.37，全部**高估**，所以按估算封口的 chunk 不会真的超出预算。

## 运行页

`npm run serve` 后打开 http://127.0.0.1:4317：

- 改记录数、内存预算、句柄预算、分段策略、键域、重复键排序、故障注入与种子，点“运行排序”。
- 阶段时间线逐步显示七个具名阶段；失败时停在发生的那一个，后面的标为跳过。
- 运行段条带、归并层树、写入放大 / 峰值内存 / 句柄峰值 KPI 都来自这次运行的服务端报告。
- “读取输出文件”会真的从已发布的输出里读取开头若干行，并给出重复键组（展示到达序号，验证顺序）与跨键采样。
- “运行对照矩阵”会在服务端把预算矩阵真跑一遍，画成写放大柱状图；点柱或表格行可把预算回填到表单。

## 目录

```
src/engine/   sorter.js  阶段化外排序；runFile.js 封缄格式；handles.js 句柄池；
              cost.js 内存估算；heap.js 归并堆；dataset.js/source.js 确定性数据源
src/ui/       运行页（原生 HTML/CSS/JS，无框架）
scripts/      serve.mjs / sort-cli.mjs / budget-sweep.mjs / strategy-compare.mjs / measure-memory.mjs
test/         node:test 套件 + Playwright UI 检查
docs/         预算矩阵与分段策略对照的可复跑产物
```
