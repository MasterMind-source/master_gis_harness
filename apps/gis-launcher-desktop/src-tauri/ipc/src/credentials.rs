use super::{Core, IPC};
use serde_json::{json, Value};
use std::io::Write;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::{
    env,
    io::Read,
    process::{Command, Stdio},
};

pub(super) const CREDENTIAL: &str = "CHECK_NATIVE_CREDENTIAL";
const MAX_KEY_BYTES: usize = 4096;

/// Owned native input. The bytes are cleared on every return path.
pub struct CredentialInput(Vec<u8>);

impl CredentialInput {
    /// Take ownership of bytes read from a trusted native input source.
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self, String> {
        let secret = Self(bytes);
        if secret.0.is_empty()
            || secret.0.len() > MAX_KEY_BYTES
            || !secret.0.iter().all(|byte| (b'!'..=b'~').contains(byte))
        {
            return Err("INVALID_CREDENTIAL_INPUT".into());
        }
        Ok(secret)
    }

    /// Read a masked native prompt. The input goes directly to the launcher pipe.
    pub fn prompt() -> Result<Self, String> {
        native_credential_prompt()
    }
}

impl Drop for CredentialInput {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

impl Core {
    /// Pass a key collected by the native prompt to core, clearing the input and frame before waiting.
    pub fn initialize_credential(&mut self, secret: CredentialInput) -> Result<Value, String> {
        let prefix = b"{\"action\":\"init-credential\",\"key\":";
        // Each printable ASCII byte uses at most two bytes in a JSON string.
        let mut line = CredentialInput(Vec::with_capacity(prefix.len() + 2 * secret.0.len() + 4));
        line.0.extend_from_slice(prefix);
        let key = std::str::from_utf8(&secret.0).map_err(|_| CREDENTIAL)?;
        serde_json::to_writer(&mut line.0, key).map_err(|_| CREDENTIAL)?;
        line.0.extend_from_slice(b"}\n");
        drop(secret);
        let sent = self.input.as_mut().ok_or(IPC)?.write_all(&line.0);
        drop(line);
        credential_report(self.receive(sent).map_err(|_| CREDENTIAL)?)
    }
}

pub(super) fn credential_report(result: Value) -> Result<Value, String> {
    let backend = match &result["backend"] {
        Value::Null => None,
        Value::String(value)
            if matches!(
                value.as_str(),
                "secret-service" | "keychain" | "credential-manager"
            ) =>
        {
            Some(value.as_str())
        }
        _ => return Err(CREDENTIAL.into()),
    };
    let status = result["status"].as_str().ok_or(CREDENTIAL)?;
    // Only core's fixed guidance may cross the renderer boundary.
    let guidance = match status {
        "configured" => None,
        "missing" => Some("Enter the DeepSeek API key using the native launcher setup."),
        "invalid-input" => Some("Enter an API key within the native store’s size limit using printable ASCII without spaces."),
        "verification-failed" => Some("The key could not be verified. Review the entry in the OS credential store, then run setup again."),
        "backend-unavailable" => Some(match backend {
            Some("secret-service") => "Install libsecret tools and start and unlock Secret Service in your desktop session.",
            Some("keychain") => "Unlock your macOS login Keychain, allow launcher access, and check the trusted launcher Python.",
            Some("credential-manager") => "Sign in to Windows interactively and check Credential Manager and the trusted launcher Python.",
            _ => "Use a supported Linux, macOS, or Windows host.",
        }),
        _ => return Err(CREDENTIAL.into()),
    };
    Ok(json!({"status":status,"backend":backend,"remediation":guidance}))
}

fn wipe<T: Copy + Default>(buffer: &mut [T]) {
    for item in buffer {
        // The allocation may be freed immediately after this loop.
        unsafe { std::ptr::write_volatile(item, T::default()) };
    }
}

#[cfg(any(test, target_os = "linux"))]
const ZENITY_TITLE_ARG: &str = "--title=master_gis";

#[cfg(any(test, target_os = "macos"))]
const PASSWORD_DIALOG_SCRIPT: &str = r#"try
            return text returned of (display dialog "DeepSeek API key" default answer "" with hidden answer with title "master_gis")
        on error number -128
            return ""
        end try"#;

#[cfg(any(test, windows))]
const CREDUI_CAPTION: &str = "master_gis";
#[cfg(any(test, windows))]
const CREDUI_TARGET: &str = "master_gis (DeepSeek)";

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    const PROMPT: &str = "CHECK_NATIVE_CREDENTIAL_PROMPT";
    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = Command::new("/usr/bin/zenity");
        command.args([
            "--entry",
            "--hide-text",
            ZENITY_TITLE_ARG,
            "--text=DeepSeek API key",
        ]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/osascript");
        command.args(["-e", PASSWORD_DIALOG_SCRIPT]);
        command
    };
    command.env_clear();
    for name in [
        "HOME",
        "LANG",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
    ] {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| PROMPT)?;
    let limit = MAX_KEY_BYTES + 2;
    let mut secret = CredentialInput(Vec::with_capacity(limit + 1));
    let read = child
        .stdout
        .take()
        .expect("piped prompt output")
        .take(limit as u64)
        .read_to_end(&mut secret.0);
    let status = child.wait().map_err(|_| PROMPT)?;
    read.map_err(|_| PROMPT)?;
    #[cfg(target_os = "linux")]
    if status.code() == Some(1) {
        return Err("CREDENTIAL_PROMPT_CANCELLED".into());
    }
    if !status.success() {
        return Err(PROMPT.into());
    }
    if secret.0.last() == Some(&b'\n') {
        secret.0.pop();
    }
    if secret.0.is_empty() {
        return Err("CREDENTIAL_PROMPT_CANCELLED".into());
    }
    CredentialInput::from_bytes(std::mem::take(&mut secret.0))
}

