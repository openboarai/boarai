"""
AgentStore — folder-based agent persistence for BoarAi.

Each agent lives in its own directory under the agents data directory:
    .boarai/agents/{name}/
    ├── soul.md         # Pure Markdown — agent's personality/persona (zone1_identity + rules)
    └── agent.yaml      # YAML — all structured config fields

File format:
    soul.md:
        ## Identity
        You are BoarAi Coder...

        ## Behavior Rules
        1. Write clean code...

    agent.yaml:
        name: coder
        description: Programming expert
        avatar: code
        ...
"""

import logging
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml

from .agent import AgentConfig, get_agent_registry

logger = logging.getLogger(__name__)

_SOUL_FILE = "soul.md"
_CONFIG_FILE = "agent.yaml"


class AgentStore:
    """Folder-based agent persistence using soul.md + agent.yaml."""

    def __init__(self, agents_dir: Path):
        self._cache = {}
        self._agents_dir = agents_dir
        self._agents_dir.mkdir(parents=True, exist_ok=True)

    # --- Initialization ---

    def initialize_defaults(self) -> None:
        """Load existing agent files from .boarai/agents/ into registry."""
        self.load_all()

    # --- CRUD Operations ---

    def list_agents(self) -> List[str]:
        """List all agent names (directory with agent.yaml)."""
        if not self._agents_dir.exists():
            return []
        return sorted(
            d.name for d in self._agents_dir.iterdir()
            if d.is_dir() and (d / _CONFIG_FILE).exists()
        )

    def load_agent(self, name: str) -> Optional[AgentConfig]:
        """Load a single agent from its folder."""
        agent_dir = self._agents_dir / name
        config_path = agent_dir / _CONFIG_FILE
        soul_path = agent_dir / _SOUL_FILE
        try:
            stamp = config_path.stat().st_mtime_ns, self._modified(soul_path)
            if self._cache.get(name, (None,))[0] != stamp:
                config = self._load_agent(config_path, soul_path)
                if config.name != name:
                    raise ValueError("Agent folder/name mismatch")
                self._cache[name] = stamp, config
                get_agent_registry().register(config)
            return self._cache[name][1]
        except FileNotFoundError:
            return None
        except Exception as e:
            logger.error(f"Failed to load agent '{name}': {e}")
            return None

    @staticmethod
    def _modified(path):
        try:
            return path.stat().st_mtime_ns
        except FileNotFoundError:
            return None

    def load_all(self) -> List[AgentConfig]:
        names = self.list_agents()
        for removed in self._cache.keys() - set(names):
            self._cache.pop(removed)
            get_agent_registry().unregister(removed)
        return [c for name in names if (c := self.load_agent(name)) is not None]

    def save_agent(self, config: AgentConfig) -> None:
        """Save a single agent to its folder."""
        agent_dir = self._agents_dir / config.name
        agent_dir.mkdir(parents=True, exist_ok=True)

        config.updated_at = datetime.now().isoformat()
        if not config.created_at:
            config.created_at = config.updated_at

        self._save_agent(config, agent_dir / _CONFIG_FILE, agent_dir / _SOUL_FILE)

        stamp = (agent_dir / _CONFIG_FILE).stat().st_mtime_ns, (agent_dir / _SOUL_FILE).stat().st_mtime_ns
        self._cache[config.name] = stamp, config
        get_agent_registry().register(config)
        logger.info(f"Saved agent: {config.name}")

    async def delete_agent(self, name: str, distill: bool = False) -> bool:
        """Delete an agent folder and all its contents.

        No name is special-cased: removing the default agent is allowed, and
        the API layer reassigns the flag to a remaining agent afterwards.
        """
        self._cache.pop(name, None)
        agent_dir = self._agents_dir / name
        if not agent_dir.exists():
            return False

        # Try soft-delete via TrashManager
        try:
            from boarai.core.trash import get_trash_manager
            from datetime import datetime
            tm = get_trash_manager()
            if tm:
                await tm.trash_agent(
                    agent_name=name,
                    agent_dir=agent_dir,
                    distill=distill,
                    metadata={
                        "deleted_at": datetime.now().isoformat(),
                        "deleted_by": "api",
                    },
                )
                get_agent_registry().unregister(name)
                logger.info(f"Agent {name} moved to trash")
                return True
        except Exception as e:
            logger.warning(f"Trash move failed for agent, falling back to rmtree: {e}")

        import shutil
        shutil.rmtree(agent_dir)

        get_agent_registry().unregister(name)
        logger.info(f"Deleted agent: {name}")
        return True

    def set_default(self, name: str) -> Optional[str]:
        """Update just the previous and next team leads."""
        registry = get_agent_registry()
        if not self.load_agent(name):
            raise ValueError("Unknown role")
        changed = {a.name for a in registry.list_all() if a.is_default} | {name}
        previous = registry.set_default(name)
        for key in changed:
            if (self._agents_dir / key).is_dir():
                self.save_agent(registry.get(key))
        return previous

    def get_default(self) -> Optional[AgentConfig]:
        """Get the default agent config."""
        return get_agent_registry().get_default()

    def sync_to_registry(self) -> None:
        self.load_all()
        for _, agent in self._cache.values():
            get_agent_registry().register(agent)

    # --- File I/O ---

    @staticmethod
    def _save_agent(config: AgentConfig, config_path: Path, soul_path: Path) -> None:
        """Write agent.yaml (config) + soul.md (persona)."""
        data = config.to_dict()

        # Extract persona text → soul.md
        identity = data.pop("zone1_identity", "") or ""
        rules = data.pop("zone1_rules", "") or ""
        sections = [f"## {title}\n\n{text.strip()}" for title, text in
                    (("Identity", identity), ("Behavior Rules", rules)) if text.strip()]
        soul_path.write_text("\n\n".join(sections) + "\n", "utf-8")

        # Write agent.yaml (all remaining fields)
        yaml_str = yaml.dump(
            data,
            default_flow_style=False,
            allow_unicode=True,
            sort_keys=False,
            width=80,
        ).strip()
        config_path.write_text(yaml_str + "\n", "utf-8")

    @staticmethod
    def _load_agent(config_path: Path, soul_path: Path) -> AgentConfig:
        """Read agent.yaml (config) + soul.md (persona)."""
        # Read agent.yaml
        raw = config_path.read_text("utf-8")
        data: Dict[str, Any] = yaml.safe_load(raw) or {}

        body = soul_path.read_text("utf-8") if soul_path.exists() else ""
        data["zone1_identity"], data["zone1_rules"] = AgentStore._parse_soul(body)
        return AgentConfig.from_dict(data)

    @staticmethod
    def _parse_soul(body: str) -> tuple:
        """Parse soul.md body into zone1_identity and zone1_rules."""
        text = body.strip().removeprefix("## Identity\n")
        identity, _, rules = ("\n" + text).partition("\n## Behavior Rules\n")
        return identity.strip(), rules.strip()


# --- Global Instance ---

_agent_store: Optional[AgentStore] = None


def get_agent_store(agents_dir: Optional[Path] = None) -> AgentStore:
    """Get the global agent store instance."""
    global _agent_store
    if _agent_store is None:
        if agents_dir is None:
            raise RuntimeError(
                "AgentStore not initialized. "
                "Call get_agent_store(agents_dir) with a valid path first."
            )
        _agent_store = AgentStore(agents_dir)
        _agent_store.initialize_defaults()
    return _agent_store


def reset_agent_store() -> None:
    """Reset the global agent store (for testing)."""
    global _agent_store
    _agent_store = None
