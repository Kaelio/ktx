from __future__ import annotations

import logging
import re
from copy import deepcopy
from pathlib import Path

import sqlglot
import yaml
from sqlglot import exp

from semantic_layer.manifest import (
    Manifest,
    _description_sources,
    _resolve_description,
    project_manifest_entry,
    validate_overlay,
)
from semantic_layer.models import (
    JoinDeclaration,
    MeasureDefinition,
    Segment,
    SourceColumn,
    SourceDefinition,
)

logger = logging.getLogger(__name__)

_SCHEMA_DIR = "_schema"


def _key_column(side: exp.Expression) -> exp.Expression:
    """The column of a join side, without LOWER or REPLACE around it."""
    while isinstance(side, (exp.Lower, exp.Replace)):
        side = side.this
    return side


def _join_relationship_key(on: str, declaring_source: str) -> str | None:
    """Direction-independent identity of an equi-join; None for other shapes."""
    try:
        tree = sqlglot.parse_one(f"SELECT 1 FROM _a JOIN _b ON {on}")
    except sqlglot.errors.SqlglotError:
        return None
    join = tree.find(exp.Join)
    condition = join.args.get("on") if join else None
    if condition is None:
        return None

    terms: list[str] = []
    for term in condition.flatten() if isinstance(condition, exp.And) else [condition]:
        if not isinstance(term, exp.EQ):
            return None
        left, right = _key_column(term.left), _key_column(term.right)
        if not isinstance(left, exp.Column) or not isinstance(right, exp.Column):
            return None
        if not left.table and not right.table:
            return None
        sides = sorted(
            f"{column.table or declaring_source}.{column.name}"
            for column in (left, right)
        )
        terms.append("=".join(sides))
    return "&".join(sorted(terms))


def _apply_disabled_joins(
    sources: dict[str, SourceDefinition],
    disabled: list[tuple[str, str]],
) -> None:
    """Drop each disabled relationship from both endpoints of the manifest.

    The scan manifest declares a join once per direction and the join graph
    treats either declaration as a two-way edge.
    """
    if not disabled:
        return
    entries = [
        (source, _join_relationship_key(on, source), _normalize_ws(on))
        for source, on in disabled
    ]
    for name, source in sources.items():
        kept = []
        for join in source.joins:
            key = _join_relationship_key(join.on, name)
            suppressed = any(
                entry_key == key
                if entry_key is not None and key is not None
                else entry_source == name and literal == _normalize_ws(join.on)
                for entry_source, entry_key, literal in entries
            )
            if not suppressed:
                kept.append(join)
        source.joins = kept


def _normalize_ws(s: str) -> str:
    """Collapse whitespace for join deduplication."""
    return re.sub(r"\s+", " ", s.strip())


