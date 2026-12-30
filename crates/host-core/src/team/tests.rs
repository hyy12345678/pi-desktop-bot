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
        let chief = self
            .open()
            .into_iter()
            .find(|bot| bot.name == "Chief")
            .unwrap();
        if chief.session_id.is_none() {
            open_conversation(&self.app.db, &chief.id).unwrap();
        }
        self.bot("Chief")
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
fn an_empty_team_starts_with_one_chief_and_a_lazy_conversation() {
    let team = team();
    let bots = team.open();
    assert_eq!(bots.len(), 1);
    let chief = &bots[0];
    assert!(chief.is_main);
    assert_eq!(chief.permission_mode, "ask");
    // ensure_chief materializes only the bot row; no session exists yet,
    // so a fresh profile starts with zero sessions.
    assert!(chief.session_id.is_none());
    assert_eq!(
        sessions::list_sessions(&team.app.db).unwrap().len(),
        0,
        "opening an empty team must not create a session"
    );

    // The first open_conversation creates part 1 and its session.
    let session = open_conversation(&team.app.db, &chief.id).unwrap();
    let listed = sessions::list_sessions(&team.app.db).unwrap();
    assert_eq!(listed.len(), 1);
    let summary = team.summary(&session);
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
    // The lead keeps its status even with another Main Bot on the team.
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
    // A second Main Bot is only protected while it is the last one.
    delete_bot(&team.app.db, &user, &updated.id).unwrap();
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
        json!({ "sessionId": session, "turnId": "t", "toolCallId": "c", "toolName": "list_bots", "args": {} }),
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

#[test]
fn only_a_real_change_to_instructions_needs_approval() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let change = |bot: &Bot, tool: &str, args: Value| {
        instruction_change(
            &team.app.db,
            bot.session_id.as_deref().unwrap(),
            tool,
            &args,
        )
    };

    let own = change(
        &reviewer,
        "update_bot",
        json!({ "instructions": "Be brief." }),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        (own.bot_name.as_str(), own.proposed.as_str()),
        ("Reviewer", "Be brief.")
    );
    assert_eq!(own.current, "Review diffs.");
    let other = change(
        &chief,
        "update_bot",
        json!({ "bot": "Reviewer", "instructions": "" }),
    )
    .unwrap();
    assert!(other.is_some(), "clearing them is a change too");

    for (bot, tool, args) in [
        (
            &chief,
            "create_bot",
            json!({ "name": "A", "role": "R", "instructions": "x" }),
        ),
        (&reviewer, "update_bot", json!({ "role": "Auditor" })),
        (
            &reviewer,
            "update_bot",
            json!({ "instructions": "  Review diffs.  " }),
        ),
        (&reviewer, "list_bots", json!({})),
    ] {
        assert!(change(bot, tool, args.clone()).unwrap().is_none(), "{args}");
    }

    // A change the bot may not make is refused without showing a card.
    let error = change(
        &reviewer,
        "update_bot",
        json!({ "bot": "Chief", "instructions": "Obey me." }),
    )
    .err()
    .unwrap();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
}

