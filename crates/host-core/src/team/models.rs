//! Which models a bot may be given: configured, enabled, and with credentials.
//! The "Available for AI delegation" opt-in does not apply, because a bot is a
//! user-visible identity whose model the user can see and change (03 §2.2).

use super::{TeamError, TeamResult};
use crate::db::Database;
use crate::providers;
use crate::secrets::SecretStore;

const LISTED_IN_ERROR: usize = 30;

pub(super) struct ModelRef {
    pub provider_id: String,
    pub model_id: String,
}

fn ready(db: &Database, secrets: &SecretStore) -> TeamResult<Vec<(String, ModelRef)>> {
    let mut models = Vec::new();
    for provider in providers::list_providers(db, secrets, false)? {
        if !provider.has_secret && provider.auth_kind != "none" {
            continue;
        }
        for binding in &provider.models {
            models.push((
                format!("{}/{}", provider.id, binding.id),
                ModelRef {
                    provider_id: provider.id.clone(),
                    model_id: binding.id.clone(),
                },
            ));
        }
    }
    Ok(models)
}

/// Resolve a `providerId/modelId` key. Keys are matched whole, so an id that
/// itself contains `/` stays unambiguous.
pub(super) fn resolve(db: &Database, secrets: &SecretStore, key: &str) -> TeamResult<ModelRef> {
    let models = ready(db, secrets)?;
    let listed: Vec<String> = models
        .iter()
        .take(LISTED_IN_ERROR)
        .map(|(key, _)| key.clone())
        .collect();
    models
        .into_iter()
        .find(|(candidate, _)| candidate == key)
        .map(|(_, model)| model)
        .ok_or_else(|| {
            TeamError::new(
                "TEAM_MODEL_UNAVAILABLE",
                if listed.is_empty() {
                    "No model is ready. Ask the user to add a provider in Settings.".to_string()
                } else {
                    format!(
                        "Model \"{key}\" is not available. Leave model empty or use one of: {}",
                        listed.join(", ")
                    )
                },
            )
        })
}
