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
        execute(&self.app.db, &self.app.secrets, session, None, name, args).map(|out| out.result)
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
        None,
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

// ---- Bot-to-bot work (03-features §4) -------------------------------------

impl Team {
    /// Run a team tool with the turn it is executing in, so work parenting
    /// resolves the way it does in a live delegation chain.
    fn tool_on_turn(
        &self,
        bot: &Bot,
        turn: Option<&str>,
        name: &str,
        args: Value,
    ) -> TeamResult<Value> {
        let session = bot.session_id.as_deref().unwrap();
        super::tools::execute(&self.app.db, &self.app.secrets, session, turn, name, args)
            .map(|out| out.result)
    }

    fn delegate_to(&self, chief: &Bot, reviewer: &Bot) -> (String, String) {
        let result = self
            .tool_on_turn(chief, None, "delegate_work", json!({
                "to": reviewer.name, "title": "Review the diff", "brief": "Check the parser change."
            }))
            .unwrap();
        let work = result["work"].clone();
        (
            work["id"].as_str().unwrap().to_string(),
            work["toBot"].as_str().unwrap().to_string(),
        )
    }

    /// A live turn on the bot's part, bound to the work's message: the state
    /// a real delivery produces.
    fn turn_for_work(&self, work_id: &str) -> String {
        let message_id: String = self
            .app
            .db
            .conn()
            .query_row(
                "SELECT collaboration_message_id FROM team_work WHERE id = ?1",
                params![work_id],
                |row| row.get(0),
            )
            .unwrap();
        let target: String = self
            .app
            .db
            .conn()
            .query_row(
                "SELECT target_session_id FROM session_collaboration_messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .unwrap();
        let turn = sessions::begin_turn(&self.app.db, &target, None, None).unwrap();
        self.app
            .db
            .conn()
            .execute(
                "UPDATE session_collaboration_messages SET status='running', turn_id=?2 WHERE id=?1",
                params![message_id, turn],
            )
            .unwrap();
        turn
    }

    fn settle_message(&self, work_id: &str, status: &str, text: &str) {
        let message_id: String = self
            .app
            .db
            .conn()
            .query_row(
                "SELECT collaboration_message_id FROM team_work WHERE id = ?1",
                params![work_id],
                |row| row.get(0),
            )
            .unwrap();
        let column = if status == "completed" {
            "result"
        } else {
            "error"
        };
        let sql = format!(
            "UPDATE session_collaboration_messages SET status='{status}', {column}=?2, updated_at=?3 WHERE id=?1"
        );
        self.app
            .db
            .conn()
            .execute(&sql, params![message_id, text, 1234])
            .unwrap();
    }
}

#[test]
fn delegation_creates_work_that_queues_behind_the_targets_turn() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (work_id, to_bot) = team.delegate_to(&chief, &reviewer);

    assert!(work_id.starts_with('W'));
    assert_eq!(to_bot, "Reviewer");
    let listed =
        super::work::list_work(&team.app.db, reviewer.session_id.as_deref().unwrap(), "").unwrap();
    assert_eq!(listed["open"].as_array().unwrap().len(), 1);
    let work = &listed["open"][0];
    assert_eq!(work["state"], "queued");
    assert_eq!(work["toBot"], "Reviewer");
    assert_eq!(work["fromBot"], "Chief");
    // The delegation is one collaboration message toward the target's part,
    // under the reserved team principal, and it reports back on completion.
    let part = open_conversation(&team.app.db, &reviewer.id).unwrap();
    let (kind, plugin, notify): (String, String, bool) = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT kind, plugin_id, notify_on_completion FROM session_collaboration_messages
             WHERE target_session_id = ?1",
            params![part],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (kind.as_str(), plugin.as_str(), notify),
        ("task", "@team", true)
    );
}

