"""
MemoryWeaver — the fusion engine for the Synaptic Memory Mesh.

Responsibilities:
1. During prompt assembly, scan active synapses for current context
2. Multi-route parallel retrieval from mounted pods
3. Cross-pod deduplication with conflict resolution
4. Token budget enforcement
5. Proactive memory push (high-relevance unsolicited recall)
6. Staging area preview with verification watermark
"""

import asyncio
import json
import logging
from datetime import datetime
from collections import Counter
from typing import Any, Dict, List, Optional, Set
from dataclasses import dataclass, field

from ..event import Event, get_event_bus, publish_event
from ..prompt.token_counter import count_tokens
from ..runtime.lru import BoundedMap
from .types import MemoryEntry, MemoryQuery, MemorySynapse, EntryType
from .events import MEMORY_ACCESSED, PROMPT_ZONE3_ASSEMBLING, PATTERN_RESONANCE

logger = logging.getLogger(__name__)


@dataclass
class WeaveResult:
    """Result of a weave operation."""
    knowledge_text: Optional[str] = None
    token_estimate: int = 0
    entries_used: int = 0
    sources: List[str] = field(default_factory=list)
    conflicts_resolved: int = 0


class MemoryWeaver:
    """Memory fusion engine — compiles multi-source memories into a Knowledge Horizon."""

    def __init__(self, manager=None):
        self._manager = manager
        self._last_conflicts = 0  # Counter for conflicts resolved in last weave
        self._cache: BoundedMap[str, Dict[str, Any]] = BoundedMap()  # context → weave cache entry
        self._frozen: set = set()  # contexts frozen at session start (v1.5)

    def set_manager(self, manager) -> None:
        """Set the MemoryManager instance (lazy injection)."""
        self._manager = manager

    def invalidate_learning(self):
        """Approvals, corrections and revocations invalidate frozen prompt prefixes."""
        self._cache.clear()
        self._frozen.clear()

    def freeze_context(self, context: str) -> None:
        """Freeze the current weave result for a context (v1.5 session semantics)."""
        self._frozen.add(context)

    def unfreeze_context(self, context: str) -> None:
        """Remove a context from the frozen set (used by tests / reload)."""
        self._frozen.discard(context)

    def is_frozen(self, context: str) -> bool:
        """Whether a context is frozen (session prefix locked)."""
        return context in self._frozen

    def release_context(self, context: str) -> None:
        """Drop every per-context entry when a session ends."""
        self._frozen.discard(context)
        self._cache.pop(context, None)

    def release_session(self, session_id: str) -> None:
        """Release both the default and role-specific horizons."""
        prefix = f"session:{session_id}"
        for key in self._frozen.union(self._cache):
            if key == prefix or key.startswith(prefix + ":role:"):
                self.release_context(key)

    def _matches_filter(self, entry: MemoryEntry, synapse: MemorySynapse) -> bool:
        """Check if an entry matches a synapse's filter rules."""
        filters = synapse.filters
        if not filters:
            return True

        # Tag filter
        if "tags" in filters:
            required_tags = filters["tags"]
            if not any(t in entry.tags for t in required_tags):
                return False

        # Entry type filter
        if "entry_types" in filters:
            if entry.entry_type not in filters["entry_types"]:
                return False

        # Importance filter
        if "min_importance" in filters:
            if entry.importance < filters["min_importance"]:
                return False

        return True

    def _resolve_conflict(self, entries: List[MemoryEntry]) -> List[MemoryEntry]:
        """Resolve conflicts: same topic, different content."""
        self._last_conflicts = 0
        if len(entries) < 2:
            return entries

        # Group by topic (case-insensitive)
        groups: Dict[str, List[MemoryEntry]] = {}
        for e in entries:
            key = e.topic.lower().strip()
            if not key or key == "reviewed insight" or e.metadata.get("learning_id"):
                key = e.entry_id
            groups.setdefault(key, []).append(e)

        resolved = []
        self._last_conflicts = 0

        for topic, group in groups.items():
            if len(group) == 1:
                resolved.append(group[0])
                continue

            # Detect conflict: different content
            contents = set(e.content.strip().lower() for e in group)
            if len(contents) == 1:
                resolved.append(group[0])
                continue

            # Conflict! Resolve by score × recency
            self._last_conflicts += 1
            scored = []
            for e in group:
                # Parse time for tiebreaker
                try:
                    t = datetime.fromisoformat(e.updated_at or e.created_at).timestamp()
                except Exception:
                    t = 0
                score = e.importance * 10 + (t / 1e10)  # Importance-dominant, time as tiebreaker
                scored.append((score, e))

            scored.sort(key=lambda x: x[0], reverse=True)
            import copy
            winner = copy.deepcopy(scored[0][1])

            # Mark conflict in winner's metadata
            winner.metadata["conflict_resolved"] = True
            winner.metadata["conflict_sources"] = [e.entry_id for _, e in scored[1:]]
            resolved.append(winner)

        return resolved

    def _calculate_adjusted_score(
        self, entry: MemoryEntry, synapse: MemorySynapse, turns_elapsed: int = 0
    ) -> float:
        """Calculate adjusted importance score with decay."""
        current_weight = synapse.current_weight(turns_elapsed)
        # Time decay: halflife = 72 hours
        try:
            updated = datetime.fromisoformat(entry.updated_at or entry.created_at)
            hours_elapsed = (datetime.now() - updated).total_seconds() / 3600
            time_decay = 2 ** (-hours_elapsed / 72)  # e^(-hours/72) ≈ 2^(-hours/72 * 1.44)
        except Exception:
            time_decay = 1.0

        return entry.importance * current_weight * time_decay

    async def weave(
        self,
        context: str,
        user_input: str = "",
        token_budget: int = 2000,
        agent_filters: Optional[Dict] = None,
        turns_elapsed: int = 0,
        scoped_pods=(),
    ) -> WeaveResult:
        """Main weave pipeline: compile multi-source memories into Knowledge Horizon."""
        if not self._manager:
            return WeaveResult(knowledge_text=None)

        manager = self._manager
        previous = self._cache.get(context)
        revisions = getattr(manager.pod_store, "revisions", {})
        if previous and (
            previous.get("scope", ()) != tuple(scoped_pods)
            or previous.get("expires", float("inf")) <= datetime.now().timestamp()
            or any(revisions.get(uri, 0) != version for uri, version in previous.get("versions", {}).items())
        ):
            self.release_context(context)

        # Freeze additions for prefix stability. Explicit changes and TTL take precedence.
        if context in self._frozen:
            cache = self._cache.get(context)
            if cache is not None:
                return WeaveResult(
                    knowledge_text=cache.get("text"),
                    token_estimate=cache.get("tokens", 0),
                    entries_used=cache.get("entries", 0),
                    sources=cache.get("sources", []),
                    conflicts_resolved=cache.get("conflicts", 0),
                )
            # Frozen context with no cached result yet (first weave found
            # nothing): lock the EMPTY state too, so later memory writes
            # never leak into this session's prompt prefix.
            self._cache[context] = {
                "turns": turns_elapsed,
                "scope": tuple(scoped_pods),
                "text": None,
                "tokens": 0,
                "entries": 0,
                "sources": [],
                "conflicts": 0,
            }
            return WeaveResult(knowledge_text=None)

        cache = self._cache.get(context)
        if (
            cache is not None
            and cache.get("turns") == turns_elapsed
            and not manager.pod_store.cache_dirty
        ):
            return WeaveResult(
                knowledge_text=cache.get("text"),
                token_estimate=cache.get("tokens", 0),
                entries_used=cache.get("entries", 0),
                sources=cache.get("sources", []),
                conflicts_resolved=cache.get("conflicts", 0),
            )

        # Step 1: Get active synapses
        synapses = await manager.get_active_synapses(context, turns_elapsed)
        synapses = [s for s in synapses if not s.source_pod_uri.startswith(
            ("pod://shared/learn-", "pod://staging/"))]
        synapses.extend(MemorySynapse(source_pod_uri=uri, target_context=context)
                        for uri in scoped_pods)
        if not synapses:
            return WeaveResult(knowledge_text=None)

        versions = {s.source_pod_uri: revisions.get(s.source_pod_uri, 0) for s in synapses}
        expires = min((s.expires_at() for s in synapses if s.ttl is not None), default=float("inf"))

        # Step 2: Retrieve + filter entries from all source pods
        all_candidates: List[tuple] = []  # (adjusted_score, entry, synapse)
        for synapse in synapses:
            pod_uri = synapse.source_pod_uri
            entries = await manager.pod_store.read_entries(pod_uri)

            for entry in entries:
                if entry.lifecycle_state != "active":
                    continue
                if not self._matches_filter(entry, synapse):
                    continue
                score = self._calculate_adjusted_score(entry, synapse, turns_elapsed)
                if score <= 0:
                    continue
                all_candidates.append((score, entry, synapse))

        if not all_candidates:
            return WeaveResult(knowledge_text=None)

        # Step X: Pattern resonance detection (zero-latency, hash-collision only)
        self._detect_pattern_resonance(context, [c[1] for c in all_candidates])

        # This scan already covers every mounted entry. Index hits outside it
        # failed a mount filter, lifecycle check or score threshold.
        # Step 3: Sort by adjusted score
        all_candidates.sort(key=lambda x: x[0], reverse=True)

        # Step 4: Resolve conflicts (deduplicate by topic)
        entries_to_weave = [c[1] for c in all_candidates]
        resolved = self._resolve_conflict(entries_to_weave)
        conflict_count = getattr(self, '_last_conflicts', 0)

        # Step 5: Token budget enforcement
        woven_entries = []
        total_tokens = 0
        for entry in resolved:
            # Estimate entry tokens: topic + content + overhead (~50 tokens)
            entry_tokens = count_tokens(entry.topic + entry.content) + 50
            if total_tokens + entry_tokens > token_budget and woven_entries:
                break
            woven_entries.append(entry)
            total_tokens += entry_tokens

        if not woven_entries:
            return WeaveResult(knowledge_text=None)

        # Step 6: Render as Markdown Knowledge Horizon
        # Group by source pod
        by_pod: Dict[str, List[MemoryEntry]] = {}
        for entry in woven_entries:
            by_pod.setdefault(entry.pod_uri, []).append(entry)

        lines = ["## 挂载记忆 (Knowledge Horizon)"]
        sources = []

        for pod_uri, pod_entries in by_pod.items():
            _, pid = manager.pod_store.parse_pod_uri(pod_uri)
            # Find synapse for weight info
            weight_info = ""
            for s in synapses:
                if s.source_pod_uri == pod_uri:
                    w = s.current_weight(turns_elapsed)
                    weight_info = f" (权重 {w:.2f})"
                    break

            lines.append(f"\n### {pid}{weight_info}")
            sources.append(pid)

            for entry in pod_entries:
                # Format entry
                conflict_mark = ""
                if entry.metadata.get("conflict_resolved"):
                    conflict_mark = " ⚠️"

                tags_str = f" [{', '.join(entry.tags[:3])}]" if entry.tags else ""
                lines.append(f"- **{entry.topic}**{tags_str}{conflict_mark}")
                lines.append(f"  {entry.content[:300]}")

        # Add conflict note
        if conflict_count > 0:
            lines.append(f"\n---\n⚠️ 检测到 {conflict_count} 组冲突记忆，已按重要性×时效性裁决。")

        knowledge_text = "\n".join(lines)
        token_estimate = count_tokens(knowledge_text)

        # Cache the weave result; only clear dirty flags for pods this weave
        # actually mounted, so other contexts never hit a stale cache entry.
        self._cache[context] = {
            "turns": turns_elapsed,
            "text": knowledge_text,
            "versions": versions,
            "expires": expires,
            "scope": tuple(scoped_pods),
            "tokens": token_estimate,
            "entries": len(woven_entries),
            "sources": sources,
            "conflicts": conflict_count,
        }
        for s in synapses:
            manager.pod_store.cache_dirty.discard(s.source_pod_uri)

        return WeaveResult(
            knowledge_text=knowledge_text,
            token_estimate=token_estimate,
            entries_used=len(woven_entries),
            sources=sources,
            conflicts_resolved=conflict_count,
        )

    def _detect_pattern_resonance(
        self, context: str, entries: List[MemoryEntry],
    ) -> None:
        """Detect cross-pod pattern resonance — zero-latency hot path."""
        # Group by topic
        topic_groups: Dict[str, List[MemoryEntry]] = {}
        for entry in entries:
            if not entry.topic:
                continue
            topic_groups.setdefault(entry.topic, []).append(entry)

        event_bus = get_event_bus()
        found = False
        for topic, group in topic_groups.items():
            source_pods = {e.pod_uri for e in group}
            importance_sum = sum(e.importance for e in group)

            if len(source_pods) >= 3 and importance_sum > 2.0:
                # Fire-and-forget: publish event, zero impact on TTFT
                if event_bus:
                    asyncio.ensure_future(publish_event(
                        PATTERN_RESONANCE,
                        {
                            "topic": topic,
                            "sample_entries": [e.to_dict() for e in group[:5]],
                            "source_pods": list(source_pods),
                            "agent": context,
                        },
                        "memory_weaver",
                    ))
                found = True
                break  # One skill per weave (the strongest signal)

        if found:
            logger.debug(f"[Resonance] 检测到模式共振，正在抛锻造信号")


# ==================== Global Singleton ====================

_memory_weaver: Optional[MemoryWeaver] = None


def get_memory_weaver() -> MemoryWeaver:
    """Get the global MemoryWeaver singleton."""
    global _memory_weaver
    if _memory_weaver is None:
        _memory_weaver = MemoryWeaver()
    return _memory_weaver
