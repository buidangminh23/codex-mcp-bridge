use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Deserializer};
use serde_json::{value::RawValue, Value};
use std::io::BufRead;
use std::ops::Range;

pub const FRAME_LIMIT: usize = 16 * 1024 * 1024;
pub const CONTROL_LIMIT: usize = FRAME_LIMIT + 4096;
pub const CONTROL: u8 = 0x1e;
pub const QUEUE_LIMIT: usize = 256;

pub fn next_line(input: &mut impl BufRead, private: bool) -> Result<Option<Vec<u8>>> {
    let mut body = Vec::new();
    let mut limit = FRAME_LIMIT;
    loop {
        let chunk = input.fill_buf()?;
        if chunk.is_empty() {
            ensure!(body.is_empty(), "Truncated MCP frame");
            return Ok(None);
        }
        if body.is_empty() && private && chunk[0] == CONTROL {
            limit = CONTROL_LIMIT;
        }
        let newline = memchr::memchr(b'\n', chunk);
        let n = newline.unwrap_or(chunk.len());
        ensure!(body.len() + n < limit, "MCP frame exceeds the buffer limit");
        body.extend_from_slice(&chunk[..n]);
        input.consume(n + usize::from(newline.is_some()));
        if newline.is_some() {
            if !body.iter().all(u8::is_ascii_whitespace) {
                return Ok(Some(body));
            }
            body.clear();
            limit = FRAME_LIMIT;
        }
    }
}

fn present<'de, D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<&'de RawValue>, D::Error> {
    <&RawValue>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Header<'a> {
    jsonrpc: &'a str,
    #[serde(default, borrow, deserialize_with = "present")]
    id: Option<&'a RawValue>,
    method: Option<String>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Tool {
    name: Option<String>,
}

#[derive(Debug)]
pub struct Frame {
    pub bytes: Vec<u8>,
    pub id: Option<Value>,
    pub method: Option<String>,
    pub tool: Option<String>,
    range: Range<usize>,
}

impl Frame {
    pub fn parse(bytes: Vec<u8>) -> Result<Self> {
        ensure!(memchr::memchr(CONTROL, &bytes).is_none(), "Reserved byte in MCP frame");
        let text = std::str::from_utf8(&bytes).context("Invalid UTF-8 in MCP frame")?;
        ensure!(text.trim_start().starts_with('{'), "Invalid JSON-RPC message");
        let header: Header = serde_json::from_str(text).context("Invalid JSON-RPC message")?;
        ensure!(
            header.jsonrpc == "2.0" && (header.method.as_ref().is_some_and(|m| !m.is_empty()) || header.id.is_some()),
            "Invalid JSON-RPC message"
        );
        let mut range = 0..0;
        let id = if let Some(raw) = header.id {
            let start = raw.get().as_ptr() as usize - text.as_ptr() as usize;
            range = start..start + raw.get().len();
            let parsed: Value = serde_json::from_str(raw.get())?;
            if !(parsed.is_string() || parsed.is_number() || parsed.is_null()) {
                bail!("Invalid JSON-RPC request ID");
            }
            Some(parsed)
        } else {
            None
        };
        let tool = if header.method.as_deref() == Some("tools/call") {
            header.params.and_then(|s| serde_json::from_str::<Tool>(s.get()).ok()).and_then(|t| t.name)
        } else {
            None
        };
        Ok(Self { id, method: header.method, tool, range, bytes })
    }

    pub fn value(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&self.bytes)?)
    }

    pub fn replace_id(self, id: &Value) -> Result<Vec<u8>> {
        ensure!(self.id.is_some(), "Cannot rewrite an absent ID");
        let mut bytes = self.bytes;
        let encoded = serde_json::to_vec(id)?;
        bytes.splice(self.range, encoded);
        bytes.push(b'\n');
        Ok(bytes)
    }

    pub fn line(mut self) -> Vec<u8> {
        self.bytes.push(b'\n');
        self.bytes
    }

    pub fn operation(&self) -> &str {
        self.tool.as_deref().or(self.method.as_deref()).unwrap_or("unknown")
    }
}

pub fn encode(message: &Value, private: bool) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    if private {
        bytes.push(CONTROL);
    }
    serde_json::to_writer(&mut bytes, message)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= if private { CONTROL_LIMIT } else { FRAME_LIMIT }, "Outbound MCP frame too large");
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{BufReader, Cursor};

    #[test]
    fn nested_fields_and_escaped_identifiers_are_preserved() {
        let body = br#"{"jsonrpc":"2.0","params":{"id":-1,"name":"something","n":100.1200},"method":"tools/call","id":"\u0061"}"#;
        let frame = Frame::parse(body.to_vec()).unwrap();
        assert_eq!(frame.id, Some(json!("a")));
        assert_eq!(frame.operation(), "something");
        let line = String::from_utf8(frame.replace_id(&json!(63)).unwrap()).unwrap();
        assert!(line.contains(r#""id":63"#) && line.contains("100.1200"));
        assert!(line.contains(r#""id":-1"#));
    }

    #[test]
    fn accepts_null_result_ids_but_not_ambiguous_or_private_input() {
        let msg = Frame::parse(br#"{"jsonrpc":"2.0","result":null,"id":null}"#.to_vec()).unwrap();
        assert_eq!(msg.id, Some(Value::Null));
        assert!(Frame::parse(br#"{"jsonrpc":"2.0","id":0,"id":1}"#.to_vec()).is_err());
        assert!(Frame::parse(b"\x1e{\"jsonrpc\":\"2.0\",\"id\":0}".to_vec()).is_err());
        assert!(Frame::parse(br#"["2.0",0,null]"#.to_vec()).is_err());
    }

    #[test]
    fn the_frame_limit_resets_at_each_newline() {
        let mut data = vec![b'x'; FRAME_LIMIT - 1];
        data.extend_from_slice(b"\ny\n");
        let mut reader = BufReader::with_capacity(8191, Cursor::new(data));
        assert_eq!(next_line(&mut reader, false).unwrap().unwrap().len(), FRAME_LIMIT - 1);
        assert_eq!(next_line(&mut reader, false).unwrap().unwrap(), b"y");
        assert!(next_line(&mut Cursor::new(vec![b'z'; FRAME_LIMIT]), false).is_err());
    }
}