#[test]
fn delegation_is_idempotent_by_request_id() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");

    let first = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "Review", "brief": "Check it.",
                "request_id": "req-1",
            }),
        )
        .unwrap();
    let again = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "Review", "brief": "Check it.",
                "request_id": "req-1",
            }),
        )
        .unwrap();
    assert_eq!(again["duplicate"], true);
    assert_eq!(first["work"]["id"], again["work"]["id"]);

    let error = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "Review", "brief": "Check something else.",
                "request_id": "req-1",
            }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_CONFLICT");
}

#[test]
fn delegation_refuses_self_and_wait_cycles() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");

    let error = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Chief", "title": "Self", "brief": "Do it yourself."
            }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_WORK_CYCLE");

    let (work_id, _) = team.delegate_to(&chief, &reviewer);
    let reviewer = team.bot("Reviewer");
    let turn = team.turn_for_work(&work_id);
    // Working W1, Reviewer delegates back to Chief: the chain would bounce
    // forever (acceptance #2).
    let error = team
        .tool_on_turn(
            &reviewer,
            Some(&turn),
            "delegate_work",
            json!({
                "to": "Chief", "title": "Back", "brief": "You do it."
            }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_WORK_CYCLE");
}

#[test]
fn delegation_enforces_the_open_work_cap() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    for index in 0..super::work::MAX_OPEN_WORK_PER_BOT {
        team.app
            .db
            .conn()
            .execute(
                "INSERT INTO team_work (id, to_bot_id, title, brief, state, created_at)
                 VALUES (?1, ?2, 'filler', 'filler', 'queued', ?3)",
                params![format!("Wfiller{index}"), reviewer.id, index],
            )
            .unwrap();
    }
    let error = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "One more", "brief": "Over the cap."
            }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_LIMIT");
}

#[test]
fn delegation_warns_when_the_target_cannot_see_files() {
    let team = team();
    let chief = team.chief();
    team.create("Scout");

    // A folder-less target with a file-bound brief warns at call time, so
    // the delegator learns before the round trip (03 §4.1).
    let warned = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({ "to": "Scout", "title": "Read", "brief": "Read src/utils/parser.ts and report." }),
        )
        .unwrap();
    let warnings = warned["warnings"].as_array().unwrap();
    assert!(warnings.len() == 1, "one warning: {warnings:?}");
    assert!(warnings[0].as_str().unwrap().contains("no working folder"));

    // A brief that names no files does not nag: reasoning work is legitimate
    // without a folder.
    let calm = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({ "to": "Scout", "title": "Think", "brief": "Name three risks of this plan." }),
        )
        .unwrap();
    assert!(calm.get("warnings").is_none());

    // A target whose folder covers the files is not warned about either.
    team.tool(
        &chief,
        "update_bot",
        json!({ "bot": "Scout", "folder": team.folder("scout") }),
    )
    .unwrap();
    let settled = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({ "to": "Scout", "title": "Read again", "brief": "Read src/main.rs and report." }),
        )
        .unwrap();
    assert!(settled.get("warnings").is_none());
}

