use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq)]
pub enum Delivery {
    Unknown,
    NotSent,
    ReadOnly,
}

#[derive(Default)]
pub struct RuntimeInfo {
    pub version: String,
    pub node_version: String,
}

fn operation_name(name: &str) -> &str {
    if name.len() <= 100
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c))
    {
        name
    } else {
        "unknown"
    }
}

impl RuntimeInfo {
    pub fn error(&self, id: &Value, code: &str, operation: &str, message: &str, delivery: Delivery) -> Value {
        let (state, phase, advice) = match delivery {
            Delivery::Unknown => ("unknown", "delivery", "Inspect the original delivery receipt. Do not resend automatically or create a replacement chat."),
            Delivery::ReadOnly => ("not_applicable", "inspection", "Inspect bridge status and include this diagnostic in the report."),
            Delivery::NotSent => ("not_sent", "preflight", "Inspect the reported cause and bridge status before retrying. Do not open or create chats to load a relay."),
        };
        let operation = operation_name(operation);
        let timestamp = OffsetDateTime::now_utc().format(&Rfc3339).unwrap_or_default();
        let report = Uuid::new_v4().to_string();
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            other => other,
        };
        let sent = (delivery == Delivery::NotSent).then_some(false);
        let reason: String = message.chars().filter(|c| !c.is_control()).take(1400).collect();
        let diagnostic = json!({
            "schemaVersion":1, "reportId":report, "timestamp":timestamp, "component":"mcp-supervisor", "operation":operation,
            "version":self.version, "platform":platform, "nodeVersion":self.node_version, "code":code, "causeCodes":[],
            "phase":phase, "deliveryState":state, "sent":sent, "retrySafe":delivery==Delivery::NotSent,
            "nextAction":advice, "reason":reason, "ids":{}
        });
        let text = format!("{message}\nBridge diagnostic (include this block in a bug report)\n{code} | mcp-supervisor / {operation}\nBridge {} | {platform} | Node {}\nPhase: {phase} | Delivery: {state} | Sent: {}\nReason: {reason}\nReport: {report} | {timestamp}\n{advice}",self.version,self.node_version,if sent.is_some() {"false"} else {"unconfirmed"});
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":text,"data":{"diagnostic":diagnostic}}})
    }
}