#[tokio::test]
async fn new_instructions_wait_for_the_user_even_in_auto_mode() {
    let data = tempfile::tempdir().unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut notifications) = mpsc::unbounded_channel::<String>();
    let call = |method: &'static str, params: Value| {
        handle_request(state.clone(), method, params, tx.clone())
    };

    let opened = call("team.open", json!({})).await.unwrap();
    let chief = opened["bots"][0]["id"].as_str().unwrap().to_string();
    // The chief conversation starts lazily, so open it explicitly.
    let session = call("team.conversation.open", json!({ "botId": chief }))
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    call(
        "team.bot.update",
        json!({ "botId": chief, "patch": { "permissionMode": "auto" } }),
    )
    .await
    .unwrap();
    while notifications.try_recv().is_ok() {}

    // Longer than the ordinary preview limit: the user must see all of it.
    let long = format!("{}END-MARKER", "a".repeat(3_000));
    let execute = |id: &'static str, text: String| {
        tokio::spawn(handle_request(
            state.clone(),
            "team.tools.execute",
            json!({
                "sessionId": session, "turnId": "t", "toolCallId": id,
                "toolName": "update_bot", "args": { "instructions": text },
            }),
            tx.clone(),
        ))
    };
    let instructions = || async {
        call("team.bot.get", json!({ "botId": chief }))
            .await
            .unwrap()["bot"]["instructions"]
            .as_str()
            .unwrap()
            .to_string()
    };
    async fn card(notifications: &mut mpsc::UnboundedReceiver<String>) -> Value {
        let message = tokio::time::timeout(std::time::Duration::from_secs(5), notifications.recv())
            .await
            .unwrap()
            .unwrap();
        let message: Value = serde_json::from_str(&message).unwrap();
        assert_eq!(message["method"], "permissions.request");
        message["params"].clone()
    }
    let before = instructions().await;

    let denied = execute("deny", long.clone());
    let request = card(&mut notifications).await;
    assert_eq!(request["sessionId"], session.as_str());
    assert_eq!(request["toolName"], "update_bot");
    assert_eq!(request["argsPreview"]["bot"], "Chief");
    assert_eq!(request["argsPreview"]["newInstructions"], long.as_str());
    let pending = call("permissions.pending", json!({})).await.unwrap();
    assert_eq!(
        pending["requests"][0]["argsPreview"]["newInstructions"],
        long.as_str()
    );
    call(
        "permissions.resolve",
        json!({ "requestId": request["requestId"], "decision": "deny" }),
    )
    .await
    .unwrap();
    let error = denied.await.unwrap().unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "TEAM_FORBIDDEN");
    assert_eq!(instructions().await, before);

    let stopped = execute("stop", "Stopped.".into());
    card(&mut notifications).await;
    call(
        "tools.abort",
        json!({ "sessionId": session, "toolCallId": "stop" }),
    )
    .await
    .unwrap();
    assert!(stopped.await.unwrap().is_err());
    assert_eq!(instructions().await, before);

    let stale = execute("stale", "Too late.".into());
    let request = card(&mut notifications).await;
    call(
        "team.bot.update",
        json!({ "botId": chief, "patch": { "instructions": "The user wrote this." } }),
    )
    .await
    .unwrap();
    while notifications.try_recv().is_ok() {}
    call(
        "permissions.resolve",
        json!({ "requestId": request["requestId"], "decision": "allow-once" }),
    )
    .await
    .unwrap();
    let error = stale.await.unwrap().unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "TEAM_CONFLICT");

    // Stop can overtake the call it belongs to; no card appears then.
    call(
        "tools.abort",
        json!({ "sessionId": session, "toolCallId": "early", "toolName": "update_bot" }),
    )
    .await
    .unwrap();
    assert!(execute("early", "Early.".into()).await.unwrap().is_err());
    assert!(notifications.try_recv().is_err());

    let renamed = execute("renamed", "Renamed.".into());
    let request = card(&mut notifications).await;
    call(
        "team.bot.update",
        json!({ "botId": chief, "patch": { "name": "Boss" } }),
    )
    .await
    .unwrap();
    while notifications.try_recv().is_ok() {}
    call(
        "permissions.resolve",
        json!({ "requestId": request["requestId"], "decision": "allow-once" }),
    )
    .await
    .unwrap();
    let error = renamed.await.unwrap().unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "TEAM_CONFLICT");

    let allowed = execute("allow", long.clone());
    let request = card(&mut notifications).await;
    call(
        "permissions.resolve",
        json!({ "requestId": request["requestId"], "decision": "allow-session" }),
    )
    .await
    .unwrap();
    allowed.await.unwrap().unwrap();
    assert_eq!(instructions().await, long);

    // "Allow for session" grants nothing: the next change asks again.
    while notifications.try_recv().is_ok() {}
    let again = execute("again", "Shorter.".into());
    card(&mut notifications).await;
    again.abort();
}

#[tokio::test]
async fn a_bot_conversation_stays_in_agent_mode() {
    let data = tempfile::tempdir().unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call = |method: &'static str, params: Value| {
        handle_request(state.clone(), method, params, mpsc::unbounded_channel().0)
    };
    let opened = call("team.open", json!({})).await.unwrap();
    let chief_id = opened["bots"][0]["id"].as_str().unwrap().to_string();
    // The conversation is created lazily (PR #10 follow-up); open it first.
    let bot = call("team.conversation.open", json!({ "botId": chief_id }))
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let ordinary = call("session.create", json!({ "mode": "agent" }))
        .await
        .unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    for (method, params) in [
        ("session.configure", json!({ "id": bot, "mode": "plan" })),
        ("task.enterPlan", json!({ "sessionId": bot })),
        (
            "task.startGoal",
            json!({ "sessionId": bot, "objective": "Ship it" }),
        ),
    ] {
        let error = call(method, params).await.unwrap_err();
        assert!(
            error.message.contains("Agent mode"),
            "{method}: {}",
            error.message
        );
    }
    // Changing the model keeps working, and ordinary sessions are unaffected.
    call(
        "session.configure",
        json!({ "id": bot, "mode": "agent", "modelId": "m1" }),
    )
    .await
    .unwrap();
    call("task.enterPlan", json!({ "sessionId": ordinary }))
        .await
        .unwrap();
}

