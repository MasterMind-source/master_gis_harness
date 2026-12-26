use super::trust::{file_sha256, is_digest, sha256, Locations};
use serde::Deserialize;
use std::{
    collections::{btree_map::Entry, BTreeMap},
    env, ffi::OsString, fs,
    path::{Component, Path, PathBuf},
    process::Command,
};

const PYTHON: &str = "CHECK_LAUNCHER_PYTHON";
const PYTHON_OVERRIDES: &[&str] = &[
    "GIS_HOST_PYTHON",
    "GIS_LAUNCHER_PYTHON",
    "GIS_LAUNCHER_PYTHON_SHA256",
    "PYTHONHOME",
    "PYTHONPATH",
    "PYTHONPLATLIBDIR",
    "PYTHONUSERBASE",
    "PYTHONSTARTUP",
    "PYTHONEXECUTABLE",
    "PYTHONPYCACHEPREFIX",
    "__PYVENV_LAUNCHER__",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PythonRuntime {
    format: String,
    platform: String,
    arch: String,
    version: String,
    interpreter: String,
    sha256: String,
    file_count: usize,
    #[serde(deserialize_with = "python_inventory")]
    files: BTreeMap<String, String>,
}

fn python_inventory<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    struct Inventory;
    impl<'de> serde::de::Visitor<'de> for Inventory {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a Python runtime file inventory")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(
            self,
            mut input: M,
        ) -> Result<Self::Value, M::Error> {
            let mut files = BTreeMap::new();
            while let Some((name, digest)) = input.next_entry()? {
                match files.entry(name) {
                    Entry::Vacant(slot) => {
                        slot.insert(digest);
                    }
                    Entry::Occupied(_) => {
                        return Err(serde::de::Error::custom("duplicate Python runtime file"));
                    }
                }
            }
            Ok(files)
        }
    }
    input.deserialize_map(Inventory)
}

#[derive(Debug)]
pub(super) struct BundledPython {
    interpreter: PathBuf,
    sha256: String,
}

fn python_metadata(path: &Path) -> Result<fs::Metadata, String> {
    let info = fs::symlink_metadata(path).map_err(|_| PYTHON)?;
    if !(info.is_dir() || info.is_file()) {
        return Err(PYTHON.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PYTHON.into());
        }
    }
    Ok(info)
}

// launcher-core accepts canonical drive-letter paths on Windows. Rust canonicalize
// returns verbatim paths there, so remove that prefix only for local drive paths.
#[cfg(windows)]
fn python_drive_path(path: PathBuf) -> Result<PathBuf, String> {
    use std::path::Prefix;

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(PYTHON.into());
    };
    match prefix.kind() {
        Prefix::Disk(_) => Ok(path),
        Prefix::VerbatimDisk(drive) if components.next() == Some(Component::RootDir) => {
            Ok(PathBuf::from(format!("{}:\\", char::from(drive))).join(components.as_path()))
        }
        _ => Err(PYTHON.into()),
    }
}

fn canonical_python_path(path: &Path) -> Result<(), String> {
    let canonical = path.canonicalize().map_err(|_| PYTHON)?;
    #[cfg(windows)]
    let canonical = python_drive_path(canonical)?;
    if path.as_os_str() != canonical.as_os_str() {
        return Err(PYTHON.into());
    }
    Ok(())
}

fn python_base(sibling: &Path, platform: &str) -> Result<PathBuf, String> {
    let sibling = sibling.to_path_buf();
    #[cfg(windows)]
    let sibling = python_drive_path(sibling)?;
    if !sibling.is_absolute() || sibling.components().any(|part| part == Component::ParentDir) {
        return Err(PYTHON.into());
    }
    let ancestors: Vec<_> = sibling
        .ancestors()
        .filter(|path| path.is_absolute())
        .collect();
    for path in ancestors.into_iter().rev() {
        if !python_metadata(path)?.is_dir() {
            return Err(PYTHON.into());
        }
    }
    canonical_python_path(&sibling)?;
    if platform == "darwin" && sibling.ends_with("Contents/MacOS") {
        return Ok(sibling.parent().ok_or(PYTHON)?.join("Resources"));
    }
    Ok(sibling)
}

fn supported_python_version(version: &str) -> bool {
    let Some((minor, patch)) = version.strip_prefix("3.").and_then(|rest| rest.split_once('.')) else {
        return false;
    };
    minor.len() == 2
        && minor.bytes().all(|b| b.is_ascii_digit())
        && minor >= "13"
        && !patch.is_empty()
        && patch.bytes().all(|b| b.is_ascii_digit())
        && (patch == "0" || !patch.starts_with('0'))
}

