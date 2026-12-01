# Analysis Snapshot v1

JSON 导出与历史记录使用相同的[机器可读 Schema](<schema/analysis-snapshot-v1.json>)。读取器先检查 `format`、`schemaVersion` 和记录 ID，再验证类型、图层映射、状态和数值。不支持的版本会在历史记录页列出，原文件可用相应版本重新打开。

每次主动保存生成一个 128 位随机 ID。`analyzedAt` 为分析启动时间，`savedAt` 为捕获当前探针和排序的时间，均使用带时区的 ISO 8601 格式。工程名和图层名按原样记录。已保存工程用规范化 Windows 路径的 SHA-256 作为 `project.key`，未保存工程为 `null`。另存为或移动后的工程使用不同标识。同一路径下替换成另一份工程的情况无法仅凭路径识别，请在比较前核对工程来源。

## 指标与时间

- `parameters.region` 使用图像左上角起算的像素坐标，右、下边界不含在区域内。`null` 表示全画面。未产生可采样画面的失败记录也使用 `null`。
- `metrics.meanAbsoluteDifference` 与 `maximumDifference` 量程均为 0–255。`changedPixelRatio` 量程为 0–1，分子 `changedPixels` 只统计最大通道差严格大于阈值的像素。`pixelCount` 为当前取样像素数。
- `layers[].id` 为 AE 稳定图层 ID。`rank` 从 1 起算。`zero` 必须有实测指标且最大差为零；未分析、排除、失败、取消和不确定均用空指标、空名次。`failed`、`uncertain` 和 `cancelled` 表示候选所属批次的结果，具体原因见记录的 `errors`。
- `performance.elapsedMs` 是面板从启动到本轮分析结束实测的毫秒数。`plannedFrames` 为基准加候选数量，`completedFrames` 为已处理数量。动态表达式额外对照渲染可能增加实际 AE 调用次数。

## 存储与导出

每个 `pt-<ID>` 子目录包含 `snapshot.json`。勾选保留图像后，当前所选图层的 `heatmap-<图层ID>.png` 或 `difference-<图层ID>.png` 随附在同一目录。`evidence` 列出图像类型与图层 ID。默认仅保存元数据。历史记录中可导出已保留的图像。实时分析还可导出全分辨率原图和消融并排图，左侧为基准，右侧为所选图层消融后。

HTML 可独立打开，实时分析报告嵌入所选图层的热力图。归档元数据快照导出报告时会注明未保存热力图。CSV 使用 UTF-8 BOM、英文列名、带引号的文本和原始数值，未知指标为空。图层名可能触发表格公式时会加单引号。分享 HTML、JSON、CSV 或 PNG 前可在本机检查工程名、图层名、错误文字和画面内容。

## 比较条件

同一已保存工程、合成 ID、时间点、帧率、起始时间、分辨率、像素宽高比、取样范围及阈值匹配时，按稳定图层 ID 对齐具有真实指标的行。重命名或重排图层保留映射。任一方没有测量值，该行差值留空。名次变化还要求双方完成分析、候选集合和排序方式一致。总耗时比较要求候选集合、运行完成状态及产品和 AE 版本一致。名次差值为 B 减 A，负值表示名次升高。
