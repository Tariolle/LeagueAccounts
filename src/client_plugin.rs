//! "Switch account" inside the League client, as a Pengu Loader plugin, and the
//! local endpoint it talks to.
//!
//! Loading the plugin is Pengu Loader's job; this app only writes one script to
//! its plugins folder. The endpoint listens on 127.0.0.1, answers only the
//! League client's own pages carrying the plugin's token, and knows two things:
//! the names to list, and which one was picked. Passwords never go through it. A
//! login name does in two cases: the client tells which account is signed in, and
//! an account without a Riot ID has no other name to show.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const SCRIPT: &str = include_str!("client_plugin.js");
/// First words of the script: a file without them is not ours to touch.
const MARKER: &str = "// League Accounts:";
const FOLDER: &str = "LeagueAccounts";
/// The first free one is used; the plugin tries them in this order.
const PORTS: [u16; 3] = [47653, 47654, 47655];
const MAX_REQUEST: usize = 16 * 1024;
const REQUEST_TIME: Duration = Duration::from_secs(2);

/// The script's text for this installation.
fn script(token: &str) -> String {
    let ports = PORTS.map(|port| port.to_string()).join(", ");
    SCRIPT.replace("@@TOKEN@@", token).replace("@@PORTS@@", &ports)
}

pub fn new_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Pengu Loader's plugins folder, from the folder that was picked: itself, or
/// Pengu Loader's own folder.
pub fn plugins_folder(picked: &Path) -> Option<PathBuf> {
    if picked.file_name().is_some_and(|name| name.eq_ignore_ascii_case("plugins")) {
        return picked.is_dir().then(|| picked.to_path_buf());
    }
    let inside = picked.join("plugins");
    inside.is_dir().then_some(inside)
}