#[test]
fn delegation_loop_detects_three_identical_rounds() {
    let team = team();
    let chief = team.chief();
    team.create("Reviewer");
    let session = chief.session_id.as_deref().unwrap();
    let brief = json!({ "to": "Reviewer", "title": "Retry", "brief": "Summarize the parser." });
    // `delegate_to` has its own fixed brief; the loop keys on the exact text.
    let round = |team: &Team, chief: &Bot| -> String {
        let result = team
            .tool_on_turn(chief, None, "delegate_work", brief.clone())
            .unwrap();
        result["work"]["id"].as_str().unwrap().to_string()
    };

    // Two identical rounds is persistence, not a loop.
    for _ in 0..2 {
        let work_id = round(&team, &chief);
        team.settle_message(&work_id, "completed", "The parser is fine.");
        assert!(
            super::tools::delegation_loop(&team.app.db, session, "delegate_work", &brief)
                .unwrap()
                .is_none()
        );
    }

    // The third identical round arms the pause (03 §4.2).
    let work_id = round(&team, &chief);
    team.settle_message(&work_id, "completed", "The parser is fine.");
    let paused = super::tools::delegation_loop(&team.app.db, session, "delegate_work", &brief)
        .unwrap()
        .expect("three identical rounds pause");
    assert_eq!(paused.rounds, 3);
    assert_eq!(paused.to, "Reviewer");
    assert!(paused.repeat.contains("parser is fine"));

    // A round with a different outcome breaks the spell: the user fixed
    // something, so the next attempt is fresh work.
    let work_id = round(&team, &chief);
    team.settle_message(&work_id, "failed", "No file tools available.");
    assert!(
        super::tools::delegation_loop(&team.app.db, session, "delegate_work", &brief)
            .unwrap()
            .is_none()
    );

    // Three identical failures pause too: a bot that cannot start is also a
    // spin, not only one that finishes. The earlier failed round joins this
    // trailing run: four identical failure outcomes in a row.
    for _ in 0..3 {
        let work_id = round(&team, &chief);
        team.settle_message(&work_id, "failed", "No file tools available.");
    }
    let paused = super::tools::delegation_loop(&team.app.db, session, "delegate_work", &brief)
        .unwrap()
        .expect("identical failures pause");
    assert_eq!(
        paused.rounds, 4,
        "the trailing run of identical failures counts"
    );

    // A different tool never raises the card.
    assert!(
        super::tools::delegation_loop(&team.app.db, session, "list_work", &json!({}))
            .unwrap()
            .is_none()
    );
}

