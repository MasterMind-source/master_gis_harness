use serde_json::Value;
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::{Duration, Instant},
};

/// Validated loopback address and launch token received on the private launcher pipe.
pub struct WorkbenchGrant {
    port: u16,
    token: String,
}

impl WorkbenchGrant {
    /// Exchange the launch token for the browser's session cookie before loading any page.
    /// The returned URL has no credential and the cookie header is for the native cookie store.
    pub fn authorize(self) -> Result<(String, String), String> {
        const INVALID: &str = "INVALID_WORKBENCH";
        let endpoint = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        let timeout = Duration::from_secs(5);
        let mut socket = TcpStream::connect_timeout(&endpoint, timeout).map_err(|_| INVALID)?;
        socket
            .set_write_timeout(Some(timeout))
            .map_err(|_| INVALID)?;
        write!(
            socket,
            "GET /?token={} HTTP/1.1\r\nHost: {endpoint}\r\nConnection: close\r\n\r\n",
            self.token
        )
        .map_err(|_| INVALID)?;
        let deadline = Instant::now() + timeout;
        let mut headers = Vec::new();
        let mut buffer = [0; 1024];
        while headers.len() < 8192 {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or(INVALID)?;
            socket
                .set_read_timeout(Some(remaining))
                .map_err(|_| INVALID)?;
            let count = socket.read(&mut buffer).map_err(|_| INVALID)?;
            if count == 0 {
                break;
            }
            headers.extend_from_slice(&buffer[..count]);
            let Some(end) = headers.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
                continue;
            };
            if end >= 8192 {
                break;
            }
            let header = std::str::from_utf8(&headers[..end]).map_err(|_| INVALID)?;
            let mut lines = header.split("\r\n");
            let mut status = lines.next().ok_or(INVALID)?.split_ascii_whitespace();
            if status.next() != Some("HTTP/1.1") || status.next() != Some("303") {
                break;
            }
            let mut cookie = None;
            let mut redirect = None;
            for line in lines {
                let (name, value) = line.split_once(':').ok_or(INVALID)?;
                let value = value.trim();
                if name.eq_ignore_ascii_case("location") && redirect.replace(value).is_some()
                    || name.eq_ignore_ascii_case("set-cookie") && cookie.replace(value).is_some()
                {
                    return Err(INVALID.into());
                }
            }
            if redirect == Some("./") {
                return Ok((
                    format!("http://{endpoint}/"),
                    cookie.ok_or(INVALID)?.to_owned(),
                ));
            }
            break;
        }
        Err(INVALID.into())
    }
}

pub(super) fn workbench(result: &Value) -> Option<(&str, WorkbenchGrant)> {
    let id = result["id"].as_str()?;
    let port = result["url"].as_str()?.strip_prefix("http://127.0.0.1:")?;
    let token = result["token"].as_str()?;
    if !(1..=63).contains(&id.len())
        || b"_-".contains(id.as_bytes().first()?)
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
        || !port.bytes().all(|b| b.is_ascii_digit())
        || port.parse::<u16>().ok()? == 0
        || token.is_empty()
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some((
        id,
        WorkbenchGrant {
            port: port.parse().ok()?,
            token: token.into(),
        },
    ))
}
