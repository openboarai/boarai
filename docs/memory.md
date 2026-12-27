> **English** | [简体中文](memory_zh.md)

# Memory System (core/memory)

The synaptic memory mesh: pod storage, synapse retrieval, weaving, consolidation, reincarnation, idle-time distillation and candidate review.

## Layering

`MemoryProvider` (replaceable retrieval contract) → `SynapticMeshProvider` (the default pod + synapse implementation) → `MemoryManager` (orchestration facade; it no longer implements retrieval itself). The domain keeps its biological vocabulary: pod, synapse, weave.

## Modules

| File | Responsibility |
|------|----------------|
| `manager.py` | Subsystem orchestration facade (entries such as `soft_delete_entry`) |
| `provider.py` | Replaceable retrieval backend contract |
| `synaptic_mesh.py` | Pod + synapse retrieval backend (where the original memory implementation landed) |
| `pod_store.py` | Pod persistence, path resolution and concurrency control |
| `tag_index.py` | Pure JSON inverted index for semantic retrieval |
| `types.py` | Data types |
| `weaver.py` | `MemoryWeaver` fusion engine |
| `consolidation.py` | `ConsolidationEngine` memory self-evolution |
| `reincarnation.py` | `ReincarnationEngine` memory lifecycle management |
| `distill_worker.py` | Background idle-time distillation from trashed sessions/agents, with retry caps and distillation marks |
| `lesson.py` | Optional diagnostics. Failed runs do not publish memories. |
| `events.py` | Memory-domain event constants |

## Key contracts

- **Deletion defaults to soft delete**: memory entries go through the recycle bin (30-day TTL); hard deletes are forbidden; distillation consumes trash entries (trash_id threads through), and after the retry cap a `failed` mark is set instead of looping forever.
- The memory event family `memory.stored/deleted/accessed`, `memory.synapse.created/removed/orphaned/redirected`, `memory.consolidation.done`, `memory.insight.generated`, `memory.pod.recycled/marked`, `memory.reap.done`, `memory.skill.forge_request` is fully registered in the event catalogue.
- Background work (distillation/consolidation) runs in idle windows and never inside a conversation turn's hot path.

## Learning

Settings → Sessions → Learning configures skills and memories independently. Both default to cautious. Manual responds only to explicit requests. Cautious honors explicit requests and queues eligible suggestions. Autonomous can publish independently reviewed new procedures or preferences supported by at least three distinct conversations. Proposed skill edits always require approval.

Ordinary session deletion never promotes memories. Distillation can propose an insight for review within the original user or project scope. Forget removes newly learned memories sourced solely from the deleted session. The learning journal lives under learning/review.json outside active stores. The optional offline command `py -m boarai.core.learning_audit --data-dir <directory>` prints review flags without editing existing data.

## Management and recovery

- The access-gated WebUI manages the whole instance. Its memory view defaults to all live pods, with a pod selector, type and text filters, matching counts and 50 entries per page. Substring search covers topics, content and tags. Type counts reflect scope and text, with sorting by update time or importance. Chat recall searches all authorized scopes in one call by default. Consolidation defaults to global when no specific pod is selected. Chat tools enforce the same session-derived scopes for live memory and memory in trash.
- Shared titles flag possible conflicts for review. Consolidation preserves approved learning records and moves other pruned entries to trash first. Failed writes and conflicting restores preserve the original copy. Startup re-indexes intact orphaned memory payloads.
- Distillation loads the active branch from the session's JSONL journal and supports the corresponding legacy JSON transcript. No eligible statements yields an empty result. Read errors retry. Restored or forgotten sessions no longer generate proposals. Opt-outs, turn-only facts and uncertain statements are excluded. Approval writes to the originating user or project scope.
- Forget can be retried by session ID. It removes unmodified, single-source learning entries and reports retained manual edits in preserved_edits. A durable undo record protects interrupted memory approvals. Startup and subsequent journal mutations roll back incomplete writes and stop on conflicting edits.
- Mount lifetimes start at creation. Explicit edits, deletion and expiry invalidate cached memory for subsequent turns. Previously sent messages remain unchanged.
