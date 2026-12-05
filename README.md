# 林间晨鸣阵列声学复核台

把多点离线录音转成能查证的晨鸣候选。设备采集的声音可能迟到、缺测或受回声干扰。工作台保留可信定位、站数不足、几何不良、时差冲突、多个可能片区及禁止搜索区域之间的区别。仓库样本仅含虚构设备和合成声波。

需要 Node.js 22，首次准备运行 `npm ci --ignore-scripts`。构建运行 `npm run build`，测试运行 `npm test`，端到端合成验收运行 `npm run acceptance`。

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

局部反演使用均匀声速、离散二维搜索和固定偏移假设。位置半径来自当前配置下的相近解范围；它不是现场统计置信率。允许区域外的强解用作排查证据。鸣叫相邻合并是复核视图，不能用它计算真实个体数量。