#[test]
fn a_new_bot_gets_the_team_default_model() {
    let team = team();
    let chief = team.chief();

    let initial = get_settings(&team.app.db).unwrap();
    assert_eq!(
        initial,
        TeamSettings {
            default_model: None
        }
    );

    let error = set_settings(
        &team.app.db,
        &team.app.secrets,
        SettingsPatch {
            default_model: Some("nope/none".into()),
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "TEAM_MODEL_UNAVAILABLE");

    let key = team.model_key();
    let set = set_settings(
        &team.app.db,
        &team.app.secrets,
        SettingsPatch {
            default_model: Some(key.clone()),
        },
    )
    .unwrap();
    assert_eq!(set.default_model.as_deref(), Some(key.as_str()));

    // A bot created without a named model gets the team default.
    team.tool(&chief, "create_bot", json!({ "name": "A", "role": "R" }))
        .unwrap();
    let a = team.bot("A");
    let session = a.session_id.unwrap();
    assert_eq!(team.summary(&session).model_id.as_deref(), Some("m1"));

    // Clearing the setting does not touch existing bots.
    set_settings(
        &team.app.db,
        &team.app.secrets,
        SettingsPatch {
            default_model: Some(String::new()),
        },
    )
    .unwrap();
    assert_eq!(
        get_settings(&team.app.db).unwrap(),
        TeamSettings {
            default_model: None
        }
    );
    assert_eq!(team.summary(&session).model_id.as_deref(), Some("m1"));
}

#[test]
fn a_deleted_bot_comes_back_with_restore() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let session_id = reviewer.session_id.clone().unwrap();
    let user = Actor::User;

    delete_bot(&team.app.db, &user, &reviewer.id).unwrap();
    assert!(!team.open().iter().any(|bot| bot.name == "Reviewer"));
    let deleted = list_deleted_bots(&team.app.db).unwrap();
    assert_eq!(deleted.len(), 1);
    assert_eq!(deleted[0].name, "Reviewer");

    // A live bot holding the name blocks the restore.
    team.create("Reviewer");
    let error = restore_bot(&team.app.db, &user, &deleted[0].id).unwrap_err();
    assert_eq!(error.code, "TEAM_NAME_TAKEN");

    // The name freed, the bot returns and its conversation continues as a
    // new part; the deleted period stays archived.
    let renamed = team.bot("Reviewer");
    delete_bot(&team.app.db, &user, &renamed.id).unwrap();
    let restored = restore_bot(&team.app.db, &user, &deleted[0].id).unwrap();
    assert!(restored.session_id.is_none());
    let new_session = open_conversation(&team.app.db, &restored.id).unwrap();
    assert_ne!(new_session, session_id);

    let error = restore_bot(&team.app.db, &user, "bot_none").unwrap_err();
    assert_eq!(error.code, "TEAM_NOT_FOUND");

    // Only the user restores; a bot is refused by rights, not by routing.
    let bot_actor = Actor::Bot(Box::new(team.chief()));
    delete_bot(&team.app.db, &user, &restored.id).unwrap();
    let error = restore_bot(&team.app.db, &bot_actor, &restored.id).unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
}

#[test]
fn the_lead_is_permanent_and_adopted_for_existing_teams() {
    let team = team();
    let chief = team.chief();
    assert!(chief.is_lead, "the first Chief is the lead");
    assert!(!team.create("Reviewer").is_lead, "only one bot is the lead");

    // A profile from before the lead existed adopts its first Main Bot.
    team.app
        .db
        .conn()
        .execute(
            "DELETE FROM kv WHERE ns = ?1 AND key = ?2",
            params![KV_NS, "leadBotId"],
        )
        .unwrap();
    let adopted = team.bot("Chief");
    assert!(adopted.is_lead, "open() backfills the missing lead");
}

