# 林间晨鸣阵列声学复核台

把多点离线录音转成能查证的晨鸣候选。设备采集的声音可能迟到、缺测或受回声干扰。工作台保留可信定位、站数不足、几何不良、时差冲突、多个可能片区及禁止搜索区域之间的区别。仓库样本仅含虚构设备和合成声波。

需要 Node.js 22，首次准备运行 `npm ci --ignore-scripts`。构建运行 `npm run build`，测试运行 `npm test`，端到端合成验收运行 `npm run acceptance`（含增量值班台场景），增量上传专项验收运行 `npm run staged`。

## 采集文件

输入为 UTF-8 JSON。时间统一为从采集起点计数的采样点，位置为平面米数。顶层包含 `id`、`rate`、`length`、`stations` 与 `blocks`。每台设备登记 `id`、`x`、`y`、`region`，并可登记常量 `offset`、`gain`。块记录 `station`、`start` 和 `pcm` 数组。有符号 16 位整数 `0` 是实测静音，`null` 是缺失。同一公共时间点重复送达的实测必须相同。公共采样索引为设备起点减 `offset`，正值表示设备局部编号偏大。任何单点设备改档应保留原采集单独复核。

配置的 `search` 包含 `west`、`east`、`south`、`north`、`step`，也可包含同字段的矩形 `closures`（不用 `step`）。`frame` 须为 2 的整数次幂，`hop` 控制推进步长；`low`、`high` 以赫兹计，`speed` 以米每秒计。配置 `quorum`、`minimumPairs`、`maximumResidual`、`ambiguityLoss` 和 `separation` 分别控制站数、有效测量数、样本残差、相近解释和片区分离尺度。

## 复核工作流

1. `inspect` 查看每设备已知样本、缺口和冲突。 `wave-window`、`noise` 与 `spectrogram` 查看某处原始覆盖和频带。
2. `analyze --full` 可查看候选、互相关峰、闭环残差、定位支撑和晨鸣段。 `event` 只打开一项， `explain` 核对指定位置与实测时差。正时差表示 `peer` 相对 `station` 晚到。
3. `calibrate` 根据已知位置的参考声给出固定时钟偏移建议。参考条目使用 `id`、`position`、`start`、`length`、`use`。拟合和核查使用互不重叠的窗口，命令仅给出建议；应用前应保留上一采集。 `check-beacons` 在核查参考点上回读位置误差。
4. `review` 用互不重叠的时间区间标注核对漏检、待核和错误片区，`compare` 用原采集比较配置。标注为 `id`、`start`、`end`，可含 `position`。 `dropout` 固定现有候选的设备组、剔除部分测量后复查脆弱性。
5. `save`、`read`、`list` 管理带摘要的报告。相同名称重复保存只接受相同内容，参数变化请另用名称。 `check-pairs` 从原采集复算一个候选的配对。 `compare-reports` 比较同一采集的两份分析。 `regions` 和 `csv` 输出便于归档的片区和表格。

执行 `node dist/src/cli.js --help` 查看所有参数。 `npm run acceptance` 会在临时目录生成输入并由实际 CLI 完成检测、查询、保存、重开及错误校验。

## 增量上传、站点声明与冻结

值班台支持站点分批交错上传，不必等完整采集文件：每个更新是一个 JSON，含 `id`、可选 `at`/`kind`/`note`、`blocks`（与采集文件同构的块）与 `declarations`。研究对象文件 `study.json` 只登记 `id`、`rate`、`length` 与 `stations`（含 `offset`），配置仍用既有 `profile.json`。

- `staged-init --desk DIR --study FILE --profile FILE` 建立值班台目录（`desk.json` 哈希链账本、`frozen/` 与 `reviews/` 工件目录）。
- `staged-step --desk DIR --update FILE` 接收一批块/声明：用累计块重建时间线并跑同一套 `scan→associate→evaluate`，把当前事件与候选谱系对齐；跨传输缝的尾段与下一块强峰在时间邻接（`episodeGap`）、共用设备不少于 `quorum`、定位相容（`separation*2`）时自动桥接合并，链接留存峰证据。每个候选只保留最近 8 条阶段轨迹，块证据与冻结证据完整保留。
- 声明 `{station, through}` 的 `through` 是**站点本地采样坐标的不含边界**，公共边界按 `publicThrough = through - station.offset` 换算；站点声明到达次序与边界均可不同。
- `staged-freeze --desk DIR --candidate ID` 执行冻结门：候选各片必须全部 `located` 且相互一致；每个支撑站都要有不早于候选所需的声明。所需公共末端按“检测端−传播样本反推声源端，再加传播、分析窗余量 `min(frame, 最大站间传播+hop)` 与钟余量 `ceil(hop/4)`”核算，采样时钟偏移与传播延迟都计入 `decision.checks`。不满足时返回 `ok:false` 与逐条阻挡原因，不产生冻结。
- 冻结成功后写入不可变 `frozen/frz-<candidate>.json`：完整事件/时差/闭环/定位快照、冻结时点全部站点声明、各设备样本指纹、块哈希、profile 哈希、时间线 source 与记录摘要；同一候选重复冻结幂等返回原记录。`staged-show --candidate` 可查候选与冻结承诺，`staged-ledger` 输出哈希链、计数、链接、异常与复核记录。
- 若新补报块的公共区间穿透了某站**更早声明**的已上传范围（且带来旧块未覆盖的样本），`staged-step` 自动登记 `anm-N` 异常及其关联（声明、引用该承诺的冻结记录、新候选、复核单），并开立 `rev-N` 独立复核记录；已冻结结果字节级不变。
- `staged-review-run --desk DIR --review ID` 在追加后的累计材料上同口径复算：校验冻结摘要、按冻结分组重算全部配对时差并逐项比对、复核定位位移，再给出对照与跟进结论，写入 `reviews/rev-N.json`。
- `staged-compare --desk DIR --data FULL --profile FILE` 把值班台候选谱系与完整材料的一次性 `evaluate` 结果按事件身份、定位状态、位置容差与 episode 合并视图对照。

`npm run staged` 用两组设备（西侧 alder/willow、东侧 maple/oak）交错上传一段横跨两块的合成长鸣：第 1 块轮次后中间初判为 C1 已定位 `(8,11)`、跨缝 C2 尾段待核；第 2 块轮次把 `call-alder-2048` 与强峰 `call-alder-2944` 合并为 `(14,13)` 的同一候选；四条声明错开到达使冻结逐级受阻，齐备后冻结 `frz-cand-01`、`frz-cand-02`；随后一段超出声明边界的 willow 晚到录音只登记单站待核候选，一段落在 maple 原声明 `[0,7200)` 内的补报触发 `anm-1` 与 `rev-1` 独立复核；最终与完整材料一次性运行（5 事件、4 晨鸣段）同口径一致。

局部反演使用均匀声速、离散二维搜索和固定偏移假设。位置半径来自当前配置下的相近解范围；它不是现场统计置信率。允许区域外的强解用作排查证据。鸣叫相邻合并是复核视图，不能用它计算真实个体数量。