#[test]
fn ask_back_waits_and_the_answer_resumes_the_work() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (work_id, _) = team.delegate_to(&chief, &reviewer);

    let reviewer = team.bot("Reviewer");
    let turn = team.turn_for_work(&work_id);
    let asked = team
        .tool_on_turn(
            &reviewer,
            Some(&turn),
            "ask_back",
            json!({
                "work_id": work_id, "question": "Which file?"
            }),
        )
        .unwrap();
    let ask_id = asked["asked"].as_str().unwrap().to_string();
    // The work waits; the question is new work toward the delegator.
    let waiting =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    let find = |id: &str, value: &Value| {
        value["open"]
            .as_array()
            .unwrap()
            .iter()
            .find(|work| work["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(find(&work_id, &waiting)["state"], "waiting");

    let chief = team.bot("Chief");
    let answer_turn = team.turn_for_work(&ask_id);
    team.tool_on_turn(
        &chief,
        Some(&answer_turn),
        "answer_work",
        json!({
            "work_id": ask_id, "answer": "src/parser.rs"
        }),
    )
    .unwrap();
    let resumed =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    let work = find(&work_id, &resumed);
    assert_ne!(work["state"], "waiting", "the work resumed with the answer");
    // The answer is new work toward the worker, parented on the resumed work.
    let answered: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT id FROM team_work WHERE parent_work_id = ?1 AND to_bot_id = ?2",
            params![work_id, reviewer.id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        answered.is_some(),
        "the answer carries the waiting work as parent"
    );
}

#[test]
fn cancelling_work_settles_without_waking_the_worker() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (work_id, _) = team.delegate_to(&chief, &reviewer);

    // Only the delegator or a Main Bot cancels; the worker cannot.
    let reviewer = team.bot("Reviewer");
    let error = team
        .tool_on_turn(
            &reviewer,
            None,
            "cancel_work",
            json!({ "work_id": work_id }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");

    let chief = team.bot("Chief");
    let cancelled = team
        .tool_on_turn(
            &chief,
            None,
            "cancel_work",
            json!({
                "work_id": work_id, "reason": "Not needed."
            }),
        )
        .unwrap();
    assert_eq!(cancelled["cancelled"], true);
    let status: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT status FROM session_collaboration_messages WHERE id = (
                SELECT collaboration_message_id FROM team_work WHERE id = ?1)",
            params![work_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "cancelled");
    let listed =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    let settled = listed["settled"]
        .as_array()
        .unwrap()
        .iter()
        .find(|work| work["id"] == work_id)
        .cloned()
        .unwrap();
    assert_eq!(settled["state"], "cancelled");
    // Cancelling again is a no-op, not an error.
    let again = team
        .tool_on_turn(&chief, None, "cancel_work", json!({ "work_id": work_id }))
        .unwrap();
    assert_eq!(again["cancelled"], false);
}

#[test]
fn a_parent_reports_only_after_its_children_settle() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (parent_id, _) = team.delegate_to(&chief, &reviewer);

    let reviewer = team.bot("Reviewer");
    let turn = team.turn_for_work(&parent_id);
    let child = team
        .tool_on_turn(
            &reviewer,
            Some(&turn),
            "delegate_work",
            json!({
                "to": "Chief", "title": "Sub", "brief": "Subtask."
            }),
        )
        .map(|_| ())
        .unwrap_err();
    // Delegating back to the delegator is the cycle the graph check refuses;
    // a real child goes to a third bot instead.
    assert_eq!(child.code, "TEAM_WORK_CYCLE");

    let coder = team.create("Coder");
    let reviewer = team.bot("Reviewer");
    let child = team
        .tool_on_turn(
            &reviewer,
            Some(&turn),
            "delegate_work",
            json!({
                "to": "Coder", "title": "Sub", "brief": "Subtask."
            }),
        )
        .unwrap();
    let child_id = child["work"]["id"].as_str().unwrap().to_string();

    // The parent's own message finished, but the open child holds its result.
    team.settle_message(&parent_id, "completed", "parent reply");
    let chief = team.bot("Chief");
    let listed =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    let find = |id: &str, value: &Value| {
        ["open", "settled"]
            .iter()
            .flat_map(|key| value[*key].as_array().unwrap().iter())
            .find(|work| work["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(find(&parent_id, &listed)["state"], "running");

    team.settle_message(&child_id, "completed", "child reply");
    let listed =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    assert_eq!(find(&parent_id, &listed)["state"], "completed");
    assert_eq!(find(&parent_id, &listed)["result"], "parent reply");
}

#[test]
fn list_work_scopes_own_and_team() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (work_id, _) = team.delegate_to(&chief, &reviewer);

    // An ordinary bot sees only its own work; the team scope needs a Main Bot.
    let reviewer = team.bot("Reviewer");
    let own =
        super::work::list_work(&team.app.db, reviewer.session_id.as_deref().unwrap(), "").unwrap();
    assert_eq!(own["open"].as_array().unwrap().len(), 1);
    let error = super::work::list_work(
        &team.app.db,
        reviewer.session_id.as_deref().unwrap(),
        "team",
    )
    .unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");

    let chief = team.bot("Chief");
    let whole =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "team").unwrap();
    assert_eq!(whole["open"].as_array().unwrap().len(), 1);
    assert_eq!(whole["open"][0]["id"], work_id);
}

#[test]
fn a_note_is_a_silent_message_that_never_wakes() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");

    let noted = team
        .tool_on_turn(
            &chief,
            None,
            "note_bot",
            json!({
                "to": "Reviewer", "text": "The build is green."
            }),
        )
        .unwrap();
    assert_eq!(noted["noted"], "Reviewer");
    let part = open_conversation(&team.app.db, &reviewer.id).unwrap();
    let (kind, notify): (String, bool) = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT kind, notify_on_completion FROM session_collaboration_messages
             WHERE target_session_id = ?1",
            params![part],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((kind.as_str(), notify), ("message", false));
}

#[test]
fn derived_work_states_follow_the_collaboration_message() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (work_id, _) = team.delegate_to(&chief, &reviewer);

    let find = |work_id: &str| {
        let chief = team.bot("Chief");
        let listed =
            super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
        ["open", "settled"]
            .iter()
            .flat_map(|key| listed[*key].as_array().unwrap().iter())
            .find(|work| work["id"] == work_id)
            .cloned()
            .unwrap()
    };
    team.settle_message(&work_id, "completed", "all done");
    let work = find(&work_id);
    assert_eq!(work["state"], "completed");
    assert_eq!(work["result"], "all done");

    let (failed_id, _) = team.delegate_to(&chief, &team.bot("Reviewer"));
    team.settle_message(&failed_id, "failed", "tool error");
    let work = find(&failed_id);
    assert_eq!(work["state"], "failed");
    assert_eq!(work["error"], "tool error");

    let (interrupted_id, _) = team.delegate_to(&chief, &team.bot("Reviewer"));
    team.settle_message(
        &interrupted_id,
        "interrupted",
        "Execution interrupted by application restart",
    );
    let work = find(&interrupted_id);
    assert_eq!(work["state"], "failed");
}

#[test]
fn a_version_one_team_upgrades_to_the_work_tables() {
    let mut team = team();
    let chief = team.chief();
    let (work_id, _) = {
        let reviewer = team.create("Reviewer");
        team.delegate_to(&chief, &reviewer)
    };
    // Pretend this database is still at version 1, then reopen: the upgrade
    // creates the work tables without touching what already exists.
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_meta SET value = '1' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    team.app = AppState::open(team.data.path()).unwrap();
    let bots = open(&team.app.db).unwrap();
    assert!(bots.iter().any(|bot| bot.name == "Chief"));
    assert_eq!(
        team.app
            .db
            .conn()
            .query_row(
                "SELECT value FROM team_meta WHERE key = 'schema_version'",
                [],
                |row| { row.get::<_, String>(0) }
            )
            .unwrap(),
        "5",
        "the reopen upgraded the team to the current schema"
    );
    // The startup fence never replays an unclaimed operation: the queued
    // delegation is interrupted and settles failed, exactly as a restart
    // mid-work reports back once instead of running twice (acceptance #1).
    let listed =
        super::work::list_work(&team.app.db, chief.session_id.as_deref().unwrap(), "").unwrap();
    let work = ["open", "settled"]
        .iter()
        .flat_map(|key| listed[*key].as_array().unwrap().iter())
        .find(|work| work["id"] == work_id)
        .cloned()
        .unwrap();
    assert_eq!(work["state"], "failed");
    assert!(work["error"].as_str().unwrap().contains("interrupted"));
}

#[test]
fn stop_bot_cancels_queued_work_and_reports_the_running_turn() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let (running_id, _) = team.delegate_to(&chief, &reviewer);
    let (queued_id, _) = team.delegate_to(&chief, &reviewer);
    let turn = team.turn_for_work(&running_id);

    // A bot that is neither the target nor a Main Bot cannot stop it.
    let coder = team.create("Coder");
    let error = team
        .tool_on_turn(&coder, None, "stop_bot", json!({ "bot": "Reviewer" }))
        .unwrap_err();
    assert_eq!(error.code, "TEAM_FORBIDDEN");

    let stopped = team
        .tool_on_turn(&chief, None, "stop_bot", json!({ "bot": "Reviewer" }))
        .unwrap();
    assert_eq!(stopped["stopped"], "Reviewer");
    // The running turn is reported for the runtime to interrupt.
    assert_eq!(stopped["session"], reviewer.session_id.clone().unwrap());
    assert_eq!(stopped["turn"], turn);
    // The queued work is cancelled host-side and wakes nobody.
    let statuses: Vec<String> = team
        .app
        .db
        .conn()
        .prepare("SELECT status FROM session_collaboration_messages WHERE id IN (?1, ?2)")
        .unwrap()
        .query_map(
            params![
                queued_id_message(&team, &running_id),
                queued_id_message(&team, &queued_id)
            ],
            |row| row.get(0),
        )
        .unwrap()
        .map(|row| row.unwrap())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    assert!(statuses.contains(&"cancelled".to_string()), "{statuses:?}");
}