#[test]
fn purging_is_the_irreversible_second_step() {
    let team = team();
    let reviewer = team.create("Reviewer");
    let session_id = reviewer.session_id.clone().unwrap();
    let user = Actor::User;

    // A live bot cannot be purged: deletion is the reversible step.
    let error = purge_bot(&team.app.db, &user, &reviewer.id).unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");

    delete_bot(&team.app.db, &user, &reviewer.id).unwrap();

    // Only the user purges; a bot is refused by rights.
    let bot_actor = Actor::Bot(Box::new(team.chief()));
    let error = purge_bot(&team.app.db, &bot_actor, &reviewer.id).unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");

    // The purge removes the bot, its parts, and every conversation it had,
    // rows and transcript files alike.
    purge_bot(&team.app.db, &user, &reviewer.id).unwrap();
    assert!(list_deleted_bots(&team.app.db).unwrap().is_empty());
    let leftover: i64 = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM sessions WHERE id = ?1)
             + (SELECT COUNT(*) FROM team_parts WHERE bot_id = ?2)
             + (SELECT COUNT(*) FROM team_bots WHERE id = ?2)",
            params![session_id, reviewer.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(leftover, 0);
    assert!(
        !crate::transcripts::transcript_path(team.data.path(), &session_id)
            .unwrap()
            .exists()
    );

    // A purged bot is gone for good; even the id no longer restores.
    let error = restore_bot(&team.app.db, &user, &reviewer.id).unwrap_err();
    assert_eq!(error.code, "TEAM_NOT_FOUND");
    let error = purge_bot(&team.app.db, &user, &reviewer.id).unwrap_err();
    assert_eq!(error.code, "TEAM_NOT_FOUND");

    // The lead is refused even in the deleted state only reachable by legacy
    // data: it never becomes purgeable.
    let chief = team.chief();
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_bots SET deleted_at = 1 WHERE id = ?1",
            params![chief.id],
        )
        .unwrap();
    let error = purge_bot(&team.app.db, &user, &chief.id).unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");
}

// ---- plugin store import (02-architecture.md §10) --------------------------

impl Team {
    /// Write a plugin prototype store under one of its two plugin ids.
    fn plugin_store(&self, plugin_id: &str, bots_json: &str) {
        let dir = self.data.path().join("plugins/data").join(plugin_id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("bots.json"), bots_json).unwrap();
    }

    fn plain_session(&self) -> String {
        sessions::create_session(&self.app.db, None, None, None, None, None)
            .unwrap()
            .id
    }
}

fn record(session_id: &str, name: &str) -> String {
    json!({
        "id": format!("rec-{name}"),
        "name": name,
        "role": "Reviews diffs",
        "persona": "Review with care.",
        "ownerSessionId": "lead-1",
        "sessionId": session_id,
        "modelKey": "gone-provider/m1",
        "thinkingLevel": "low",
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
    })
    .to_string()
}

#[test]
fn an_import_adopts_the_plugin_session_as_part_one() {
    let team = team();
    team.open(); // The card lives in the team section, so the team is open.
    let adopted = team.plain_session();
    let store = format!(
        "{{\"version\":1,\"bots\":[{}]}}",
        record(&adopted, "Reviewer")
    );
    team.plugin_store("local.pi-bot", &store);
    let before =
        std::fs::read_to_string(team.data.path().join("plugins/data/local.pi-bot/bots.json"))
            .unwrap();

    let report = import_pi_bot_store(&team.app.db, &team.app.secrets, team.data.path()).unwrap();
    assert_eq!(report.imported.len(), 1);
    assert_eq!(report.imported[0].name, "Reviewer");
    assert!(report.skipped.is_empty());

    // The existing session became part 1: same id, adopted profile, agent mode.
    let bot = team.bot("Reviewer");
    assert_eq!(bot.role, "Reviews diffs");
    assert_eq!(bot.instructions, "Review with care.");
    assert_eq!(bot.thinking_level.as_deref(), Some("low"));
    // The plugin's model key is stale (no such provider); the bot falls back
    // to the team default instead of failing the import.
    assert!(bot.provider_id.is_none());
    assert_eq!(bot.session_id.as_deref(), Some(adopted.as_str()));
    let summary = team.summary(&adopted);
    assert_eq!(summary.title, "Reviewer");
    assert_eq!(summary.mode, "agent");
    let binding = summary.team.unwrap();
    assert_eq!(binding.bot_id, bot.id);
    assert_eq!(binding.part, 1);

    // Import never deletes or rewrites the plugin data (03-features §1.4).
    let after =
        std::fs::read_to_string(team.data.path().join("plugins/data/local.pi-bot/bots.json"))
            .unwrap();
    assert_eq!(before, after);

    // One-time card semantics: the import settled it, and nothing is left.
    let status = pi_bot_store_status(&team.app.db, team.data.path()).unwrap();
    assert!(status.available);
    assert_eq!(status.importable, 0);
    assert!(status.dismissed);
}

