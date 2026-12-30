"""Words that a database can't read as a table name without quotes."""

from __future__ import annotations

import functools

from sqlglot.dialects.dialect import Dialect

# sqlglot has no list for these dialects. Each word was tried as a table name on
# the database itself.
_RESERVED_WORDS = {
    "postgres": """
        all analyse analyze and any array as asc asymmetric authorization
        binary both case cast check collate collation column concurrently
        constraint create cross current_catalog current_date current_role
        current_schema current_time current_timestamp current_user default
        deferrable desc distinct do else end except false fetch for foreign
        freeze from full grant group having ilike in initially inner
        intersect into is isnull join lateral leading left like limit
        localtime localtimestamp natural not notnull null offset on only or
        order outer overlaps placing primary references returning right
        select session_user similar some symmetric system_user table
        tablesample then to trailing true union unique user using variadic
        verbose when where window with
    """,
    "snowflake": """
        all alter and any as asof between by check column connect create
        cross current delete distinct drop else exists following for from
        full grant group having ilike in increment inner insert intersect
        into is join lateral left like minus natural not null of on or order
        qualify regexp revoke right rlike row rows sample select set some
        start table tablesample then to trigger union unique update using
        values whenever where with
    """,
    "sqlite": """
        add all alter and as autoincrement between case check collate commit
        constraint create default deferrable delete distinct drop else
        escape except exists foreign from group having in index insert
        intersect into is isnull join limit not nothing notnull null on or
        order primary references returning select set table then to
        transaction union unique update using values when where
    """,
    "tsql": """
        add all alter and any as asc authorization backup begin between bulk
        by cascade case check checkpoint close clustered coalesce collate
        column commit constraint contains continue convert create cross
        current current_date current_time current_timestamp current_user
        cursor database deallocate declare default delete desc distinct
        distributed double drop else end escape except exec execute exists
        exit external fetch file for foreign from full function goto grant
        group having identity if in index inner insert intersect into is
        join key kill left like merge national not null nullif of off
        offsets on open option or order outer over percent pivot plan
        primary proc procedure read references replication restore restrict
        return revoke right rollback rule save schema select session_user
        set shutdown some statistics system_user table tablesample then to
        top transaction trigger truncate union unique unpivot update use
        user values varying view when where while with
    """,
}


@functools.lru_cache(maxsize=32)
def reserved_words(dialect: str) -> frozenset[str]:
    known = Dialect.get_or_raise(dialect).generator_class.RESERVED_KEYWORDS
    return frozenset(
        [*(word.lower() for word in known), *_RESERVED_WORDS.get(dialect, "").split()]
    )