#[cfg(windows)]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    use std::{ffi::c_void, mem::size_of, ptr};

    #[repr(C)]
    struct PromptInfo {
        size: u32,
        parent: *mut c_void,
        message: *const u16,
        caption: *const u16,
        banner: *mut c_void,
    }

    #[link(name = "credui")]
    extern "system" {
        fn CredUIPromptForCredentialsW(
            info: *const PromptInfo,
            target: *const u16,
            context: *const c_void,
            error: u32,
            username: *mut u16,
            username_len: u32,
            password: *mut u16,
            password_len: u32,
            save: *mut i32,
            flags: u32,
        ) -> u32;
    }

    const DO_NOT_PERSIST: u32 = 0x2;
    const ALWAYS_SHOW_UI: u32 = 0x80;
    const GENERIC_CREDENTIALS: u32 = 0x40000;
    const KEEP_USERNAME: u32 = 0x100000;
    let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let (caption, message, target) = (
        wide(CREDUI_CAPTION),
        wide("Enter your DeepSeek API key."),
        wide(CREDUI_TARGET),
    );
    let info = PromptInfo {
        size: size_of::<PromptInfo>() as u32,
        parent: ptr::null_mut(),
        message: message.as_ptr(),
        caption: caption.as_ptr(),
        banner: ptr::null_mut(),
    };
    let mut username = wide("DeepSeek");
    username.resize(514, 0);
    let mut password = [0u16; 257];
    let mut save = 0;
    // CredUI receives writable buffers and owns neither allocation.
    let result = unsafe {
        CredUIPromptForCredentialsW(
            &info,
            target.as_ptr(),
            ptr::null(),
            0,
            username.as_mut_ptr(),
            username.len() as u32,
            password.as_mut_ptr(),
            password.len() as u32,
            &mut save,
            DO_NOT_PERSIST | ALWAYS_SHOW_UI | GENERIC_CREDENTIALS | KEEP_USERNAME,
        )
    };
    let mut secret = CredentialInput(Vec::with_capacity(password.len()));
    if result == 0 {
        for unit in password.iter().copied().take_while(|unit| *unit != 0) {
            secret.0.push(u8::try_from(unit).unwrap_or(0));
        }
    }
    wipe(&mut password);
    match result {
        0 => CredentialInput::from_bytes(std::mem::take(&mut secret.0)),
        1223 => Err("CREDENTIAL_PROMPT_CANCELLED".into()),
        _ => Err("CHECK_NATIVE_CREDENTIAL_PROMPT".into()),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    Err("CHECK_NATIVE_CREDENTIAL_PROMPT".into())
}

#[cfg(test)]
mod tests {
    use super::{CREDUI_CAPTION, CREDUI_TARGET, PASSWORD_DIALOG_SCRIPT, ZENITY_TITLE_ARG};

    #[test]
    fn native_password_dialogs_use_master_gis_brand() {
        assert_eq!(ZENITY_TITLE_ARG, "--title=master_gis");
        assert!(PASSWORD_DIALOG_SCRIPT.contains(r#"with title "master_gis")"#));
        assert_eq!(CREDUI_CAPTION, "master_gis");
        assert_eq!(CREDUI_TARGET, "master_gis (DeepSeek)");
    }
}
