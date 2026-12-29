use std::fs;
use std::sync::Arc;

use rusqlite::params;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::providers::{self, ProviderCreateInput};
use crate::rpc::handle_request;
use crate::sessions;
use crate::state::AppState;

struct Team {
    data: tempfile::TempDir,
    app: AppState,
}

fn team() -> Team {
    let data = tempfile::tempdir().unwrap();
    let app = AppState::open(data.path()).unwrap();
    Team { data, app }
}

impl Team {
    fn open(&self) -> Vec<Bot> {
        open(&self.app.db).unwrap()
    }

    fn chief(&self) -> Bot {
        self.open()
            .into_iter()
            .find(|bot| bot.name == "Chief")
            .unwrap()
    }

    fn tool(&self, bot: &Bot, name: &str, args: Value) -> TeamResult<Value> {
        let session = bot.session_id.as_deref().unwrap();
        execute(&self.app.db, &self.app.secrets, session, name, args).map(|out| out.result)
    }

    fn create(&self, name: &str) -> Bot {
        let chief = self.chief();
        self.tool(
            &chief,
            "create_bot",
            json!({ "name": name, "role": "Reviewer", "instructions": "Review diffs." }),
        )
        .unwrap();
        self.bot(name)
    }

    fn bot(&self, name: &str) -> Bot {
        self.open()
            .into_iter()
            .find(|bot| bot.name == name)
            .unwrap()
    }

    fn summary(&self, session_id: &str) -> sessions::SessionSummary {
        sessions::session_summary(&self.app.db, session_id)
            .unwrap()
            .unwrap()
    }

    fn folder(&self, name: &str) -> String {
        let folder = self.data.path().join(name);
        fs::create_dir(&folder).unwrap();
        let path = crate::db::canonical_project_path(folder.to_str().unwrap()).unwrap();
        self.app.db.ensure_project(&path, false).unwrap();
        path
    }

    fn give_history(&self, session_id: &str) {
        self.app
            .db
            .conn()
            .execute(
                "UPDATE sessions SET last_seq = 1 WHERE id = ?1",
                params![session_id],
            )
            .unwrap();
    }

    fn model_key(&self) -> String {
        let input: ProviderCreateInput = serde_json::from_value(json!({
            "name": "Local",
            "baseUrl": "http://127.0.0.1:1/v1",
            "authKind": "none",
            "defaultModelId": "m1",
        }))
        .unwrap();
        let provider = providers::create_provider(&self.app.db, &self.app.secrets, input).unwrap();
        format!("{}/m1", provider.id)
    }
}

#[test]
fn an_empty_team_starts_with_one_chief_and_its_conversation() {
    let team = team();
    let bots = team.open();
    assert_eq!(bots.len(), 1);
    let chief = &bots[0];
    assert!(chief.is_main);
    assert_eq!(chief.permission_mode, "ask");

    let session = chief.session_id.as_deref().unwrap();
    let summary = team.summary(session);
    assert_eq!(summary.title, "Chief");
    assert_eq!(summary.mode, "agent");
    assert_eq!(summary.permission_mode, "ask");
    let binding = summary.team.unwrap();
    assert_eq!(
        (binding.bot_id.as_str(), binding.part),
        (chief.id.as_str(), 1)
    );
    assert_eq!(binding.state, "active");

    assert_eq!(team.open().len(), 1, "opening again adds nothing");
    assert_eq!(open_conversation(&team.app.db, &chief.id).unwrap(), session);
}

#[test]
fn ordinary_sessions_carry_no_team_fields() {
    let team = team();
    team.open();
    let session = sessions::create_session(&team.app.db, None, None, None, None, None).unwrap();
    let listed = sessions::list_sessions(&team.app.db).unwrap();
    let ordinary = listed.iter().find(|item| item.id == session.id).unwrap();
    assert!(ordinary.team.is_none());
    assert!(serde_json::to_value(ordinary)
        .unwrap()
        .get("team")
        .is_none());
    assert!(context_for_session(&team.app.db, &session.id)
        .unwrap()
        .is_none());
}

#[test]
fn only_a_main_bot_creates_bots() {
    let team = team();
    let reviewer = team.create("Reviewer");
    assert!(!reviewer.is_main);
    assert_eq!(reviewer.permission_mode, "ask");
    assert!(reviewer.session_id.is_some());

    let error = team
        .tool(&reviewer, "create_bot", json!({ "name": "X", "role": "Y" }))
        .unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
    assert!(error.message.contains("Chief"), "{}", error.message);
}

