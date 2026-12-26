use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::rc::Rc;

pub fn check_tools(catalog: &Value) -> Result<()> {
    ensure!(
        catalog["tools"].as_array().is_some_and(|tools| !tools.is_empty()) && catalog["nextCursor"].is_null(),
        "The bridge tool catalog is incomplete"
    );
    Ok(())
}

pub fn compatible(initialized: &Value, expected: &Value) -> Result<()> {
    ensure!(
        initialized["protocolVersion"] == expected["protocolVersion"]
            && initialized["capabilities"] == expected["capabilities"],
        "The replacement MCP protocol or capabilities require an explicit client reconnect"
    );
    Ok(())
}

pub fn check_change(initialized: &Value, changed: bool) -> Result<()> {
    ensure!(
        !changed || initialized["capabilities"]["tools"]["listChanged"] == true,
        "The replacement tool catalog requires an explicit client reconnect"
    );
    Ok(())
}

fn tools(catalog: &Value) -> BTreeMap<&str, &Value> {
    catalog["tools"].as_array().into_iter().flatten().filter_map(|tool| Some((tool["name"].as_str()?, tool))).collect()
}

#[derive(Default)]
pub struct Catalog {
    connected: Option<Rc<Value>>,
    current: Option<Rc<Value>>,
    relisted: bool,
}

impl Catalog {
    pub fn needs_listing(&self) -> bool {
        !self.relisted || self.connected.is_none()
    }

    pub fn current(&self) -> Option<&Value> {
        self.current.as_deref()
    }

    pub fn listed(&mut self, value: Value) {
        if self.connected.is_none() {
            let value = match &self.current {
                Some(current) if **current == value => current.clone(),
                _ => Rc::new(value),
            };
            self.current.get_or_insert_with(|| value.clone());
            self.connected = Some(value);
        }
        self.relisted = true;
    }

    pub fn list_current(&mut self) -> Option<&Value> {
        let current = self.current.as_ref()?;
        self.connected.get_or_insert_with(|| current.clone());
        self.relisted = true;
        Some(current)
    }

    pub fn activated(&mut self, value: Value, changed: bool) {
        if self.current() != Some(&value) {
            self.current = Some(match &self.connected {
                Some(connected) if **connected == value => connected.clone(),
                _ => Rc::new(value),
            });
        }
        if changed {
            self.relisted = false;
        }
    }

    pub fn read_only(&self, name: &str) -> bool {
        self.current()
            .and_then(|catalog| catalog["tools"].as_array())
            .and_then(|items| items.iter().find(|item| item["name"] == name))
            .is_some_and(|item| item["annotations"]["readOnlyHint"] == true)
    }

    pub fn state(&self) -> (Value, String) {
        let mut state = "unknown";
        let (mut added, mut removed, mut changed) = (vec![], vec![], vec![]);
        let mut summary = String::new();
        if let Some(connected) = &self.connected {
            state = "current";
            if let Some(latest) = &self.current {
                if !Rc::ptr_eq(connected, latest) {
                    let (before, after) = (tools(connected), tools(latest));
                    for (name, tool) in &after {
                        match before.get(name) {
                            None => added.push(*name),
                            Some(old) if old != tool => changed.push(*name),
                            _ => {}
                        }
                    }
                    removed.extend(before.keys().filter(|key| !after.contains_key(*key)).copied());
                    let mut names = vec![];
                    for (label, list) in [("added", &added), ("removed", &removed), ("changed", &changed)] {
                        if !list.is_empty() {
                            let suffix = if list.len() > 20 { ", ..." } else { "" };
                            names.push(format!("{label}: {}{suffix}", list[..list.len().min(20)].join(", ")));
                        }
                    }
                    if !names.is_empty() {
                        state = if self.relisted { "refreshed" } else { "stale" };
                        summary = format!(
                            "\nclient tool list: {state} ({}). A conversation opened before this update can still show its old list. To use the current tools, start a new conversation; do not call a removed tool.",
                            names.join("; ")
                        );
                    }
                }
            }
        }
        (json!({"state":state,"added":added,"removed":removed,"changed":changed}), summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clients_keep_the_original_tool_set() {
        let mut catalog = Catalog::default();
        assert_eq!(catalog.state().0["state"], "unknown");
        catalog.listed(json!({"tools":[{"name":"b"},{"name":"a"}]}));
        let replacement = json!({"tools":[{"name":"c"},{"name":"b","annotations":{"readOnlyHint":true}}]});
        catalog.activated(replacement.clone(), true);
        assert_eq!(catalog.state().0, json!({"state":"stale","added":["c"],"removed":["a"],"changed":["b"]}));
        assert!(catalog.read_only("b"));
        assert!(!catalog.read_only("a"));
        catalog.listed(replacement);
        assert_eq!(catalog.state().0["state"], "refreshed");
    }

    #[test]
    fn identical_catalogs_share_their_storage_after_startup_and_reload() {
        let mut catalog = Catalog::default();
        let tools = json!({"tools":[{"name":"example"}]});
        catalog.activated(tools.clone(), false);
        catalog.listed(tools.clone());
        let first = catalog.connected.as_ref().unwrap().clone();
        assert!(Rc::ptr_eq(&first, catalog.current.as_ref().unwrap()));
        catalog.activated(tools.clone(), false);
        assert!(Rc::ptr_eq(&first, catalog.current.as_ref().unwrap()));
        catalog.activated(json!({"tools":[{"name":"second"}]}), true);
        assert_eq!(catalog.state().0["state"], "stale");
        catalog.activated(tools, true);
        assert!(Rc::ptr_eq(&first, catalog.current.as_ref().unwrap()));
        assert_eq!(catalog.state().0["state"], "current");
    }
}
