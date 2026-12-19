function executeHandshake(argv, { ObjC, Ref, $, delay, Date }) {
  const transientRead = new Error("accessibility_busy");

  function readAttribute(element, name) {
    const value = Ref();
    const result = $.AXUIElementCopyAttributeValue(element, name, value);
    if (result === -25205 || result === -25212) return null;
    if (result === -25202 || result === -25204) throw transientRead;
    if (result !== 0) throw new Error("accessibility_read_failed");
    return value[0].js;
  }

  function inspectWhenReady(inspect, deadline) {
    for (;;) {
      try { return inspect(); }
      catch (error) {
        if (error !== transientRead || Date.now() + 200 >= deadline) throw error;
        delay(0.2);
      }
    }
  }

  function label(element) {
    return readAttribute(element, "AXTitle") || readAttribute(element, "AXDescription") || "";
  }

  function geometry(element, name, kind) {
    const value = Ref();
    if ($.AXUIElementCopyAttributeValue(element, name, value) !== 0) return null;
    const data = $.NSMutableData.dataWithLength(16);
    if (!$.AXValueGetValue(value[0], kind, data.mutableBytes)) return null;
    return kind === 1 ? $.NSValue.valueWithBytesObjCType(data.bytes, "{CGPoint=dd}").pointValue
      : $.NSValue.valueWithBytesObjCType(data.bytes, "{CGSize=dd}").sizeValue;
  }

  function buttonClick(button, pid) {
    const origin = geometry(button, "AXPosition", 1);
    const size = geometry(button, "AXSize", 2);
    if (!origin || !size || ![origin.x, origin.y, size.width, size.height].every(Number.isFinite)
        || size.width <= 0 || size.height <= 0) return null;
    const point = $.CGPointMake(origin.x + size.width / 2, origin.y + size.height / 2);
    const options = Number($.kCGWindowListOptionOnScreenOnly) | Number($.kCGWindowListExcludeDesktopElements);
    const windows = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(options, 0)).filter(w => {
      if (w.kCGWindowOwnerPID !== pid || w.kCGWindowLayer !== 0 || !w.kCGWindowBounds) return false;
      const { X, Y, Width, Height } = w.kCGWindowBounds;
      return point.x >= X && point.x < X + Width && point.y >= Y && point.y < Y + Height;
    });
    if (windows.length !== 1 || !Number.isSafeInteger(windows[0].kCGWindowNumber) || windows[0].kCGWindowNumber <= 0) return null;
    const events = [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp].map(type => {
      const event = $.CGEventCreateMouseEvent(null, type, point, $.kCGMouseButtonLeft);
      $.CGEventSetIntegerValueField(event, $.kCGMouseEventClickState, 1);
      $.CGEventSetIntegerValueField(event, $.kCGMouseEventWindowUnderMousePointer, windows[0].kCGWindowNumber);
      $.CGEventSetIntegerValueField(event, $.kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, windows[0].kCGWindowNumber);
      return event;
    });
    const hit = Ref();
    if ($.AXUIElementCopyElementAtPosition($.AXUIElementCreateSystemWide(), point.x, point.y, hit) !== 0) return null;
    if (!$.CFEqual(hit[0], button)) {
      const parent = Ref();
      if (readAttribute(hit[0], "AXRole") !== "AXStaticText" || $.AXUIElementCopyAttributeValue(hit[0], "AXParent", parent) !== 0
          || !$.CFEqual(parent[0], button)) return null;
    }
    return events;
  }

  function clickReady(pid, deadline) {
    return !$.CGEventSourceButtonState($.kCGEventSourceStateCombinedSessionState, $.kCGMouseButtonLeft)
      && $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === pid && Date.now() < deadline;
  }

  function sameControls(before, after) {
    const keys = before.trust ? ["window", "dialog", "path", "trust"] : ["window", "prompt", "send"];
    return !after.reason && keys.every(key => after[key] && $.CFEqual(before[key], after[key]));
  }

  function verifiedClick(target, pid, deadline, inspect) {
    const limit = Math.min(deadline, Date.now() + 2500);
    let current = target;
    for (;;) {
      if (!clickReady(pid, deadline) || !sameControls(target, current)) return null;
      try {
        const events = buttonClick(current.trust || current.send, pid);
        if (events) return events;
      } catch (error) {
        if (error !== transientRead) throw error;
      }
      if (Date.now() + 150 >= limit) return null;
      delay(0.15);
      current = inspect();
    }
  }

  function checked(element) {
    const value = readAttribute(element, "AXValue");
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    return value === null ? readAttribute(element, "AXSelected") : null;
  }

  function codeSelected(code, controls) {
    const selected = checked(code.element);
    if (selected !== null) return selected === true;
    const group = code.parent;
    if (group?.role !== "AXRadioGroup" || label(group.element) !== "Mode") return false;
    const modes = controls.filter(node => node.parent === group && node.role === "AXRadioButton");
    const claude = modes.find(node => node.label === "Claude");
    return modes.length === 2 && !!claude
      && modes.every(node => readAttribute(node.element, "AXValue") === "" && readAttribute(node.element, "AXSelected") === false)
      && readAttribute(code.element, "AXKeyShortcutsValue") === null
      && readAttribute(claude.element, "AXKeyShortcutsValue") === "Alt+Meta+ArrowLeft";
  }

  function inspectClaudeWindow(app, deadline) {
    const windows = readAttribute(app, "AXWindows") || [];
    if (windows.length !== 1 || readAttribute(windows[0], "AXMinimized") !== false) return { reason: "window_unavailable" };
    const controls = [];
    const dialogs = [];
    const stack = [{ element: windows[0], parent: null }];
    let count = 0;
    while (stack.length) {
      if (++count > 4096 || Date.now() >= deadline) return { reason: "inspection_limit" };
      const node = stack.pop();
      const element = node.element;
      node.role = readAttribute(element, "AXRole");
      if (readAttribute(element, "AXHidden") === true) continue;
      if (["AXMenu", "AXPopover"].includes(node.role)) return { reason: "dialog_present" };
      if (["AXDialog", "AXSheet"].includes(node.role)
          || ["AXDialog", "AXSystemDialog", "AXAlertDialog", "AXApplicationDialog", "AXApplicationAlertDialog"].includes(readAttribute(element, "AXSubrole"))
          || readAttribute(element, "AXModal") === true) {
        if (dialogs.length) return { reason: "dialog_present" };
        dialogs.push(node);
      }
      if (["AXButton", "AXPopUpButton", "AXMenuButton", "AXTextArea", "AXTextField", "AXRadioButton", "AXCheckBox", "AXSwitch"].includes(node.role)
          || node.role === "AXStaticText" && dialogs.length && contains(dialogs[0], node)) {
        node.label = label(element);
        controls.push(node);
      }
      const children = readAttribute(element, "AXVisibleChildren") || readAttribute(element, "AXChildren") || [];
      if (children.length + count + stack.length > 4096) return { reason: "inspection_limit" };
      for (const child of children) stack.push({ element: child, parent: node });
    }
    return { window: windows[0], controls, dialog: dialogs[0] };
  }

  function contains(parent, child) {
    for (let node = child.parent; node; node = node.parent) if (node === parent) return true;
    return false;
  }

  function draftText(element) {
    const value = readAttribute(element, "AXValue");
    if (typeof value === "string" && value.endsWith("\n") && readAttribute(element, "AXRole") === "AXTextArea" && label(element) === "Prompt") {
      return value.slice(0, -1);
    }
    return value;
  }

  function checkDraftText(controls, expected) {
    const edits = controls.filter(node => node.role === "AXTextArea" || node.role === "AXTextField" && node.label === "Prompt");
    let matched = false;
    for (const edit of edits) {
      const value = draftText(edit.element);
      if (value === "") continue;
      if (matched || !expected || edit.label !== "Prompt" || value !== expected) return { reason: "existing_unsent_draft" };
      matched = true;
    }
    return { matched };
  }

  function inspectTrustDialog(view, cwd, expected) {
    const { window, controls, dialog } = view;
    const contents = controls.filter(node => contains(dialog, node));
    const text = contents.filter(node => node.role === "AXStaticText");
    for (const node of text) node.value = readAttribute(node.element, "AXValue") || node.label;
    const heading = "Trust this workspace?";
    const title = label(dialog.element);
    if (title ? title !== heading : text.filter(node => node.value === heading).length !== 1) return { reason: "dialog_present" };
    const paths = text.filter(node => typeof node.value === "string" && node.value.startsWith("/"));
    if (paths.length !== 1 || paths[0].value !== cwd) return { reason: "trust_directory_unverified", loading: paths.length === 0 };
    const buttons = contents.filter(node => node.role === "AXButton");
    const trust = buttons.find(node => node.label === "Trust workspace");
    if (buttons.length !== 2 || contents.length !== text.length + 2 || !trust || !buttons.some(node => node.label === "Cancel")) {
      return { reason: "trust_controls_unverified", loading: buttons.length < 2 && contents.length === text.length + buttons.length };
    }
    if (readAttribute(trust.element, "AXEnabled") !== true) return { reason: "trust_button_disabled" };
    const { reason } = checkDraftText(controls, expected);
    if (reason) return { reason };
    return { window, dialog: dialog.element, path: paths[0].element, trust: trust.element };
  }

  function inspectClaudeDraft(app, cwd, expected, deadline, allowTrust) {
    const view = inspectClaudeWindow(app, deadline);
    if (view.reason) return view;
    if (view.dialog) return allowTrust ? inspectTrustDialog(view, cwd, expected) : { reason: "dialog_present" };
    const { controls } = view;
    const prompts = controls.filter(node => ["AXTextArea", "AXTextField"].includes(node.role) && node.label === "Prompt");
    if (prompts.length !== 1) return { reason: "prompt_unavailable" };
    const prompt = prompts[0].element;
    if (draftText(prompt) !== expected || readAttribute(prompt, "AXEnabled") !== true) return { reason: "handshake_mismatch" };
    const code = controls.filter(node => node.role === "AXRadioButton" && node.label === "Code");
    if (code.length !== 1 || !codeSelected(code[0], controls)) return { reason: "code_not_selected", loading: code.length <= 1 };
    const buttons = controls.filter(node => ["AXButton", "AXPopUpButton", "AXMenuButton"].includes(node.role));
    const folders = buttons.filter(node => node.label.startsWith("Folder: "));
    const locations = buttons.filter(node => node.label.startsWith("Runs on: "));
    const sends = buttons.filter(node => node.role === "AXButton" && node.label === "Send");
    if (locations.length !== 1 || locations[0].label !== "Runs on: Local") return { reason: "local_mode_unverified", loading: locations.length === 0 };
    if (folders.length !== 1 || folders[0].label !== "Folder: " + cwd.slice(cwd.lastIndexOf("/") + 1)) return { reason: "folder_mismatch", loading: folders.length === 0 };
    for (const name of ["AXHelp", "AXDescription", "AXValue", "AXFilename"]) {
      const value = readAttribute(folders[0].element, name);
      if (typeof value === "string" && value.startsWith("/") && value !== cwd) return { reason: "folder_mismatch" };
    }
    if (sends.length !== 1 || readAttribute(sends[0].element, "AXEnabled") !== true) return { reason: "send_unavailable" };
    const worktrees = controls.filter(node => /\bworktree\b/i.test(node.label));
    if (worktrees.length > 1 || worktrees.length && checked(worktrees[0].element) !== false) return { reason: "worktree_unverified" };
    for (let pane = prompts[0].parent; pane && !["AXWindow", "AXWebArea"].includes(pane.role); pane = pane.parent) {
      if ([sends[0], locations[0], folders[0]].every(node => contains(pane, node))) {
        return { prompt, send: sends[0].element, window: view.window };
      }
    }
    return { reason: "draft_scope_unverified" };
  }

  const result = (status, reason) => JSON.stringify({ status, reason });
  const blocked = reason => result("blocked", reason);
  const cwd = argv[0], nonce = argv[1], mode = argv[2];
  if (!(argv.length === 2 || argv.length === 3 && ["trust", "preflight", "resume"].includes(mode))
      || !/^\/(?:[^/\x00-\x1f]+\/)*[^/\x00-\x1f]+$/.test(cwd) || /\/\.{1,2}(?:\/|$)/.test(cwd)
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce)) return blocked("invalid_arguments");
  const expected = "[Codex Bridge " + nonce + "] Reply only READY. Do not use tools or change files.";
  let attempted;
  try {
    ObjC.import("Cocoa");
    ObjC.import("CoreGraphics");
    ObjC.bindFunction("AXIsProcessTrusted", ["unsigned char", []]);
    ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
    ObjC.bindFunction("AXUIElementCreateSystemWide", ["id", []]);
    ObjC.bindFunction("AXUIElementCopyElementAtPosition", ["int", ["id", "float", "float", "id*"]]);
    ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]]);
    ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id*"]]);
    ObjC.bindFunction("AXUIElementCopyActionNames", ["int", ["id", "id*"]]);
    ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
    if (!$.AXIsProcessTrusted()) return blocked("accessibility_required");
    const bundle = "com.anthropic.claudefordesktop";
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle);
    const preflight = mode === "preflight" || mode === "resume";
    if (preflight && Number(apps.count) === 0) return result("ready", "desktop_not_running");
    if (Number(apps.count) !== 1 || apps.firstObject.bundleIdentifier.js !== bundle
        || apps.firstObject.bundleURL.path.js !== "/Applications/Claude.app") return blocked("app_unverified");
    const pid = apps.firstObject.processIdentifier;
    const app = $.AXUIElementCreateApplication(pid);
    const deadline = Date.now() + (preflight ? 10000 : 20000);
    if (preflight) {
      return inspectWhenReady(() => {
        const view = inspectClaudeWindow(app, deadline);
        if (view.reason) return blocked(view.reason);
        if (view.dialog) {
          if (mode !== "resume") return blocked("dialog_present");
          const dialog = inspectTrustDialog(view, cwd, expected);
          return dialog.trust ? result("opened", "existing_handshake") : blocked(dialog.reason);
        }
        const { reason, matched } = checkDraftText(view.controls, mode === "resume" ? expected : null);
        if (matched) return result("opened", "existing_handshake");
        return reason ? blocked(reason) : result("ready", "no_unsent_draft");
      }, deadline);
    }
    const allowTrust = mode === "trust";
    const inspect = () => inspectWhenReady(() => inspectClaudeDraft(app, cwd, expected, deadline, allowTrust), deadline);
    let accepted, lastReason;
    do {
      const draft = inspect();
      if (draft.reason) {
        if (!(allowTrust && draft.loading)
            && !["window_unavailable", "prompt_unavailable", "handshake_mismatch", "send_unavailable", "trust_button_disabled"].includes(draft.reason)) return blocked(draft.reason);
        lastReason = draft.reason;
        delay(0.2);
        continue;
      }
      lastReason = null;
      if (accepted && !$.CFEqual(accepted.window, draft.window)) return blocked("draft_changed");
      if (accepted && draft.trust) {
        if (!$.CFEqual(accepted.dialog, draft.dialog)) return blocked("dialog_present");
        delay(0.2);
        continue;
      }
      delay(0.15);
      const current = inspect();
      if (allowTrust && !draft.trust && current.loading) {
        lastReason = current.reason;
        continue;
      }
      if (current.trust && !draft.trust && !accepted && $.CFEqual(draft.window, current.window)) continue;
      if (!sameControls(draft, current)
          || $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid
          || Date.now() >= deadline) return blocked("draft_changed");
      if (current.trust) {
        if (label(current.trust) !== "Trust workspace" || readAttribute(current.trust, "AXEnabled") !== true
            || (readAttribute(current.path, "AXValue") || label(current.path)) !== cwd) return blocked("draft_changed");
        const events = verifiedClick(current, pid, deadline, inspect);
        if (!events || !clickReady(pid, deadline)) return blocked("trust_target_unverified");
        attempted = "trust_unconfirmed";
        for (const event of events) $.CGEventPost($.kCGSessionEventTap, event);
        attempted = null;
        accepted = current;
        delay(0.2);
        continue;
      }
      const actions = Ref();
      if ($.AXUIElementCopyActionNames(current.send, actions) !== 0) return blocked("send_unavailable");
      const press = ObjC.deepUnwrap(actions[0]).includes("AXPress");
      const events = press ? null : verifiedClick(current, pid, deadline, inspect);
      if (!press && (readAttribute(current.send, "AXKeyShortcutsValue") !== "Enter"
          || !events || !clickReady(pid, deadline))) return blocked("send_target_unverified");
      if (label(current.send) !== "Send" || readAttribute(current.send, "AXEnabled") !== true || draftText(current.prompt) !== expected
          || $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid || Date.now() >= deadline) return blocked("draft_changed");
      attempted = "send_unconfirmed";
      if (press) {
        if ($.AXUIElementPerformAction(current.send, "AXPress") !== 0) return result("uncertain", attempted);
      } else {
        for (const event of events) $.CGEventPost($.kCGSessionEventTap, event);
      }
      return accepted ? JSON.stringify({ status: "submitted", reason: "handshake_invoked", trustConfirmed: true }) : result("submitted", "handshake_invoked");
    } while (Date.now() < deadline);
    return blocked(lastReason || (accepted ? "trust_dialog_still_open" : "handshake_timeout"));
  } catch (error) {
    return attempted ? result("uncertain", attempted) : blocked(error === transientRead ? "accessibility_busy" : "accessibility_unavailable");
  }
}

function run(argv) {
  return executeHandshake(argv, { ObjC, Ref, $, delay, Date });
}

if (typeof module === "object" && module.exports) module.exports = executeHandshake;
