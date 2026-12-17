"""Opt-in, offline audit. Never instantiate a store (which can migrate legacy files)."""
import argparse
import json
import re
from pathlib import Path

from .learning import SECRET, digest


def inspect(root: Path):
    """Report identifiers and heuristics only. No model calls or automatic cleanup."""
    root = root.resolve(strict=True)
    seen = {}
    topics = {}
    transient = re.compile(r"扫码|临时|超时|not found|timed out|/tmp/|[A-Z]:\\", re.I)
    for pattern in ("extensions/skills/**/SKILL.md", "skills/**/SKILL.md", "memory/global.json",
                    "memory/shared/*.json", "agents/*/memory.json", "sessions/*/memory.json"):
        for path in root.glob(pattern):
            relative = path.relative_to(root).as_posix()
            if not path.resolve().is_relative_to(root) or not path.is_file():
                continue
            try:
                raw = path.read_text(encoding="utf-8")
                if path.name == "SKILL.md":
                    records = [{"content": raw.split("---", 2)[-1], "entry_id": path.parent.name}]
                else:
                    records = json.loads(raw)
                if not isinstance(records, list):
                    raise ValueError()
            except (OSError, ValueError):
                yield {"source": relative, "review": ["unreadable"]}
                continue
            for row in records:
                if not isinstance(row, dict):
                    continue
                content = str(row.get("content") or "")
                identifier = str(row.get("entry_id") or "unknown")
                reasons = []
                if not content.strip():
                    reasons.append("empty")
                if SECRET.search(content):
                    reasons.append("possible-sensitive-data")
                if transient.search(content):
                    reasons.append("check-scope-or-expiry")
                fingerprint = digest(content.strip().casefold())
                if fingerprint in seen:
                    reasons.append("duplicate-of " + seen[fingerprint])
                seen[fingerprint] = relative + "#" + identifier
                topic = str(row.get("topic") or "").strip().casefold()
                if topic:
                    key = relative, topic
                    if topics.setdefault(key, fingerprint) != fingerprint:
                        reasons.append("possible-topic-conflict")
                if row.get("entry_type") == "lesson" and not (row.get("metadata") or {}).get("verified"):
                    reasons.append("unverified-lesson")
                if path.name != "SKILL.md" and not row.get("source_session"):
                    reasons.append("unknown-source")
                yield {"source": relative, "id": identifier, "review": reasons or ["no-flag"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    for record in inspect(parser.parse_args().data_dir):
        print(json.dumps(record, ensure_ascii=False))
