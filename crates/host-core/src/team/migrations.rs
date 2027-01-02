//! The team's own schema version.
//!
//! `user_version` is upstream's linear sequence, so a fork number taken from it
//! would make the next upstream migration look already applied. The team keeps
//! its version in `team_meta` and adds no columns to upstream tables.

use std::path::Path;

use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension};

use super::TeamError;

pub const TEAM_SCHEMA_VERSION: i64 = 5;
const SCHEMA_V1: &str = include_str!("schema.sql");
const SCHEMA_V2: &str = include_str!("schema_v2.sql");
const SCHEMA_V3: &str = include_str!("schema_v3.sql");
const SCHEMA_V4: &str = include_str!("schema_v4.sql");
const SCHEMA_V5: &str = include_str!("schema_v5.sql");

/// Bring the team tables up to this build's version. A newer team version is
/// left untouched: the rest of the app keeps working and the team reports
/// itself unavailable.
pub fn ensure(conn: &Connection, path: &Path) -> Result<()> {
    let found = version(conn)?;
    if found >= TEAM_SCHEMA_VERSION {
        return Ok(());
    }
    // Keep a copy of a database that already holds the user's work. A fresh
    // file has nothing to protect.
    let has_sessions: bool =
        conn.query_row("SELECT EXISTS (SELECT 1 FROM sessions)", [], |row| {
            row.get(0)
        })?;
    if has_sessions {
        let user_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        crate::db::create_migration_backup(conn, path, user_version)?;
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS team_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    )?;
    // Each step is idempotent and only sees the tables of its own version, so
    // a database at version N runs exactly the steps it is missing.
    if found < 1 {
        tx.execute_batch(SCHEMA_V1).context("team schema v1")?;
    }
    if found < 2 {
        tx.execute_batch(SCHEMA_V2).context("team schema v2")?;
    }
    if found < 3 {
        // SQLite has no "ADD COLUMN IF NOT EXISTS"; a crash before the version
        // stamp commits must be able to re-run the step.
        let has_creator: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('team_bots')
             WHERE name = 'created_by_bot_id')",
            [],
            |row| row.get(0),
        )?;
        if !has_creator {
            tx.execute_batch(
                "ALTER TABLE team_bots ADD COLUMN created_by_bot_id TEXT
                REFERENCES team_bots(id) ON DELETE SET NULL",
            )
            .context("team schema v3 column")?;
        }
        tx.execute_batch(SCHEMA_V3).context("team schema v3")?;
    }
    if found < 4 {
        tx.execute_batch(SCHEMA_V4).context("team schema v4")?;
    }
    if found < 5 {
        // SQLite has no "ADD COLUMN IF NOT EXISTS"; a crash before the version
        // stamp commits must be able to re-run the step.
        let has_work_dir: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('team_work')
             WHERE name = 'work_dir')",
            [],
            |row| row.get(0),
        )?;
        if !has_work_dir {
            tx.execute_batch(SCHEMA_V5).context("team schema v5")?;
        }
    }
    tx.execute(
        "INSERT INTO team_meta (key, value) VALUES ('schema_version', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [TEAM_SCHEMA_VERSION.to_string()],
    )?;
    tx.commit()?;
    Ok(())
}

fn version(conn: &Connection) -> Result<i64> {
    let has_meta: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_meta')",
        [],
        |row| row.get(0),
    )?;
    if !has_meta {
        return Ok(0);
    }
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM team_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match value {
        Some(value) => value.parse().context("team schema version is not a number"),
        None => Ok(0),
    }
}

/// Refuse team reads and writes when a newer build wrote the team tables.
pub fn require_available(conn: &Connection) -> Result<(), TeamError> {
    let found = version(conn)?;
    if found == TEAM_SCHEMA_VERSION {
        Ok(())
    } else {
        Err(TeamError::new(
            "TEAM_UNAVAILABLE",
            format!(
                "The team data has version {found}; this build supports {TEAM_SCHEMA_VERSION}. Install the newer PI Bot."
            ),
        ))
    }
}