fn verify_python_files(root: &Path, files: &mut BTreeMap<String, String>) -> Result<(), String> {
    let mut directories = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = directories.pop() {
        for item in fs::read_dir(dir).map_err(|_| PYTHON)? {
            let item = item.map_err(|_| PYTHON)?;
            let name = item.file_name().into_string().map_err(|_| PYTHON)?;
            if name.ends_with(['.', ' '])
                || name.bytes().any(|b| b < 0x20 || b"\\/:<>\"|?*".contains(&b))
            {
                return Err(PYTHON.into());
            }
            let key = format!("{prefix}{name}");
            let path = item.path();
            if python_metadata(&path)?.is_dir() {
                directories.push((path, format!("{key}/")));
            } else {
                let expected = files.remove(&key).ok_or(PYTHON)?;
                if file_sha256(&path).map_err(|_| PYTHON)? != expected {
                    return Err(PYTHON.into());
                }
            }
        }
    }
    if !files.is_empty() {
        return Err(PYTHON.into());
    }
    Ok(())
}

fn verify_bundled_python(
    sibling: &Path,
    pin: &str,
    platform: &str,
    arch: &str,
) -> Result<BundledPython, String> {
    if !is_digest(pin) {
        return Err(PYTHON.into());
    }
    let base = python_base(sibling, platform)?;
    let root = base.join("python");
    let manifest = base.join("python-runtime.json");
    if !python_metadata(&base)?.is_dir()
        || !python_metadata(&root)?.is_dir()
        || !python_metadata(&manifest)?.is_file()
    {
        return Err(PYTHON.into());
    }
    canonical_python_path(&root)?;
    canonical_python_path(&manifest)?;
    let bytes = fs::read(manifest).map_err(|_| PYTHON)?;
    if sha256(&bytes) != pin {
        return Err(PYTHON.into());
    }
    let mut runtime: PythonRuntime = serde_json::from_slice(&bytes).map_err(|_| PYTHON)?;
    if runtime.format != "gis-python-runtime.v1"
        || runtime.platform != platform
        || runtime.arch != arch
        || !supported_python_version(&runtime.version)
        || runtime.file_count != runtime.files.len()
        || runtime.files.get(&runtime.interpreter) != Some(&runtime.sha256)
    {
        return Err(PYTHON.into());
    }
    verify_python_files(&root, &mut runtime.files)?;

    // The inventory matched native directory entries, including the interpreter.
    let mut interpreter = root;
    interpreter.extend(runtime.interpreter.split('/'));
    canonical_python_path(&interpreter)?;
    let info = python_metadata(&interpreter)?;
    if !info.is_file() {
        return Err(PYTHON.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.mode() & 0o111 == 0 || info.mode() & 0o6022 != 0 {
            return Err(PYTHON.into());
        }
    }
    if platform == "win32"
        && !interpreter
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err(PYTHON.into());
    }
    Ok(BundledPython {
        interpreter,
        sha256: runtime.sha256,
    })
}

pub(super) fn discover_python(locations: &Locations) -> Result<BundledPython, String> {
    let pin = option_env!("GIS_LAUNCHER_PYTHON_MANIFEST_SHA256").ok_or(PYTHON)?;
    let platform = match env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "win32",
        _ => return Err(PYTHON.into()),
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return Err(PYTHON.into()),
    };
    verify_bundled_python(
        locations.sibling.as_deref().ok_or(PYTHON)?,
        pin,
        platform,
        arch,
    )
}

fn bind_python(command: &mut Command, interpreter: &Path, digest: &str) {
    command.env("GIS_HOST_PYTHON", interpreter);
    command.env("GIS_LAUNCHER_PYTHON", interpreter);
    command.env("GIS_LAUNCHER_PYTHON_SHA256", digest);
}

pub(super) fn prepare_host_environment(
    command: &mut Command,
    python: &BundledPython,
    is_set: impl Fn(&str) -> bool,
) -> Result<(), String> {
    if PYTHON_OVERRIDES.iter().any(|key| is_set(key)) {
        return Err(PYTHON.into());
    }
    command.env_clear();
    bind_python(command, &python.interpreter, &python.sha256);
    Ok(())
}

