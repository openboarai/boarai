"""
Agent configuration and registry for BoarAi — Multi-Agent support.

Architecture:
    AgentRegistry (singleton, in-memory)  ←  loaded from AgentStore
        └── seeded from boar/defaults/agents/ on first run

Zone 1 assembly order:
    [0] Core System Prompt  (static constant, from boar/prompts/system_core.md)
    [1] Agent Identity      (role-specific persona, from soul.md)
    [2] Agent Rules         (role-specific behavior, from soul.md)

Data flow:
    copy_defaults() → .boarai/agents/{name}/soul.md (editable)
    AgentStore      →  AgentRegistry (in-memory)
    HTTP API        →  AgentAPIHandler → AgentRegistry → AgentStore
"""

from hashlib import sha256
import logging
from dataclasses import dataclass, field, asdict
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)


# ==================== Agent Config ====================


@dataclass
class AgentConfig:
    """Configuration for a single agent type."""
    name: str
    avatar: str = "bot"
    is_default: bool = False
    zone1_identity: str = ""
    zone1_rules: str = ""
    zone2_tool_names: List[str] = field(default_factory=lambda: ["*"])
    created_at: str = ""
    updated_at: str = ""
    # --- Security fields ---
    # Approval prompting is a session concern (session.security_overrides);
    # an agent only bounds *which* tools it may use (zone2_tool_names).
    allowed_categories: List[str] = field(default_factory=list)  # empty=all categories
    shell_allowlist: List[str] = field(default_factory=list)    # empty=all commands, ["*"]=all
    allowed_paths: List[str] = field(default_factory=list)      # file path patterns ("partial" mode)
    can_auto_approve: bool = False                               # auto-approve tool calls?
    max_tool_calls: int = 0                                      # 0=inherit global default

    description: str = ""
    model: str = ""
    skills: List[str] = field(default_factory=list)
    delegatable: bool = False
    knowledge: str = ""

    def instructions(self) -> str:
        parts = [self.description, self.zone1_identity, self.zone1_rules, self.knowledge]
        if self.skills:
            from boarai.core.extension.skill.store import get_skill_store
            store = get_skill_store()
            for name in self.skills:
                skill = store.get(name)
                if skill and not skill.disabled:
                    # Long procedures are fetched on demand instead of cutting off steps.
                    if len(skill.body) > 3000 and self.permits("skill_view"):
                        parts.append(f"Use skill_view for {skill.index_line()}")
                    else:
                        parts.append(f"Skill {name}: {skill.body[:3000]}")
        return "\n\n".join(filter(None, parts))

    def to_dict(self) -> Dict[str, Any]:
        """Serialize to dictionary (excludes None defaults)."""
        d = asdict(self)
        # Remove None values for cleaner JSON
        return {k: v for k, v in d.items() if v is not None}

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "AgentConfig":
        """Deserialize from dictionary."""
        return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})

    def filter_tools(self, all_tools: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Filter tool list to only allowed tools for this agent."""
        allowed = set(self.zone2_tool_names)
        return [t for t in all_tools if self.permits(t["function"]["name"], allowed)]

    def permits(self, name, allowed=None):
        if name in ("subagent", "get_subagent_result") and not self.is_default:
            return False
        allowed = self.zone2_tool_names if allowed is None else allowed
        return "*" in allowed or name in allowed


# ==================== Agent Registry ====================


class AgentRegistry:
    """In-memory registry of available agent types."""

    def __init__(self):
        self._agents: Dict[str, AgentConfig] = {}
        self._recent = {}
        self.unreliable = set()
        self._team_key = ""

    @property
    def team_key(self):
        if self._team_key:
            return self._team_key
        # Persisted prefix caches must also notice edits to another team member.
        values = [(a.name, a.description, a.is_default, a.delegatable, a.zone1_identity,
                   a.zone1_rules, a.knowledge, a.skills) for a in self._agents.values()]
        self._team_key = sha256(repr((values, sorted(self.unreliable))).encode()).hexdigest()
        return self._team_key

    def record_execution(self, role, success):
        """Use repeated execution failures only to break ties between suitable roles."""
        if self.get(role.name) is not role:
            return
        recent = self._recent[role.name] = (self._recent.get(role.name, []) + [success])[-5:]
        failing = recent.count(False) >= 3
        if failing != (role.name in self.unreliable):
            self.unreliable.symmetric_difference_update({role.name})
            self._team_key = ""

    def register(self, config: AgentConfig) -> None:
        """Register (or update) an agent config."""
        if not config.name:
            raise ValueError("Agent name cannot be empty")
        self._recent.pop(config.name, None)
        self.unreliable.discard(config.name)
        self._agents[config.name] = config
        self._team_key = ""
        logger.info(f"Registered agent: {config.name}")

    def unregister(self, name: str) -> bool:
        self._recent.pop(name, None)
        self.unreliable.discard(name)
        if self._agents.pop(name, None) is None:
            return False
        self._team_key = ""
        return True

    def get(self, name: str) -> Optional[AgentConfig]:
        """Get an agent config by name."""
        return self._agents.get(name)

    def list(self) -> List[str]:
        """List all registered agent names."""
        return list(self._agents.keys())

    def list_all(self) -> List[AgentConfig]:
        """List all registered agent configs."""
        return list(self._agents.values())

    def set_default(self, name: str) -> Optional[str]:
        """Set an agent as the default (clear others)."""
        previous = self.get_default()
        for agent in self._agents.values():
            agent.is_default = agent.name == name
        self._team_key = ""
        return previous.name if previous else None

    def get_default(self) -> Optional[AgentConfig]:
        """Get the default (main) agent.

        ``is_default`` decides. If none is flagged (e.g. the default agent was
        just deleted) fall back to the first registered agent instead of a
        hardcoded name — role names must not be baked into core.
        """
        for agent in self._agents.values():
            if agent.is_default:
                return agent
        return next(iter(self._agents.values()), None)


# ==================== Global Instance ====================


_agent_registry: Optional[AgentRegistry] = None


def get_agent_registry() -> AgentRegistry:
    """Get the global agent registry instance."""
    global _agent_registry
    if _agent_registry is None:
        _agent_registry = AgentRegistry()
    return _agent_registry


def reset_agent_registry() -> None:
    """Reset the global agent registry (for testing)."""
    global _agent_registry
    _agent_registry = None