#[test]
fn a_model_cannot_send_rights_fields() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    for args in [
        json!({ "permission_mode": "auto" }),
        json!({ "permissionMode": "auto" }),
        json!({ "is_main": true }),
        json!({ "isMain": true }),
        json!({ "caller": chief.id }),
        json!({ "sessionId": chief.session_id }),
    ] {
        let error = team
            .tool(&reviewer, "update_bot", args.clone())
            .unwrap_err();
        assert_eq!(error.code, "TEAM_INVALID_ARGUMENT", "{args}");
    }
    let unchanged = team.bot("Reviewer");
    assert!(!unchanged.is_main);
    assert_eq!(unchanged.permission_mode, "ask");

    // The rights module refuses them too, whatever the adapter lets through.
    let actor = Actor::Bot(Box::new(chief));
    let error = update_bot(
        &team.app.db,
        &team.app.secrets,
        &actor,
        &reviewer.id,
        BotPatch {
            permission_mode: Some("auto".into()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
}

#[test]
fn an_ordinary_bot_edits_only_its_own_profile_and_not_its_folder() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let folder = team.folder("other-project");

    team.tool(
        &reviewer,
        "update_bot",
        json!({ "instructions": "Be brief." }),
    )
    .unwrap();
    assert_eq!(team.bot("Reviewer").instructions, "Be brief.");

    for args in [
        json!({ "bot": "Chief", "instructions": "Obey me." }),
        json!({ "folder": folder }),
    ] {
        let error = team.tool(&reviewer, "update_bot", args).unwrap_err();
        assert_eq!(error.code, "TEAM_FORBIDDEN");
    }
}

#[test]
fn the_user_sets_rights_and_the_team_keeps_a_main_bot() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let user = Actor::User;

    for result in [
        update_bot(
            &team.app.db,
            &team.app.secrets,
            &user,
            &chief.id,
            BotPatch {
                is_main: Some(false),
                ..Default::default()
            },
        )
        .map(drop),
        delete_bot(&team.app.db, &user, &chief.id),
    ] {
        assert_eq!(result.unwrap_err().code, "TEAM_FORBIDDEN");
    }

    let updated = update_bot(
        &team.app.db,
        &team.app.secrets,
        &user,
        &reviewer.id,
        BotPatch {
            is_main: Some(true),
            permission_mode: Some("accept-edits".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(updated.is_main);
    assert_eq!(
        team.summary(updated.session_id.as_deref().unwrap())
            .permission_mode,
        "accept-edits"
    );
    delete_bot(&team.app.db, &user, &chief.id).unwrap();
}

#[test]
fn names_are_unique_among_live_bots_and_sessions_follow_a_rename() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let chief = team.chief();
    let error = team
        .tool(
            &chief,
            "create_bot",
            json!({ "name": "reviewer", "role": "R" }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_NAME_TAKEN");

    team.tool(
        &chief,
        "update_bot",
        json!({ "bot": "Reviewer", "name": "Auditor" }),
    )
    .unwrap();
    let session = reviewer.session_id.unwrap();
    assert_eq!(team.summary(&session).title, "Auditor");
}

#[test]
fn a_bot_gets_only_a_ready_model() {
    let team = team();
    let key = team.model_key();
    let chief = team.chief();

    let error = team
        .tool(
            &chief,
            "create_bot",
            json!({ "name": "A", "role": "R", "model": "nope/none" }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_MODEL_UNAVAILABLE");
    assert!(error.message.contains(&key), "{}", error.message);

    team.tool(
        &chief,
        "create_bot",
        json!({ "name": "A", "role": "R", "model": key }),
    )
    .unwrap();
    let bot = team.bot("A");
    let session = bot.session_id.clone().unwrap();
    assert_eq!(team.summary(&session).model_id.as_deref(), Some("m1"));

    team.tool(&bot, "update_bot", json!({ "model": "" }))
        .unwrap();
    assert!(team.summary(&session).model_id.is_none());
    assert!(team.summary(&session).provider_id.is_none());
}

#[test]
fn a_bot_works_only_in_projects_the_user_opened() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let session = reviewer.session_id.clone().unwrap();
    let first = team.folder("first");
    let second = team.folder("second");

    let own = team
        .tool(&chief, "update_bot", json!({ "folder": first }))
        .unwrap_err();
    assert!(own.message.contains("Ask the user"), "{}", own.message);

    let error = team
        .tool(
            &chief,
            "update_bot",
            json!({ "bot": "Reviewer", "folder": "/" }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_INVALID_ARGUMENT");

    // Nothing has been said yet, so the conversation just moves.
    team.tool(
        &chief,
        "update_bot",
        json!({ "bot": "Reviewer", "folder": first }),
    )
    .unwrap();
    assert_eq!(team.bot("Reviewer").session_id.as_deref(), Some(&*session));
    assert_eq!(
        team.summary(&session).project_path.as_deref(),
        Some(&*first)
    );

    team.give_history(&session);
    team.tool(
        &chief,
        "update_bot",
        json!({ "bot": "Reviewer", "folder": second }),
    )
    .unwrap();
    let moved = team.bot("Reviewer");
    let next = moved.session_id.clone().unwrap();
    assert_ne!(next, session);
    assert_eq!(team.summary(&next).project_path.as_deref(), Some(&*second));
    assert_eq!(team.summary(&next).team.unwrap().part, 2);
    let old = team.summary(&session);
    assert_eq!(old.project_path.as_deref(), Some(&*first));
    assert_eq!(old.team.unwrap().state, "archived");

    // A closed part no longer speaks for the bot.
    let error = execute(
        &team.app.db,
        &team.app.secrets,
        &session,
        "list_bots",
        json!({}),
    )
    .err()
    .unwrap();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
}

#[test]
fn deleting_a_bot_keeps_its_history_and_frees_the_name() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let session = reviewer.session_id.clone().unwrap();

    delete_bot(&team.app.db, &Actor::User, &reviewer.id).unwrap();

    assert_eq!(team.open().len(), 1);
    assert_eq!(team.summary(&session).team.unwrap().state, "archived");
    assert!(context_for_session(&team.app.db, &session)
        .unwrap()
        .is_none());
    assert_eq!(
        ensure_deletable(&team.app.db, &session).unwrap_err().code,
        "TEAM_FORBIDDEN"
    );
    team.create("Reviewer");
}

#[test]
fn the_context_names_the_bot_and_the_rest_of_the_team() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let context = context_for_session(&team.app.db, reviewer.session_id.as_deref().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(context.bot.name, "Reviewer");
    assert_eq!(context.bot.instructions, "Review diffs.");
    assert_eq!(context.roster.len(), 1);
    assert_eq!(context.roster[0].name, "Chief");
}

#[test]
fn a_newer_team_disables_itself_without_blocking_the_app() {
    let mut team = team();
    let chief = team.chief();
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_meta SET value = '99' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    team.app = AppState::open(team.data.path()).unwrap();

    assert_eq!(open(&team.app.db).unwrap_err().code, "TEAM_UNAVAILABLE");
    let session = chief.session_id.unwrap();
    assert!(context_for_session(&team.app.db, &session)
        .unwrap()
        .is_none());
    assert!(!sessions::list_sessions(&team.app.db).unwrap().is_empty());
}

#[test]
fn an_existing_database_is_backed_up_before_it_gains_team_tables() {
    let team = team();
    sessions::create_session(&team.app.db, None, None, None, None, None).unwrap();
    let conn = team.app.db.conn();
    for table in [
        "team_parts",
        "team_groups",
        "team_bots",
        "team_settings",
        "team_meta",
    ] {
        conn.execute_batch(&format!("DROP TABLE {table}")).unwrap();
    }
    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    let path = team.data.path().join("pi.sqlite");
    let backup = path.with_extension(format!("sqlite.v{user_version}.bak"));
    assert!(!backup.exists(), "a fresh database needs no backup");

    migrations::ensure(conn, &path).unwrap();

    assert!(backup.exists());
    migrations::require_available(conn).unwrap();
    assert_eq!(team.open().len(), 1);
    let after: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(after, user_version, "upstream's version is untouched");
}

#[tokio::test]
async fn bot_conversations_survive_session_delete_and_project_removal() {
    let data = tempfile::tempdir().unwrap();
    let folder = data.path().join("repo");
    fs::create_dir(&folder).unwrap();
    let folder = crate::db::canonical_project_path(folder.to_str().unwrap()).unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    app.db.ensure_project(&folder, false).unwrap();
    let state = Arc::new(Mutex::new(app));
    let (tx, mut notifications) = mpsc::unbounded_channel();
    let call = |method, params| handle_request(state.clone(), method, params, tx.clone());

    let opened = call("team.open", json!({})).await.unwrap();
    assert!(notifications.try_recv().unwrap().contains("team.changed"));
    let chief = opened["bots"][0]["id"].as_str().unwrap().to_string();
    let created = call(
        "team.bot.create",
        json!({ "name": "Coder", "role": "Writes code", "folder": folder }),
    )
    .await
    .unwrap();
    let session = created["bot"]["sessionId"].as_str().unwrap().to_string();

    let error = call("session.delete", json!({ "id": session }))
        .await
        .unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "TEAM_FORBIDDEN");

    call("projects.remove", json!({ "path": folder }))
        .await
        .unwrap();

    let listed = call("session.list", json!({})).await.unwrap();
    let kept = listed["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == session.as_str())
        .expect("the conversation is still there");
    assert!(kept["projectPath"].is_null());
    assert_eq!(kept["team"]["state"], "active");

    let context = call("team.context.forSession", json!({ "sessionId": session }))
        .await
        .unwrap();
    assert_eq!(context["context"]["bot"]["name"], "Coder");
    let listed_by_tool = call(
        "team.tools.execute",
        json!({ "sessionId": session, "turnId": "t", "toolName": "list_bots", "args": {} }),
    )
    .await
    .unwrap();
    assert_eq!(listed_by_tool["bots"].as_array().unwrap().len(), 2);
    let unknown = call(
        "team.bot.update",
        json!({ "botId": chief, "patch": { "isPrivate": true } }),
    )
    .await
    .unwrap_err();
    assert_eq!(unknown.data.unwrap()["errorCode"], "INVALID_PARAMS");
}