fn queued_id_message(team: &Team, work_id: &str) -> String {
    team.app
        .db
        .conn()
        .query_row(
            "SELECT collaboration_message_id FROM team_work WHERE id = ?1",
            params![work_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn deliverable_lists_tasks_and_enrolls_the_riding_notes() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    let coder = team.create("Coder");
    let (work_id, _) = team.delegate_to(&chief, &reviewer);
    team.tool_on_turn(
        &chief,
        None,
        "note_bot",
        json!({
            "to": "Reviewer", "text": "Green build."
        }),
    )
    .unwrap();
    // A note toward a bot with no pending task is not a wake-up.
    team.tool_on_turn(
        &chief,
        None,
        "note_bot",
        json!({
            "to": "Coder", "text": "Idle note."
        }),
    )
    .unwrap();

    let deliverable = super::deliverable_work(&team.app.db).unwrap();
    let deliveries = deliverable["deliveries"].as_array().unwrap();
    assert_eq!(deliveries.len(), 1, "only the task wakes its target");
    assert_eq!(
        deliveries[0]["sessionId"],
        reviewer.session_id.clone().unwrap()
    );
    assert_eq!(deliveries[0]["notes"], 1, "the note rides the task's batch");
    assert!(deliveries[0]["content"]
        .as_str()
        .unwrap()
        .contains("Check the parser change."));
    // The riding note now shares the task's admission; the idle note waits.
    let part = reviewer.session_id.clone().unwrap();
    let task_message = queued_id_message(&team, &work_id);
    let (_turn, input, _ceiling) = crate::session_collaboration::begin_delivery(
        &team.app.db,
        &part,
        &task_message,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(
        input.content.contains("Check the parser change."),
        "the task leads the turn input"
    );
    assert!(
        input.content.contains("Green build."),
        "the riding note follows the task into the same turn input"
    );
    let bound: Vec<(String, String, String)> = team
        .app
        .db
        .conn()
        .prepare(
            "SELECT kind, status, content FROM session_collaboration_messages
             WHERE id IN (SELECT collaboration_message_id FROM team_work WHERE id = ?1)
                OR (plugin_id = '@team' AND kind = 'message' AND content LIKE '%Green build%')",
        )
        .unwrap()
        .query_map(params![work_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        bound,
        vec![
            ("task".into(), "running".into(), input.content.clone()),
            (
                "message".into(),
                "completed".into(),
                "Note from Chief:\n\nGreen build.".into()
            ),
        ],
        "the task row carries the merged batch text; the note is delivered, not turn-bound"
    );
    let idle: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT status FROM session_collaboration_messages
             WHERE plugin_id = '@team' AND kind = 'message' AND target_session_id = ?1",
            params![coder.session_id.clone().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(idle, "queued", "a note without a task never wakes anyone");
}

#[test]
fn a_created_bot_records_its_creator_and_inherits_the_folder() {
    let team = team();
    let chief = team.chief();
    let repo = team.folder("repo");
    // Only the user sets the lead's own folder: a bot cannot roll the part
    // its own turn runs in.
    super::bots::update(
        &team.app.db,
        &team.app.secrets,
        &Actor::User,
        &chief.id,
        BotPatch {
            folder: Some(repo.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    // Absent folder: the bot works where its creator works (03 §2).
    team.tool(
        &chief,
        "create_bot",
        json!({ "name": "Coder", "role": "Writes code" }),
    )
    .unwrap();
    let coder = team.bot("Coder");
    assert_eq!(coder.project_path.as_deref(), Some(repo.as_str()));
    let creator: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT created_by_bot_id FROM team_bots WHERE id = ?1",
            params![coder.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        creator.as_deref(),
        Some(chief.id.as_str()),
        "the creator is recorded"
    );

    // A bot the user creates directly has no creator.
    let user_made = super::bots::create(
        &team.app.db,
        &team.app.secrets,
        &Actor::User,
        NewBot {
            name: "Handmade".into(),
            role: "Built in settings".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let creator: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT created_by_bot_id FROM team_bots WHERE id = ?1",
            params![user_made.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        creator, None,
        "the user's own bots grant no workspace access"
    );
}

#[test]
fn a_version_two_team_backfills_the_lead_as_creator() {
    let mut team = team();
    let _chief = team.chief();
    team.create("Reviewer");
    // Pretend this database predates the creator column: the recording the
    // create just made is undone, so only the migration's backfill can
    // restore it.
    team.app
        .db
        .conn()
        .execute("UPDATE team_bots SET created_by_bot_id = NULL", [])
        .unwrap();
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_meta SET value = '2' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    team.app = AppState::open(team.data.path()).unwrap();
    let bots = open(&team.app.db).unwrap();
    let chief = bots.iter().find(|bot| bot.name == "Chief").unwrap();
    let reviewer = bots.iter().find(|bot| bot.name == "Reviewer").unwrap();
    let creator: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT created_by_bot_id FROM team_bots WHERE id = ?1",
            params![reviewer.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        creator.as_deref(),
        Some(chief.id.as_str()),
        "the lead adopted the pre-column bots"
    );
    let lead_creator: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT created_by_bot_id FROM team_bots WHERE id = ?1",
            params![chief.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(lead_creator, None, "the lead has no creator");
}

#[test]
fn a_version_three_team_is_healed_by_the_repair_step() {
    let mut team = team();
    let _chief = team.chief();
    team.create("Reviewer");
    // A profile that already ran the broken v3 backfill: the column exists
    // and the version says 3, but the pre-column bots kept no creator.
    team.app
        .db
        .conn()
        .execute("UPDATE team_bots SET created_by_bot_id = NULL", [])
        .unwrap();
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_meta SET value = '3' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    team.app = AppState::open(team.data.path()).unwrap();
    let bots = open(&team.app.db).unwrap();
    let chief = bots.iter().find(|bot| bot.name == "Chief").unwrap();
    let reviewer = bots.iter().find(|bot| bot.name == "Reviewer").unwrap();
    let creator: Option<String> = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT created_by_bot_id FROM team_bots WHERE id = ?1",
            params![reviewer.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        creator.as_deref(),
        Some(chief.id.as_str()),
        "the repair step adopts the pre-column bots"
    );
    let version: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT value FROM team_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "5");
}

#[test]
fn a_version_four_team_gains_the_work_dir_column() {
    let mut team = team();
    let chief = team.chief();
    let _ = chief;
    team.create("Reviewer");
    // A profile at v4 has no work_dir column; the reopen runs the v5 step.
    team.app
        .db
        .conn()
        .execute(
            "UPDATE team_meta SET value = '4' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    team.app = AppState::open(team.data.path()).unwrap();
    let version: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT value FROM team_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "5");
    let has_column: bool = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('team_work') WHERE name = 'work_dir')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(has_column, "the v5 step added the column");
}

#[test]
fn delegation_with_a_work_dir_rides_the_message_and_the_delivery() {
    let team = team();
    let chief = team.chief();
    // The lead works in a folder the user opened; the per-task folder must be
    // one of the user's projects too.
    let folder = team.folder("workspace");
    update_bot(
        &team.app.db,
        &team.app.secrets,
        &Actor::User,
        &chief.id,
        BotPatch {
            folder: Some(folder.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let chief = team.bot("Chief");
    let reviewer = team.create("Reviewer");

    let result = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "Read there", "brief": "Summarize the parser.",
                "work_dir": folder,
            }),
        )
        .unwrap();
    let work = &result["work"];
    assert_eq!(work["workDir"].as_str(), Some(folder.as_str()));

    // The delivered task names the folder, so the worker model sees it.
    let part = open_conversation(&team.app.db, &team.bot("Reviewer").id).unwrap();
    let content: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT content FROM session_collaboration_messages WHERE target_session_id = ?1",
            params![part],
            |row| row.get(0),
        )
        .unwrap();
    assert!(content.contains(&format!("Working folder for this task: {folder}")));

    // The deliverable and the per-message lookup both carry it, which is how
    // main injects the turn's workspace (02 §7.3).
    let deliveries = super::work::deliverable(&team.app.db).unwrap();
    assert_eq!(
        deliveries["deliveries"][0]["workDir"].as_str(),
        Some(folder.as_str())
    );
    let message_id: String = team
        .app
        .db
        .conn()
        .query_row(
            "SELECT collaboration_message_id FROM team_work WHERE id = ?1",
            params![work["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        super::work::work_dir_for_message(&team.app.db, &message_id)
            .unwrap()
            .as_deref(),
        Some(folder.as_str())
    );
    let _ = reviewer;
}

#[test]
fn a_work_dir_outside_the_access_set_needs_the_user() {
    let team = team();
    let chief = team.chief();
    let reviewer = team.create("Reviewer");
    // Two opened projects: the lead works in one, not the other.
    let home = team.folder("home");
    let away = team.folder("away");
    update_bot(
        &team.app.db,
        &team.app.secrets,
        &Actor::User,
        &chief.id,
        BotPatch {
            folder: Some(home.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let chief = team.bot("Chief");

    let args =
        json!({ "to": "Reviewer", "title": "Read", "brief": "Summarize.", "work_dir": away });
    // Inside the access set (the lead's own folder) delegates silently.
    let inside =
        json!({ "to": "Reviewer", "title": "Read", "brief": "Summarize.", "work_dir": home });
    assert!(
        super::tools::work_dir_request(
            &team.app.db,
            chief.session_id.as_deref().unwrap(),
            "delegate_work",
            &inside,
        )
        .unwrap()
        .is_none(),
        "the lead's own folder needs no card"
    );
    // Outside it, the card carries the folder and what the set does cover.
    let request = super::tools::work_dir_request(
        &team.app.db,
        chief.session_id.as_deref().unwrap(),
        "delegate_work",
        &args,
    )
    .unwrap()
    .expect("an out-of-set folder raises the card");
    assert_eq!(request.work_dir, away);
    assert!(request.access_set.contains(&home), "the card shows the set");
    // The delegation itself stores what the card approved.
    let result = team
        .tool_on_turn(&chief, None, "delegate_work", args.clone())
        .unwrap();
    assert_eq!(result["work"]["workDir"].as_str(), Some(away.as_str()));
    let _ = reviewer;
}

#[test]
fn a_work_dir_the_user_never_opened_is_refused() {
    let team = team();
    let chief = team.chief();
    team.create("Reviewer");
    let error = team
        .tool_on_turn(
            &chief,
            None,
            "delegate_work",
            json!({
                "to": "Reviewer", "title": "Read", "brief": "Summarize.",
                "work_dir": "/not/a/project",
            }),
        )
        .unwrap_err();
    assert_eq!(error.code, "TEAM_INVALID_ARGUMENT");
}

#[test]
fn the_context_tells_the_bot_where_everyone_works() {
    let team = team();
    let chief = team.chief();
    let repo = team.folder("repo");
    let other = team.folder("other");
    super::bots::update(
        &team.app.db,
        &team.app.secrets,
        &Actor::User,
        &chief.id,
        BotPatch {
            folder: Some(repo.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    // Coder works elsewhere on purpose; Reviewer inherits the chief's folder.
    team.tool(
        &chief,
        "create_bot",
        json!({ "name": "Coder", "role": "Writes code", "folder": other }),
    )
    .unwrap();
    team.tool(
        &chief,
        "create_bot",
        json!({ "name": "Reviewer", "role": "Reviews diffs" }),
    )
    .unwrap();

    let context = context_for_session(&team.app.db, chief.session_id.as_deref().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(context.bot.folder.as_deref(), Some(repo.as_str()));
    let coder = context
        .roster
        .iter()
        .find(|bot| bot.name == "Coder")
        .unwrap();
    assert_eq!(coder.folder.as_deref(), Some(other.as_str()));
    let reviewer = context
        .roster
        .iter()
        .find(|bot| bot.name == "Reviewer")
        .unwrap();
    assert_eq!(reviewer.folder.as_deref(), Some(repo.as_str()));
}