pub(super) fn prepare_test_environment(
    command: &mut Command,
    path: Option<OsString>,
    pin: Option<OsString>,
) -> Result<(), String> {
    command.env_clear();
    if path.is_none() && pin.is_none() {
        return Ok(());
    }
    let interpreter = PathBuf::from(path.ok_or(PYTHON)?);
    let digest = pin.ok_or(PYTHON)?.into_string().map_err(|_| PYTHON)?;
    canonical_python_path(&interpreter)?;
    if !is_digest(&digest)
        || !python_metadata(&interpreter)?.is_file()
        || file_sha256(&interpreter).map_err(|_| PYTHON)? != digest
    {
        return Err(PYTHON.into());
    }
    bind_python(command, &interpreter, &digest);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    struct PythonFixture {
        scratch: tempfile::TempDir,
        binaries: PathBuf,
        root: PathBuf,
        interpreter: PathBuf,
        library: PathBuf,
        manifest: PathBuf,
        spec: Value,
    }

    impl PythonFixture {
        fn new(platform: &str) -> Self {
            let scratch = tempfile::tempdir().unwrap();
            let deployment = scratch.path().canonicalize().unwrap().join("deployment");
            let (binaries, base) = if platform == "darwin" {
                let contents = deployment.join("GIS-Launcher.app").join("Contents");
                (contents.join("MacOS"), contents.join("Resources"))
            } else {
                (deployment.clone(), deployment)
            };
            fs::create_dir_all(&binaries).unwrap();
            let root = base.join("python");
            let entry = if platform == "win32" {
                "bin/python.exe"
            } else {
                "bin/python3.13"
            };
            let mut interpreter = root.clone();
            interpreter.extend(entry.split('/'));
            let library = root.join("lib").join("module.py");
            for (path, content) in [(&interpreter, "interpreter bytes"), (&library, "module bytes")] {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, content).unwrap();
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&interpreter, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let sha = sha256(b"interpreter bytes");
            let spec = json!({
                "format": "gis-python-runtime.v1", "platform": platform, "arch": "x64",
                "version": "3.13.2", "interpreter": entry, "sha256": sha, "fileCount": 2,
                "files": { (entry): sha, "lib/module.py": sha256(b"module bytes") }
            });
            let manifest = base.join("python-runtime.json");
            Self {
                scratch,
                binaries,
                root,
                interpreter,
                library,
                manifest,
                spec,
            }
        }

        fn write_manifest(&self) -> String {
            let bytes = format!("{}\n", self.spec);
            fs::write(&self.manifest, &bytes).unwrap();
            sha256(bytes.as_bytes())
        }

        fn verify(&self, pin: &str) -> Result<BundledPython, String> {
            verify_bundled_python(
                &self.binaries,
                pin,
                self.spec["platform"].as_str().unwrap(),
                "x64",
            )
        }
    }

    #[test]
    fn verifies_python_in_distribution_layouts() {
        for platform in ["linux", "darwin", "win32"] {
            let fixture = PythonFixture::new(platform);
            let python = fixture.verify(&fixture.write_manifest()).unwrap();
            let expected = fixture.interpreter.canonicalize().unwrap();
            #[cfg(windows)]
            let expected = python_drive_path(expected).unwrap();
            assert_eq!(python.interpreter, expected);
            assert_eq!(python.sha256, sha256(b"interpreter bytes"));
        }
    }

    #[test]
    fn requires_a_manifest_and_its_exact_byte_pin() {
        let fixture = PythonFixture::new("linux");
        assert_eq!(fixture.verify(&"ab".repeat(32)).unwrap_err(), PYTHON);
        let pin = fixture.write_manifest();
        assert_eq!(fixture.verify("").unwrap_err(), PYTHON);
        assert_eq!(fixture.verify(&"ab".repeat(32)).unwrap_err(), PYTHON);
        fs::write(&fixture.manifest, format!("{}", fixture.spec)).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
    }

    #[test]
    fn rejects_a_noncanonical_runtime_location() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        let sibling = fixture.binaries.join("../deployment");
        assert_eq!(
            verify_bundled_python(&sibling, &pin, "linux", "x64").unwrap_err(),
            PYTHON
        );
    }

    #[test]
    fn rejects_python_target_mismatches() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        for (platform, arch) in [("win32", "x64"), ("linux", "arm64")] {
            assert_eq!(
                verify_bundled_python(&fixture.binaries, &pin, platform, arch).unwrap_err(),
                PYTHON
            );
        }
    }

    #[test]
    fn rejects_interpreter_and_library_tampering() {
        for tamper_interpreter in [true, false] {
            let fixture = PythonFixture::new("linux");
            let pin = fixture.write_manifest();
            let target = if tamper_interpreter {
                &fixture.interpreter
            } else {
                &fixture.library
            };
            fs::write(target, b"changed bytes").unwrap();
            assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        }
    }

    #[test]
    fn rejects_extra_or_missing_files() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        let extra = fixture.root.join("lib/extra.py");
        fs::write(&extra, b"extra").unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        fs::remove_file(extra).unwrap();
        fs::remove_file(&fixture.library).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        fs::write(&fixture.library, b"module bytes").unwrap();
        fs::remove_file(&fixture.interpreter).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
    }

    #[test]
    fn rejects_invalid_pinned_manifest_inventory() {
        for (field, value) in [
            ("format", json!("gis-python-runtime.v2")),
            ("version", json!("3.12.9")),
            ("fileCount", json!(3)),
            ("interpreter", json!("bin/../bin/python3.13")),
            ("sha256", json!("ab".repeat(32))),
        ] {
            let mut fixture = PythonFixture::new("linux");
            fixture.spec[field] = value;
            assert_eq!(fixture.verify(&fixture.write_manifest()).unwrap_err(), PYTHON, "{field}");
        }
        let mut fixture = PythonFixture::new("linux");
        fixture.spec["files"]["lib/../lib/module.py"] =
            fixture.spec["files"].as_object_mut().unwrap().remove("lib/module.py").unwrap();
        assert_eq!(fixture.verify(&fixture.write_manifest()).unwrap_err(), PYTHON);

        let fixture = PythonFixture::new("linux");
        let spec = fixture.spec.to_string();
        let entry = format!("\"lib/module.py\":{}", fixture.spec["files"]["lib/module.py"]);
        let duplicate = spec.replace(&entry, &format!("{entry},{entry}"));
        assert_ne!(spec, duplicate);
        fs::write(&fixture.manifest, &duplicate).unwrap();
        assert_eq!(fixture.verify(&sha256(duplicate.as_bytes())).unwrap_err(), PYTHON);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_even_when_target_bytes_match() {
        use std::os::unix::fs::symlink;

        for entry in ["ancestor", "root", "manifest", "directory", "interpreter", "library"] {
            let fixture = PythonFixture::new("linux");
            let pin = fixture.write_manifest();
            let link = match entry {
                "ancestor" => fixture.binaries.clone(),
                "root" => fixture.root.clone(),
                "manifest" => fixture.manifest.clone(),
                "directory" => fixture.library.parent().unwrap().to_path_buf(),
                "interpreter" => fixture.interpreter.clone(),
                "library" => fixture.library.clone(),
                _ => unreachable!(),
            };
            let target = fixture.scratch.path().join("moved");
            fs::rename(&link, &target).unwrap();
            symlink(target, link).unwrap();
            assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON, "{entry}");
        }
    }

    #[test]
    fn sets_verified_python_after_clearing_command_environment() {
        let fixture = PythonFixture::new("linux");
        let python = fixture.verify(&fixture.write_manifest()).unwrap();
        let mut command = Command::new("fixture");
        command.env("GIS_HOST_PYTHON", "external");
        command.env("PYTHONPATH", "external");
        command.env("PYTHONHOME", "external");
        command.env("UNRELATED_VARIABLE", "external");
        prepare_host_environment(&mut command, &python, |_| false).unwrap();
        let variables: BTreeMap<_, _> = command.get_envs().collect();
        assert_eq!(
            variables,
            BTreeMap::from([
                ("GIS_HOST_PYTHON".as_ref(), Some(python.interpreter.as_os_str())),
                ("GIS_LAUNCHER_PYTHON".as_ref(), Some(python.interpreter.as_os_str())),
                ("GIS_LAUNCHER_PYTHON_SHA256".as_ref(), Some(python.sha256.as_ref())),
            ])
        );
    }

    #[test]
    fn dev_test_forwards_only_a_verified_interpreter_pair() {
        let fixture = PythonFixture::new("win32");
        let python = fixture.verify(&fixture.write_manifest()).unwrap();
        let path = Some(python.interpreter.clone().into_os_string());
        let pin = Some(OsString::from(&python.sha256));
        let mut command = Command::new("fixture");
        command.env("PYTHONPATH", "external");
        prepare_test_environment(&mut command, path.clone(), pin.clone()).unwrap();
        let mut expected = Command::new("fixture");
        prepare_host_environment(&mut expected, &python, |_| false).unwrap();
        assert!(command.get_envs().eq(expected.get_envs()));

        prepare_test_environment(&mut command, None, None).unwrap();
        assert_eq!(command.get_envs().count(), 0);
        for (path, pin) in [
            (None, pin),
            (path.clone(), None),
            (path, Some("ab".repeat(32).into())),
        ] {
            assert_eq!(prepare_test_environment(&mut command, path, pin).unwrap_err(), PYTHON);
            assert_eq!(command.get_envs().count(), 0);
        }
    }

    #[test]
    fn rejects_ambient_python_overrides() {
        let fixture = PythonFixture::new("linux");
        let python = fixture.verify(&fixture.write_manifest()).unwrap();
        for key in PYTHON_OVERRIDES {
            let mut command = Command::new("fixture");
            let result = prepare_host_environment(&mut command, &python, |name| name == *key);
            assert_eq!(result.unwrap_err(), PYTHON, "{key}");
            assert_eq!(command.get_envs().count(), 0);
        }
    }
}