class SourceLoader:
    def __init__(self, sources_dir: str | Path):
        self.sources_dir = Path(sources_dir)

    def load_all(self) -> dict[str, SourceDefinition]:
        """Load all sources using two-tier architecture.

        1. Load _schema/*.yaml manifest shards → project to SourceDefinitions
        2. Load *.yaml files outside _schema/
           - Has `sql` or `table` → standalone source (load directly)
           - Otherwise → overlay (compose with matching manifest entry)
        3. Validate cross-references

        Overlay `disable_joins` are removed from the manifest before step 2.
        """
        sources: dict[str, SourceDefinition] = {}
        description_sources: dict[str, dict[str, str] | None] = {}

        # 1. Load manifest shards
        schema_dir = self.sources_dir / _SCHEMA_DIR
        if schema_dir.is_dir():
            for path in sorted(schema_dir.glob("*.yaml")):
                manifest = self._load_manifest_shard(path)
                for name, entry in manifest.tables.items():
                    if name in sources:
                        raise ValueError(
                            f"Duplicate source name '{name}' in manifest shard {path}"
                        )
                    sources[name] = project_manifest_entry(name, entry)
                    description_sources[name] = _description_sources(entry.descriptions)

        # 2. Read files outside _schema/
        documents: list[tuple[Path, dict]] = []
        for path in sorted(self.sources_dir.rglob("*.yaml")):
            if _is_in_schema_dir(path, self.sources_dir):
                continue
            with open(path) as f:
                data = yaml.safe_load(f)
            if isinstance(data, dict) and data.get("name"):
                documents.append((path, data))

        # Disabled joins leave the manifest before overlays compose, so a join
        # an overlay declares itself is never suppressed.
        _apply_disabled_joins(
            sources,
            [
                (data["name"], on)
                for _, data in documents
                if not (data.get("sql") or data.get("table"))
                and data["name"] in sources
                for on in data.get("disable_joins", [])
            ],
        )

        # 3. Compose overlays and load standalone sources
        for path, data in documents:
            name = data["name"]

            if data.get("sql") or data.get("table"):
                # Standalone source — load directly
                if name in sources:
                    raise ValueError(
                        f"Duplicate source name '{name}': standalone file {path} "
                        f"conflicts with manifest entry"
                    )
                sources[name] = SourceDefinition(**data)
            else:
                # Overlay — validate and compose with matching manifest entry
                base = sources.get(name)
                if base:
                    errors = validate_overlay(data, {c.name for c in base.columns})
                    if errors:
                        raise ValueError(
                            f"Invalid overlay '{name}' in {path}: {'; '.join(errors)}"
                        )
                    (
                        sources[name],
                        description_sources[name],
                    ) = self._compose(base, data, description_sources.get(name))
                else:
                    errors = validate_overlay(data)
                    if errors:
                        raise ValueError(
                            f"Invalid overlay '{name}' in {path}: {'; '.join(errors)}"
                        )
                    logger.warning(
                        "Orphan overlay '%s' in %s: no matching manifest entry, skipping",
                        name,
                        path,
                    )

        self._validate_cross_references(sources)
        return sources

    def load_file(self, path: str | Path) -> SourceDefinition:
        """Load and validate a single standalone YAML source definition."""
        path = Path(path)
        with open(path) as f:
            data = yaml.safe_load(f)
        source = SourceDefinition(**data)
        if not source.table and not source.sql:
            raise ValueError(
                f"Standalone source '{source.name}' in {path} must have 'table' or 'sql'"
            )
        return source

    def _load_manifest_shard(self, path: Path) -> Manifest:
        """Load a single manifest shard file."""
        with open(path) as f:
            data = yaml.safe_load(f)
        return Manifest(**data)

    def _compose(
        self,
        base: SourceDefinition,
        overlay: dict,
        base_description_sources: dict[str, str] | None = None,
    ) -> tuple[SourceDefinition, dict[str, str] | None]:
        """Compose a manifest-projected SourceDefinition with an overlay."""
        source = deepcopy(base)
        description_sources = dict(base_description_sources or {})

        if overlay.get("descriptions"):
            description_sources.update(
                {
                    source_name: text
                    for source_name, text in overlay["descriptions"].items()
                    if text
                }
            )
        if overlay.get("descriptions"):
            source.description = _resolve_description(
                description_sources or None,
            )

        excluded = set(overlay.get("exclude_columns", []))
        overrides = overlay.get("column_overrides", [])
        override_names = {override.get("name") for override in overrides}
        conflicts = sorted(name for name in override_names if name in excluded)
        if conflicts:
            raise ValueError(
                "column_overrides conflict with exclude_columns: "
                + ", ".join(conflicts)
            )

        base_by_name = {column.name: column for column in base.columns}

        for override in overrides:
            name = override.get("name")
            base_column = base_by_name.get(name)
            if base_column is None:
                raise ValueError(
                    f"column '{name}' in column_overrides does not exist on manifest source '{base.name}'"
                )

        excluded = set(overlay.get("exclude_columns", []))
        source.columns = [c for c in source.columns if c.name not in excluded]

        columns_by_name = {column.name: column for column in source.columns}

        for override in overrides:
            name = override["name"]
            base_column = base_by_name[name]
            merged = base_column.model_dump(mode="python", exclude_none=True)
            base_descriptions = merged.get("descriptions") or {}
            override_data = dict(override)
            override_descriptions = override_data.get("descriptions") or {}
            merged.update(override_data)
            if base_descriptions or override_descriptions:
                merged["descriptions"] = {
                    **base_descriptions,
                    **override_descriptions,
                }
            columns_by_name[name] = SourceColumn(**merged)
        source.columns = list(columns_by_name.values())

        # Append computed columns. Manifest column names cannot be reused here;
        # use column_overrides for metadata patches.
        for col in overlay.get("columns", []):
            name = col.get("name")
            if name in base_by_name:
                raise ValueError(
                    f"column '{name}' in columns patches a manifest column on '{base.name}' - move it to 'column_overrides:'"
                )
            source.columns.append(SourceColumn(**col))

        # Set measures
        source.measures = [MeasureDefinition(**m) for m in overlay.get("measures", [])]

        # Set segments
        source.segments = [Segment(**s) for s in overlay.get("segments", [])]

        # Override grain
        if overlay.get("grain"):
            source.grain = overlay["grain"]

        # Union + dedupe joins; disable_joins is applied across the connection
        # by _apply_disabled_joins.
        manifest_joins = list(source.joins)
        overlay_joins = [JoinDeclaration(**j) for j in overlay.get("joins", [])]
        existing_keys = {f"{j.to}::{_normalize_ws(j.on)}" for j in manifest_joins}
        new_joins = [
            j
            for j in overlay_joins
            if f"{j.to}::{_normalize_ws(j.on)}" not in existing_keys
        ]
        source.joins = manifest_joins + new_joins

        if not source.table and not source.sql:
            raise ValueError("resolved source must have 'table' or 'sql'")
        if source.table and source.sql:
            raise ValueError("'table' and 'sql' are mutually exclusive")

        return source, (description_sources or None)

    def _validate_cross_references(self, sources: dict[str, SourceDefinition]) -> None:
        """Validate that all join targets reference existing sources."""
        for source in sources.values():
            for join in source.joins:
                if join.to not in sources:
                    raise ValueError(
                        f"Source '{source.name}' joins to '{join.to}', "
                        f"but '{join.to}' is not defined"
                    )


def _is_in_schema_dir(path: Path, sources_dir: Path) -> bool:
    """Check if a path is inside the _schema/ directory."""
    try:
        path.relative_to(sources_dir / _SCHEMA_DIR)
        return True
    except ValueError:
        return False