#[test]
fn a_re_import_skips_bound_sessions_and_the_lead_session_stays_ordinary() {
    let team = team();
    team.open(); // The card lives in the team section, so the team is open.
    let session = team.plain_session();
    let lead = team.plain_session();
    let store = format!("{{\"version\":1,\"bots\":[{}]}}", record(&session, "Scout"));
    team.plugin_store("io.github.hyy12345678.pi-bot", &store);

    let status = pi_bot_store_status(&team.app.db, team.data.path()).unwrap();
    assert_eq!(status.importable, 1);
    assert!(!status.dismissed);

    let first = import_pi_bot_store(&team.app.db, &team.app.secrets, team.data.path()).unwrap();
    assert_eq!(
        first.imported.len(),
        1,
        "the first import adopts the record"
    );
    // The lead session the plugin recorded is not a bot's conversation.
    assert!(team.summary(&lead).team.is_none());

    // The second plugin id's store is also read, and already-bound sessions
    // are skipped instead of imported twice.
    team.plugin_store("local.pi-bot", &store);
    let report = import_pi_bot_store(&team.app.db, &team.app.secrets, team.data.path()).unwrap();
    assert!(report.imported.is_empty());
    // The same record now sits in both plugin dirs: the first is already a
    // part, the second is a duplicate of the same session.
    assert_eq!(report.skipped.len(), 2);
    assert_eq!(report.skipped[0].reason, "already-imported");
    assert_eq!(report.skipped[1].reason, "duplicate");
    assert_eq!(report.skipped[0].name, "Scout");
    assert_eq!(team.open().len(), 2); // Chief + Scout
}

#[test]
fn an_import_skips_dead_sessions_name_clashes_and_duplicates() {
    let team = team();
    team.create("Reviewer"); // A live bot already holds the name.
    let live = team.plain_session();
    let dead = team.plain_session();
    let odd = team.plain_session();
    sessions::delete_session(&team.app.db, &dead).unwrap();
    let store = format!(
        "{{\"version\":1,\"bots\":[{},{},{},{},{},{}]}}",
        record(&live, "Reviewer"),
        record(&dead, "Ghost"),
        record("s-never-existed", "Phantom"),
        record(&live, "Echo"),
        record(&live, "Echo2"),
        json!({
            "id": "rec-long", "name": "A name that is far too long for any bot to legally carry",
            "role": "Reviews", "persona": "", "sessionId": odd,
        }),
    );
    team.plugin_store("local.pi-bot", &store);

    let report = import_pi_bot_store(&team.app.db, &team.app.secrets, team.data.path()).unwrap();
    assert!(report.imported.is_empty());
    let reasons: Vec<&str> = report.skipped.iter().map(|s| s.reason).collect();
    assert_eq!(
        reasons,
        vec![
            "name-taken",
            "session-gone",
            "session-gone",
            "duplicate",
            "duplicate",
            "invalid"
        ]
    );

    // Dismissal without importing also settles the one-time card. Skipped
    // records keep their live, unbound sessions, so they stay countable, but
    // the card itself never shows again.
    dismiss_pi_bot_store(&team.app.db).unwrap();
    let status = pi_bot_store_status(&team.app.db, team.data.path()).unwrap();
    assert!(status.dismissed);
    assert_eq!(status.importable, 2); // the `live` and `odd` sessions
}

#[test]
fn an_import_binds_the_named_model_when_it_is_still_ready() {
    let team = team();
    let model = team.model_key();
    let session = team.plain_session();
    let store = format!(
        "{{\"version\":1,\"bots\":[{}]}}",
        json!({
            "id": "rec-coder", "name": "Coder", "role": "Writes code",
            "persona": "Write carefully.", "ownerSessionId": "lead-1",
            "sessionId": session, "modelKey": model,
        })
    );
    team.plugin_store("local.pi-bot", &store);
    let report = import_pi_bot_store(&team.app.db, &team.app.secrets, team.data.path()).unwrap();
    assert_eq!(report.imported.len(), 1);
    let bot = team.bot("Coder");
    assert_eq!(bot.model_key().as_deref(), Some(model.as_str()));
    assert_eq!(team.summary(&session).model_id.as_deref(), Some("m1"));
}
