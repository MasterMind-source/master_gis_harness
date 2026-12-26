use super::{
    credentials::{credential_report, CREDENTIAL},
    projection::{
        is_operation_id, operation_report, policy_report, project_fields, ModelRate, STATUS_FIELDS,
    },
    workbench::{workbench, WorkbenchGrant},
    Core, IPC,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const DEV: &str = "gis-pack-geoai-dev";
const ALL: &str = "gis-pack-workbench-all";

/// First-run policy fields accepted from the main window. Credentials stay in the OS keyring.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitialPolicy {
    candidate_id: String,
    rates: BTreeMap<String, ModelRate>,
    budget_cap: Option<u64>,
}

/// CAS updates the four launcher tunables and retains the saved tariffs and budget.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    probe_timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    startup_timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    concurrency: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_bytes: Option<u64>,
}

/// The renderer cannot select a CLI, a root, a URL or the shutdown action.
#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Request {
    List {},
    Status {},
    Usage {},
    CredentialStatus {},
    InitCredential {},
    Configure {
        policy: InitialPolicy,
    },
    GetPolicy {},
    UpdatePolicy {
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
        policy: PolicyPatch,
    },
    PreviewPackSwitch {
        id: String,
        packs: Vec<String>,
        #[serde(rename = "authorizeGeoaiDev", default)]
        grant: bool,
    },
    SwitchPacks {
        id: String,
        packs: Vec<String>,
        #[serde(rename = "authorizeGeoaiDev", default)]
        grant: bool,
    },
    OperationStatus {
        #[serde(rename = "operationId")]
        operation_id: String,
    },
    Probe {
        model: String,
        #[serde(default)]
        live: bool,
    },
    GisDoctor {
        mode: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        engine: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        packs: Option<Vec<String>>,
    },
    Create {
        id: String,
        mode: String,
        engine: String,
        packs: Vec<String>,
    },
    Update {
        id: String,
        mode: String,
        engine: String,
        packs: Vec<String>,
    },
    Select {
        id: String,
    },
    Delete {
        id: String,
    },
    Stop {
        id: String,
    },
    Verify {
        id: String,
        #[serde(rename = "authorizeGeoaiDev")]
        grant: bool,
    },
    Start {
        id: String,
        #[serde(rename = "authorizeGeoaiDev")]
        grant: bool,
    },
}

/// Only the native host consumes a workbench launch grant.
pub enum Reply {
    Data(Value),
    Open { id: String, grant: WorkbenchGrant },
    Reload {
        id: String,
        grant: WorkbenchGrant,
        status: Value,
    },
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Envelope {
    Success { result: Value },
    Failure { error: String },
}

impl Core {
    /// Dispatch one private-pipe request. Pack switches return as soon as core reserves the operation.
    /// Retain release paths within this process and return only the current candidate IDs.
    /// A terminal switch poll can also return a separate grant for native workbench reload.
    pub fn call(&mut self, request: Request) -> Result<Reply, String> {
        match &request {
            Request::List {} => {
                let result = match self.exchange(json!({"action":"list"})) {
                    Ok(result) => result,
                    Err(error) => {
                        self.candidates.clear();
                        return Err(error);
                    }
                };
                return Ok(Reply::Data(self.candidates.project(result)?));
            }
            Request::Configure { policy } => {
                let (directory, digest) = self
                    .candidates
                    .resolve(&policy.candidate_id)
                    .ok_or("RELEASE_CANDIDATE_UNAVAILABLE")?;
                let result = self.exchange(json!({"action":"configure", "policy":{
                    "directory":directory, "digest":digest,
                    "rates":policy.rates, "budgetCap":policy.budget_cap
                }}))?;
                self.candidates.clear();
                return Ok(Reply::Data(project_fields(result, &["configured"])?));
            }
            Request::InitCredential {} => return Err("NATIVE_CREDENTIAL_PROMPT_REQUIRED".into()),
            Request::CredentialStatus {} => {
                let result = self
                    .exchange(json!({"action":"credential-status"}))
                    .map_err(|_| CREDENTIAL)?;
                return Ok(Reply::Data(credential_report(result)?));
            }
            Request::Create { packs, .. } | Request::Update { packs, .. } => {
                check_packs(packs, None)?;
            }
            Request::OperationStatus { operation_id } if !is_operation_id(operation_id) => {
                return Err("INVALID_OPERATION_ID".into());
            }
            Request::Verify { id, grant } | Request::Start { id, grant } => {
                let list = self.exchange(json!({"action":"status"}))?;
                let row = list["instances"]
                    .as_array()
                    .ok_or(IPC)?
                    .iter()
                    .find(|item| item["id"] == id.as_str())
                    .ok_or("INVALID_INSTANCE")?;
                let packs: Vec<String> =
                    serde_json::from_value(row["packs"].clone()).map_err(|_| IPC)?;
                check_packs(&packs, Some(*grant))?;
            }
            _ => {}
        }
        let result = self.exchange(serde_json::to_value(&request).map_err(|_| IPC)?)?;
        match request {
            Request::Status {} => Ok(Reply::Data(project_fields(result, STATUS_FIELDS)?)),
            Request::GetPolicy {} | Request::UpdatePolicy { .. } => {
                Ok(Reply::Data(policy_report(result)?))
            }
            Request::PreviewPackSwitch { .. } => Ok(Reply::Data(project_fields(
                result,
                &[
                    "allowed",
                    "mutualExclusions",
                    "warnings",
                    "addedPacks",
                    "removedPacks",
                    "addedTools",
                    "removedTools",
                    "addedDeferredTools",
                    "removedDeferredTools",
                    "runtimeRequirements",
                    "previousDeploymentDigest",
                    "targetDeploymentDigest",
                ],
            )?)),
            Request::SwitchPacks { .. } => Ok(Reply::Data(operation_report(result, None)?)),
            Request::OperationStatus { operation_id } => {
                let status = operation_report(result, Some(&operation_id))?;
                if !matches!(status["state"].as_str(), Some("completed" | "rolled-back")) {
                    return Ok(Reply::Data(status));
                }
                let reload = self.exchange(json!({
                    "action":"take-workbench-reload", "operationId":operation_id
                }))?;
                if reload.is_null() {
                    return Ok(Reply::Data(status));
                }
                let (id, grant) = workbench(&reload).ok_or("INVALID_WORKBENCH")?;
                Ok(Reply::Reload {
                    id: id.into(),
                    grant,
                    status,
                })
            }
            Request::Start { id, .. } => match workbench(&result) {
                Some((reported_id, grant)) if reported_id == id => Ok(Reply::Open { id, grant }),
                _ => {
                    self.exchange(json!({"action":"stop", "id":id}))?;
                    Err("INVALID_WORKBENCH".into())
                }
            },
            Request::Verify { .. } => {
                let digest = result["digest"]
                    .as_str()
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or(IPC)?;
                Ok(Reply::Data(json!({"digest":digest})))
            }
            _ => Ok(Reply::Data(result)),
        }
    }
}

fn check_packs(packs: &[String], grant: Option<bool>) -> Result<(), String> {
    let dev = packs.iter().any(|id| id == DEV);
    if (dev && packs.iter().any(|id| id == ALL)) || grant.is_some_and(|flag| flag != dev) {
        return Err("DEVELOPER_GRANT_REQUIRED".into());
    }
    Ok(())
}