/// Write the plugin, or update it. A foreign file of the same name is kept.
pub fn install(plugins: &Path, token: &str) -> io::Result<()> {
    if !plugins.is_dir() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let folder = plugins.join(FOLDER);
    let file = folder.join("index.js");
    let text = script(token);
    match std::fs::read_to_string(&file) {
        Ok(current) if current == text => return Ok(()),
        Ok(current) if !current.starts_with(MARKER) => return Err(io::ErrorKind::AlreadyExists.into()),
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    std::fs::create_dir_all(&folder)?;
    std::fs::write(file, text)
}

pub fn remove(plugins: &Path) -> io::Result<()> {
    let folder = plugins.join(FOLDER);
    let file = folder.join("index.js");
    match std::fs::read_to_string(&file) {
        Ok(current) if current.starts_with(MARKER) => std::fs::remove_file(&file)?,
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    // Only when nothing else was put there.
    let _ = std::fs::remove_dir(folder);
    Ok(())
}

/// Stands for an account in the plugin, instead of its login name.
pub fn account_ref(token: &str, region: &str, account_id: &str) -> String {
    let digest = Sha256::digest(format!("{token}\n{region}\n{account_id}"));
    hex(&digest[..12])
}

#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    /// The client is running with the plugin.
    Hello,
    /// The accounts to list, except the one with this login name.
    Accounts { current: String },
    Switch { account: String },
}

pub type Reply = (u16, Value);

pub fn listen() -> io::Result<TcpListener> {
    let mut last = io::Error::from(io::ErrorKind::AddrInUse);
    for port in PORTS {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
            Ok(listener) => return Ok(listener),
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Answer one connection. `token` is `None` while the plugin is not installed.
pub fn serve(stream: &mut TcpStream, token: Option<&str>, answer: impl FnOnce(Request) -> Reply) -> io::Result<()> {
    let port = stream.local_addr()?.port();
    stream.set_write_timeout(Some(REQUEST_TIME))?;
    let Some((head, body)) = read(stream)? else { return Ok(()) };
    let (origin, (status, value)) = match check(&head, body, port, token) {
        Ok((origin, Some(request))) => (origin, answer(request)),
        Ok((origin, None)) => (origin, (204, Value::Null)),
        // Without an origin the page asking cannot even read the refusal.
        Err(status) => (String::new(), (status, json!({}))),
    };
    let body = if value.is_null() { String::new() } else { value.to_string() };
    let cors = if origin.is_empty() {
        String::new()
    } else {
        format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: POST\r\n\
             Access-Control-Allow-Headers: authorization, content-type\r\n\
             Access-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n"
        )
    };
    write!(
        stream,
        "HTTP/1.1 {status} -\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nVary: Origin\r\n{cors}Connection: close\r\n\r\n{body}",
        body.len()
    )?;
    stream.flush()
}

/// The request's head and body, or `None` for anything malformed or slow.
fn read(stream: &mut TcpStream) -> io::Result<Option<(String, String)>> {
    let deadline = Instant::now() + REQUEST_TIME;
    let mut data = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            let Ok(head) = std::str::from_utf8(&data[..end]) else { return Ok(None) };
            let length = match header(head, "content-length") {
                None => 0,
                Some(length) => match length.parse::<usize>() {
                    Ok(length) if length <= MAX_REQUEST => length,
                    _ => return Ok(None),
                },
            };
            let body = &data[end + 4..];
            if body.len() >= length {
                let body = String::from_utf8(body[..length].to_vec()).ok();
                return Ok(body.map(|body| (head.to_owned(), body)));
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || data.len() > 2 * MAX_REQUEST {
            return Ok(None);
        }
        stream.set_read_timeout(Some(left))?;
        match stream.read(&mut chunk)? {
            0 => return Ok(None),
            count => data.extend_from_slice(&chunk[..count]),
        }
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.split("\r\n").skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// The League client's pages come from its own local server.
fn client_origin(origin: &str) -> bool {
    origin
        .strip_prefix("https://127.0.0.1:")
        .is_some_and(|port| !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()) && port.parse::<u16>().is_ok())
}

/// The origin to answer and the request, `None` for a preflight.
fn check(head: &str, body: String, port: u16, token: Option<&str>) -> Result<(String, Option<Request>), u16> {
    let token = token.ok_or(404u16)?;
    // A site whose name was pointed at this machine still sends its own name.
    if header(head, "host") != Some(format!("127.0.0.1:{port}").as_str()) {
        return Err(403);
    }
    let origin = header(head, "origin").filter(|origin| client_origin(origin)).ok_or(403u16)?.to_owned();
    let mut line = head.split("\r\n").next().unwrap_or_default().split(' ');
    let (method, path) = (line.next().unwrap_or_default(), line.next().unwrap_or_default());
    if method == "OPTIONS" {
        return Ok((origin, None));
    }
    let sent = header(head, "authorization").and_then(|value| value.strip_prefix("Bearer ")).unwrap_or_default();
    // Digests, so the time taken says nothing about the token.
    if Sha256::digest(sent) != Sha256::digest(token) {
        return Err(401);
    }
    let request = match (method, path) {
        ("POST", "/hello") => Request::Hello,
        ("POST", "/accounts") => Request::Accounts { current: body },
        ("POST", "/switch") => Request::Switch { account: body },
        _ => return Err(404),
    };
    Ok((origin, Some(request)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://127.0.0.1:52011";

    /// Send `text` to a real socket and return the response.
    fn exchange(token: Option<&str>, text: impl FnOnce(u16) -> String) -> (String, Option<Request>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        client.write_all(text(port).as_bytes()).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        let mut seen = None;
        serve(&mut stream, token, |request| {
            seen = Some(request);
            (200, json!({ "ok": true }))
        })
        .unwrap();
        drop(stream);
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        (response, seen)
    }

    fn request(method: &str, path: &str, origin: &str, token: &str, body: &str) -> impl FnOnce(u16) -> String {
        let (start, rest) = (
            format!("{method} {path} HTTP/1.1\r\n"),
            format!("Origin: {origin}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{body}", body.len()),
        );
        move |port| format!("{start}Host: 127.0.0.1:{port}\r\n{rest}")
    }

    #[test]
    fn answers_the_plugin() {
        let (response, seen) = exchange(Some("secret"), request("POST", "/accounts", ORIGIN, "secret", "Main01"));
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.contains(&format!("Access-Control-Allow-Origin: {ORIGIN}\r\n")));
        assert!(response.ends_with(r#"{"ok":true}"#));
        assert_eq!(seen, Some(Request::Accounts { current: "Main01".into() }));
        let (_, seen) = exchange(Some("secret"), request("POST", "/switch", ORIGIN, "secret", "ab12"));
        assert_eq!(seen, Some(Request::Switch { account: "ab12".into() }));
    }

    #[test]
    fn a_preflight_reaches_no_handler() {
        let (response, seen) = exchange(Some("secret"), request("OPTIONS", "/switch", ORIGIN, "", ""));
        assert!(response.starts_with("HTTP/1.1 204"), "{response}");
        assert_eq!(seen, None);
    }

    #[test]
    fn refuses_everyone_else() {
        for (origin, token, status) in [
            (ORIGIN, "wrong", "401"),
            (ORIGIN, "", "401"),
            ("https://example.com", "secret", "403"),
            ("https://127.0.0.1:52011.example.com", "secret", "403"),
            ("https://127.0.0.1:", "secret", "403"),
            ("http://127.0.0.1:52011", "secret", "403"),
            ("null", "secret", "403"),
        ] {
            let (response, seen) = exchange(Some("secret"), request("POST", "/switch", origin, token, "x"));
            assert!(response.starts_with(&format!("HTTP/1.1 {status}")), "{origin}: {response}");
            assert!(!response.contains("Access-Control"), "{origin}");
            assert_eq!(seen, None, "{origin}");
        }
        // Another host name for this machine (DNS rebinding).
        let (response, seen) = exchange(Some("secret"), |_| {
            format!("POST /switch HTTP/1.1\r\nHost: example.com\r\nOrigin: {ORIGIN}\r\nAuthorization: Bearer secret\r\n\r\n")
        });
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");
        assert_eq!(seen, None);
        // Not installed.
        let (response, seen) = exchange(None, request("POST", "/hello", ORIGIN, "", ""));
        assert!(response.starts_with("HTTP/1.1 404"), "{response}");
        assert_eq!(seen, None);
    }

    #[test]
    fn installs_updates_and_removes_only_its_own_script() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(plugins_folder(root.path()), None);
        let plugins = root.path().join("plugins");
        std::fs::create_dir(&plugins).unwrap();
        assert_eq!(plugins_folder(root.path()).as_ref(), Some(&plugins));
        assert_eq!(plugins_folder(&plugins).as_ref(), Some(&plugins));

        let token = new_token().unwrap();
        assert_eq!(token.len(), 64);
        install(&plugins, "old").unwrap();
        install(&plugins, &token).unwrap();
        let file = plugins.join(FOLDER).join("index.js");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains(&format!("const TOKEN = \"{token}\";")));
        assert!(text.contains("const PORTS = [47653, 47654, 47655];"));
        assert!(!text.contains("@@"));
        remove(&plugins).unwrap();
        assert!(!plugins.join(FOLDER).exists());
        remove(&plugins).unwrap();

        std::fs::create_dir(plugins.join(FOLDER)).unwrap();
        std::fs::write(&file, "// someone else's").unwrap();
        assert!(install(&plugins, &token).is_err());
        remove(&plugins).unwrap();
        assert!(file.exists());
    }

    #[test]
    fn an_account_is_never_named_by_its_login() {
        let account = account_ref("secret", "euw", "login01");
        assert_eq!(account.len(), 24);
        assert_ne!(account, account_ref("secret", "na", "login01"));
        assert_ne!(account, account_ref("other", "euw", "login01"));
    }
}
