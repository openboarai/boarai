> [English](memory.md) | **简体中文**

# 记忆系统（core/memory）

突触记忆网格：pod 存储、突触检索、融合、巩固、转生、闲置蒸馏与候选审核。

## 分层

`MemoryProvider`（可替换检索契约）→ `SynapticMeshProvider`（pod + 突触的默认实现）→ `MemoryManager`（编排门面，自身不再实现检索）。领域保留生物学词表：pod、synapse、weave。

## 模块构成

| 文件 | 职责 |
|------|------|
| `manager.py` | 子系统编排门面（`soft_delete_entry` 等入口） |
| `provider.py` | 可替换的检索后端契约 |
| `synaptic_mesh.py` | pod + 突触检索后端（原始记忆实现的落点） |
| `pod_store.py` | pod 持久化、路径解析与并发控制 |
| `tag_index.py` | 纯 JSON 倒排索引（语义检索） |
| `types.py` | 数据类型 |
| `weaver.py` | `MemoryWeaver` 融合引擎 |
| `consolidation.py` | `ConsolidationEngine` 记忆自演化 |
| `reincarnation.py` | `ReincarnationEngine` 记忆生命周期管理 |
| `distill_worker.py` | 后台闲置蒸馏：从进回收站的会话/角色提炼记忆，带重试上限与蒸馏标记 |
| `lesson.py` | 可选诊断工具。失败任务不再写长期记忆 |
| `events.py` | 记忆域事件常量 |

## 关键契约

- **删除默认软删除**：记忆条目经回收站（TTL 30 天），禁止硬删；蒸馏以回收站条目为输入（trash_id 贯穿），失败重试到上限后打 `distill_failed` 标记而不是无限循环。
- 记忆事件族 `memory.stored/deleted/accessed`、`memory.synapse.created/removed/orphaned/redirected`、`memory.consolidation.done`、`memory.insight.generated`、`memory.pod.recycled/marked`、`memory.reap.done`、`memory.skill.forge_request` 全部登记在事件目录。
- 后台工作（蒸馏/巩固）在闲置时段跑，绝不进会话 turn 热路径。

## 自我学习

在「设置 → 会话 → 自我学习」分别设置技能与记忆。两者默认审慎。手动只响应明确请求。审慎允许直接保存用户明确陈述的长期要求，其余符合条件的建议等待审核。自主模式下，新的通用技能或重复偏好需要至少三个独立会话的支持和模型复审。自动提出的技能修改始终需要确认。

- 自动提炼仅检查最后一次用户请求之后的执行证据。测试输出需要来自成功的验证工具。工具失败次数、轮数、压缩摘要和已有记忆均不能作为成功证据。
- 用户和项目使用独立的共享 pod。项目依赖会话工作区，用户依赖渠道身份。缺少工作区时项目记忆限制在会话内。WebUI 和 CLI 各自缺省使用本地身份，其他渠道缺少身份时限制在会话内。
- 普通删除只移到回收站。蒸馏删除可以产生需要审核的全局候选。遗忘同时移除仅来自该会话的新增学习记忆，保留已有技能和没有来源记录的历史记忆。
- 候选和审批记录存放在数据目录的 learning/review.json，独立于正式记忆和技能索引。拒绝会丢弃候选正文。撤销前会检查当前内容，避免覆盖后续修改。
- 可选的只读审查命令为 `py -m boarai.core.learning_audit --data-dir <数据目录>`。它按行输出 JSON，标记重复、可能冲突、疑似临时内容和来源不明确的条目。它不会调用模型或修改文件，提示只供人工复核。
