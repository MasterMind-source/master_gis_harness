use super::{projection::STATUS_FIELDS, trust::is_digest, IPC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{hash_map::RandomState, BTreeMap},
    hash::BuildHasher,
    path::Path,
};

const MAX_CANDIDATES: usize = 256;

#[derive(Deserialize, PartialEq)]
struct ReleaseCandidate {
    directory: String,
    digest: String,
    version: Option<String>,
    source: ReleaseSource,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum ReleaseSource {
    Directory,
    Environment,
    Resources,
    Sibling,
    SystemData,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PackOption {
    id: String,
    kind: PackKind,
    requires_separate_authorization: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PackKind {
    Core,
    Extension,
    Flagship,
    Scenario,
    Alias,
}

#[derive(Default)]
pub(super) struct Candidates {
    active: BTreeMap<String, ReleaseCandidate>,
    ids: RandomState,
    sequence: u64,
}

impl Candidates {
    pub(super) fn clear(&mut self) {
        self.active.clear();
    }

    pub(super) fn resolve(&self, id: &str) -> Option<(&str, &str)> {
        let release = self.active.get(id)?;
        Some((&release.directory, &release.digest))
    }

    pub(super) fn project(&mut self, mut result: Value) -> Result<Value, String> {
        let previous = std::mem::take(&mut self.active);
        let fields = result.as_object_mut().ok_or(IPC)?;
        let rows = fields
            .remove("releaseCandidates")
            .unwrap_or_else(|| json!([]));
        let rows = rows
            .as_array()
            .filter(|rows| rows.len() <= MAX_CANDIDATES)
            .ok_or(IPC)?;
        let mut active = BTreeMap::new();
        let mut releases = Vec::with_capacity(rows.len());
        for row in rows {
            let release: ReleaseCandidate = serde_json::from_value(row.clone()).map_err(|_| IPC)?;
            if !is_digest(&release.digest)
                || !Path::new(&release.directory).is_absolute()
                || release.version.as_ref().is_some_and(|label| {
                    label.len() > 80
                        || !label.as_bytes().first().is_some_and(u8::is_ascii_digit)
                        || !label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
                })
            {
                return Err(IPC.into());
            }
            let id = match previous.iter().find(|(_, existing)| **existing == release) {
                Some((id, _)) => id.clone(),
                None => {
                    self.sequence = self.sequence.checked_add(1).ok_or(IPC)?;
                    format!(
                        "release-{:016x}-{:x}",
                        self.ids.hash_one(self.sequence),
                        self.sequence
                    )
                }
            };
            releases.push(json!({
                "candidateId": id, "digest": release.digest,
                "version": release.version, "source": release.source
            }));
            active.insert(id, release);
        }
        let options: Vec<PackOption> =
            serde_json::from_value(fields.remove("packOptions").unwrap_or_else(|| json!([])))
                .map_err(|_| IPC)?;
        if options.iter().any(|option| !is_pack_id(&option.id)) {
            return Err(IPC.into());
        }
        fields.retain(|key, _| STATUS_FIELDS.contains(&key.as_str()));
        fields.insert("releaseCandidates".into(), json!(releases));
        fields.insert("packOptions".into(), json!(options));
        self.active = active;
        Ok(result)
    }
}

fn is_pack_id(id: &str) -> bool {
    id.strip_prefix("gis-pack-").is_some_and(|suffix| {
        (1..=80).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}
