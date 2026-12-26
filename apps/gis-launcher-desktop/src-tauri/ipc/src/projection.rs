use super::{trust::is_digest, IPC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) const STATUS_FIELDS: &[&str] = &["selected", "instances", "running", "cleanupFailed", "usage"];

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ModelRate {
    context: u64,
    input: u64,
    output: u64,
}

pub(super) fn project_fields(mut value: Value, fields: &[&str]) -> Result<Value, String> {
    value
        .as_object_mut()
        .ok_or(IPC)?
        .retain(|key, _| fields.contains(&key.as_str()));
    Ok(value)
}

pub(super) fn policy_report(result: Value) -> Result<Value, String> {
    let revision = result["revision"]
        .as_str()
        .filter(|value| is_digest(value))
        .ok_or(IPC)?;
    let mut policy = project_fields(
        result["policy"].clone(),
        &[
            "probeTimeoutMs",
            "startupTimeoutMs",
            "concurrency",
            "minBytes",
            "rates",
            "budgetCap",
        ],
    )?;
    let rates: BTreeMap<String, ModelRate> =
        serde_json::from_value(policy["rates"].take()).map_err(|_| IPC)?;
    if rates.keys().any(|model| {
        !(1..=80).contains(&model.len())
            || !model
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-".contains(&b))
    }) {
        return Err(IPC.into());
    }
    policy["rates"] = json!(rates);
    let mut report = json!({"revision":revision,"policy":policy});
    if result["effectScope"] == "launcher-restart" {
        report["effectScope"] = json!("launcher-restart");
    }
    Ok(report)
}

pub(super) fn is_operation_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && b"89ab".contains(&bytes[19])
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        })
}

pub(super) fn operation_report(result: Value, expected: Option<&str>) -> Result<Value, String> {
    let id = result["operationId"]
        .as_str()
        .filter(|id| is_operation_id(id))
        .filter(|id| expected.is_none_or(|requested| requested == *id))
        .ok_or(IPC)?;
    let state = result["state"].as_str().ok_or(IPC)?;
    if !matches!(
        state,
        "pending"
            | "freezing"
            | "stopping"
            | "switching"
            | "starting"
            | "completed"
            | "rejected-busy"
            | "rolled-back"
            | "manual-recovery-required"
    ) || (expected.is_none() && state != "pending")
    {
        return Err(IPC.into());
    }
    let mut report = json!({"operationId":id,"state":state});
    if let Some(
        reason @ ("HOST_BUSY"
        | "FREEZE_UNCONFIRMED"
        | "CHECK_PREVIOUS_CLEANUP"
        | "CHECK_TARGET_CLEANUP"
        | "CHECK_ROLLBACK_CLEANUP"
        | "DEVELOPER_GRANT_REQUIRED"
        | "TARGET_START_FAILED"
        | "ROLLBACK_FAILED"
        | "CHECK_SWITCH_JOURNAL"
        | "CHECK_INSTANCE_CONFIG"
        | "SWITCH_INTERRUPTED"),
    ) = result["reason"].as_str()
    {
        if expected.is_some() {
            report["reason"] = json!(reason);
        }
    }
    Ok(report)
}
