function executeHandshake(argv, { ObjC, Ref, $, delay, Date }) {
  const transientRead = new Error("accessibility_busy");

  function composed(value) {
    return typeof value === "string" ? value.normalize("NFC") : value;
  }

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

  function windowBounds(window) {
    const origin = geometry(window, "AXPosition", 1);
    const size = geometry(window, "AXSize", 2);
    return origin && size && [origin.x, origin.y, size.width, size.height];
  }

  function buttonClick(button, pid, owner, covered) {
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
    if (windows.length > 1) {
      const bounds = windowBounds(owner);
      const { X, Y, Width, Height } = windows[0].kCGWindowBounds;
      if (!bounds || ![X, Y, Width, Height].every((value, index) => Math.abs(value - bounds[index]) < 1)) {
        covered();
        return null;
      }
    }
    if (!windows.length || !Number.isSafeInteger(windows[0].kCGWindowNumber) || windows[0].kCGWindowNumber <= 0) return null;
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
    let current = target, raised = false;
    const raise = () => {
      if (!raised) $.AXUIElementPerformAction(current.window, "AXRaise");
      raised = true;
    };
    for (;;) {
      if (!clickReady(pid, deadline) || !sameControls(target, current)) return null;
      try {
        const events = buttonClick(current.trust || current.send, pid, current.window, raise);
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

  function visibleSize(element) {
    const size = geometry(element, "AXSize", 2);
    return !size || (Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0);
  }

  function modeSwitchHidden(controls) {
    const showPattern = /^(?:Show|Open|Expand) sidebar(?:\s*\([^)]*\))?$/;
    const hidePattern = /^(?:Hide|Close|Collapse) sidebar(?:\s*\([^)]*\))?$/;
    const toggles = controls.filter(node => node.role === "AXButton" && (showPattern.test(node.label) || hidePattern.test(node.label)) && visibleSize(node.element));
    return toggles.length === 1 && showPattern.test(toggles[0].label) && readAttribute(toggles[0].element, "AXEnabled") === true
      && !controls.some(node => node.role === "AXRadioButton" && ["Claude", "Code"].includes(node.label) && visibleSize(node.element));
  }

  function withoutDetachedSessions(windows) {
    const title = window => readAttribute(window, "AXTitle");
    const main = windows.filter(window => /(?:^| \u2014 )Claude$/.test(title(window)));
    if (windows.length < 2 || main.length !== 1) return windows;
    return windows.filter(window => window === main[0] || !title(window) || readAttribute(window, "AXSubrole") !== "AXStandardWindow"
      || readAttribute(window, "AXModal") === true);
  }

  function inspectClaudeWindow(app, deadline) {
    const windows = withoutDetachedSessions(readAttribute(app, "AXWindows") || []);
    if (windows.length !== 1 || readAttribute(windows[0], "AXMinimized") !== false) return { reason: "window_unavailable" };
    const controls = [];
    const dialogs = [];
    const stack = [{ element: windows[0], parent: null }];
    let count = 0;
    while (stack.length) {
      if (Date.now() >= deadline) return { reason: "inspection_timeout" };
      if (++count > 4096) return { reason: "inspection_limit" };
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

  function compact(value) {
    return argv.length === 6 && typeof value === "string" ? value.replace(/\s+/g, "") : value;
  }

  function draftText(element) {
    const value = readAttribute(element, "AXValue");
    if (typeof value === "string" && value.endsWith("\n") && readAttribute(element, "AXRole") === "AXTextArea" && label(element) === "Prompt") {
      return compact(value.slice(0, -1));
    }
    return compact(value);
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
    if (paths.length !== 1 || composed(paths[0].value) !== cwd) return { reason: "trust_directory_unverified", loading: paths.length === 0 };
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

  function withoutOtherPanes(controls, expected) {
    const isPrompt = node => ["AXTextArea", "AXTextField"].includes(node.role) && node.label === "Prompt";
    const prompts = controls.filter(isPrompt);
    if (prompts.length < 2) return controls;
    const paneOf = node => {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.pane === undefined) {
          parent.pane = parent.role === "AXGroup" && readAttribute(parent.element, "AXSubrole") === "AXLandmarkRegion"
            && /^(?:Primary|Secondary) pane$/.test(label(parent.element));
        }
        if (parent.pane) return parent;
      }
      return null;
    };
    const panes = prompts.map(paneOf);
    const marked = prompts.filter(node => draftText(node.element) === expected);
    if (marked.length !== 1 || panes.includes(null) || new Set(panes).size !== panes.length) return controls;
    const own = paneOf(marked[0]);
    return controls.filter(node => [null, own].includes(paneOf(node)));
  }

  function inspectClaudeDraft(app, cwd, expected, deadline, allowTrust, choosing = false) {
    const view = inspectClaudeWindow(app, deadline);
    if (view.reason) return view;
    if (view.dialog) return allowTrust ? inspectTrustDialog(view, cwd, expected) : { reason: "dialog_present" };
    if (checkDraftText(view.controls, expected).reason === "existing_unsent_draft"
        && view.controls.some(node => node.label === "Prompt" && draftText(node.element) === expected)) return { reason: "existing_unsent_draft" };
    const controls = withoutOtherPanes(view.controls, expected);
    const prompts = controls.filter(node => ["AXTextArea", "AXTextField"].includes(node.role) && node.label === "Prompt");
    if (prompts.length !== 1 || choosing && controls !== view.controls && readAttribute(prompts[0].element, "AXFocused") !== true) return { reason: "prompt_unavailable" };
    const prompt = prompts[0].element;
    if (draftText(prompt) !== expected || readAttribute(prompt, "AXEnabled") !== true) return { reason: "handshake_mismatch" };
    if (checkDraftText(controls, expected).reason) return { reason: "existing_unsent_draft" };
    const code = controls.filter(node => node.role === "AXRadioButton" && node.label === "Code");
    const claudeRadios = controls.filter(node => node.role === "AXRadioButton" && node.label === "Claude");
    if (claudeRadios.length > 1 || code.length > 1) return { reason: "code_not_selected" };
    const unreadableHidden = [...code, ...claudeRadios].every(node => checked(node.element) === null && !readAttribute(node.element, "AXKeyShortcutsValue") && !visibleSize(node.element));
    if (claudeRadios.some(node => checked(node.element) === true) || !(code.length && codeSelected(code[0], controls)) && !(unreadableHidden && modeSwitchHidden(controls))) return { reason: "code_not_selected", loading: true };
    const buttons = controls.filter(node => ["AXButton", "AXPopUpButton", "AXMenuButton"].includes(node.role));
    const folders = buttons.filter(node => node.label.startsWith("Folder: "));
    const locations = buttons.filter(node => /^(?:Runs on|Environment): /.test(node.label));
    const sends = buttons.filter(node => node.role === "AXButton" && node.label === "Send");
    if (locations.length !== 1 || !["Runs on: Local", "Environment: Local"].includes(locations[0].label)) return { reason: "local_mode_unverified", loading: locations.length === 0 };
    if (folders.length > 1) return { reason: "folder_mismatch" };
    if (!choosing) {
      if (folders.length !== 1 || composed(folders[0].label) !== "Folder: " + cwd.slice(cwd.lastIndexOf("/") + 1)) return { reason: "folder_mismatch", loading: folders.length === 0 };
      for (const name of ["AXHelp", "AXDescription", "AXValue", "AXFilename"]) {
        const value = readAttribute(folders[0].element, name);
        if (typeof value === "string" && value.startsWith("/") && composed(value) !== cwd) return { reason: "folder_mismatch" };
      }
    }
    if (sends.length !== 1 || readAttribute(sends[0].element, "AXEnabled") !== true) return { reason: "send_unavailable" };
    const worktrees = controls.filter(node => /\bworktree\b/i.test(node.label));
    if (worktrees.length > 1 || worktrees.length && checked(worktrees[0].element) !== false) return { reason: "worktree_unverified" };
    for (let pane = prompts[0].parent; pane && !["AXWindow", "AXWebArea"].includes(pane.role); pane = pane.parent) {
      if ([sends[0], locations[0], ...folders].every(node => contains(pane, node))) {
        return { prompt, send: sends[0].element, window: view.window };
      }
    }
    return { reason: "draft_scope_unverified", loading: true };
  }

  function openFolderItem(app) {
    const bar = Ref();
    if ($.AXUIElementCopyAttributeValue(app, "AXMenuBar", bar) !== 0) return null;
    const files = (readAttribute(bar[0], "AXChildren") || []).filter(item => label(item) === "File");
    const menus = files.length === 1 && readAttribute(files[0], "AXChildren");
    if (!menus || menus.length !== 1 || readAttribute(menus[0], "AXRole") !== "AXMenu") return null;
    const items = (readAttribute(menus[0], "AXChildren") || []).filter(item =>
      readAttribute(item, "AXRole") === "AXMenuItem" && label(item) === "Open Folder…"
      && readAttribute(item, "AXMenuItemCmdChar") === "O" && readAttribute(item, "AXEnabled") === true);
    return items.length === 1 ? items[0] : null;
  }

  function isGoToPanel(element) {
    return readAttribute(element, "AXIdentifier") === "GoToWindow";
  }

  function goToPanel(app, draft, sheet) {
    const nearby = [app, draft.window, sheet].flatMap(parent => readAttribute(parent, parent === app ? "AXWindows" : "AXChildren") || []);
    const panels = nearby.filter(isGoToPanel);
    return panels.find(panel => panels.every(other => $.CFEqual(panel, other))) || (panels.length ? false : null);
  }

  function identified(root, role, identifier, deadline) {
    const stack = [root];
    const found = [];
    let count = 0;
    while (stack.length) {
      if (++count > 4096 || Date.now() >= deadline) return null;
      const element = stack.pop();
      const kind = readAttribute(element, "AXRole");
      if (kind === role && readAttribute(element, "AXIdentifier") === identifier) found.push(element);
      if (["AXOutline", "AXList", "AXTable"].includes(kind) || element !== root && kind === "AXSheet") continue;
      stack.push(...readAttribute(element, "AXChildren") || []);
    }
    return found.length === 1 ? found[0] : null;
  }

  function pressKey(code, flags) {
    for (const down of [true, false]) {
      const event = $.CGEventCreateKeyboardEvent(null, code, down);
      $.CGEventSetFlags(event, flags);
      $.CGEventPost($.kCGSessionEventTap, event);
    }
  }

  function cancelPanel(app, draft, pid, panel) {
    const limit = Date.now() + 3000;
    let closing = false;
    try {
      while (Date.now() < limit) {
        const sheet = inspectWhenReady(() => localPanel(app, draft, pid, limit), limit);
        if (!sheet || !$.CFEqual(sheet, panel)) return;
        const go = inspectWhenReady(() => goToPanel(app, draft, sheet), limit);
        if (go === false) return;
        if (!go || !closing) {
          const button = inspectWhenReady(() => identified(go || sheet, "AXButton", go ? "CloseButton" : "CancelButton", limit), limit);
          if (!button || !clickReady(pid, limit)) return;
          $.AXUIElementPerformAction(button, "AXPress");
          if (!go) return;
          closing = true;
        }
        delay(0.2);
      }
    } catch {}
  }

  function localPanel(app, draft, pid, deadline, opened = false) {
    const windows = withoutDetachedSessions((readAttribute(app, "AXWindows") || []).filter(window => !isGoToPanel(window)));
    if (windows.length !== 1 || !$.CFEqual(windows[0], draft.window) || !clickReady(pid, deadline)
        || readAttribute(draft.window, "AXMinimized") !== false || !opened && draftText(draft.prompt) !== expected) return false;
    const sheets = (readAttribute(draft.window, "AXChildren") || []).filter(child =>
      readAttribute(child, "AXRole") === "AXSheet" && !isGoToPanel(child));
    if (!sheets.length) return null;
    if (sheets.length !== 1 || readAttribute(sheets[0], "AXIdentifier") !== "open-panel"
        || label(sheets[0]).toLowerCase() !== "select folder for local session") return false;
    return sheets[0];
  }

  function folderPath(element) {
    const ref = Ref();
    if ($.AXUIElementCopyAttributeValue(element, "AXURL", ref) !== 0 || !ref[0].isFileURL) return null;
    const path = composed(ref[0].path?.js);
    return typeof path === "string" && path.length > 1 && path[0] === "/" && (path === cwd || cwd.startsWith(path + "/")) ? path : null;
  }

  function shownName(path) {
    return composed($.NSFileManager.defaultManager.displayNameAtPath(path).js);
  }

  function sidebarPlace(sheet, deadline) {
    const stack = [sheet];
    const outlines = [];
    let count = 0;
    while (stack.length) {
      if (++count > 4096 || Date.now() >= deadline) return null;
      const element = stack.pop();
      const role = readAttribute(element, "AXRole");
      if (role === "AXOutline") outlines.push(element);
      else if (element === sheet || ["AXSplitGroup", "AXScrollArea", "AXGroup"].includes(role)) stack.push(...readAttribute(element, "AXChildren") || []);
    }
    if (outlines.length !== 1) return null;
    const places = [];
    for (const row of readAttribute(outlines[0], "AXRows") || []) {
      if (Date.now() >= deadline) return null;
      const texts = (readAttribute(row, "AXChildren") || []).flatMap(cell => readAttribute(cell, "AXChildren") || [])
        .filter(item => readAttribute(item, "AXRole") === "AXStaticText");
      if (texts.length === 1 && readAttribute(texts[0], "AXIdentifier") !== "xSidebarHeader") places.push({ row, name: composed(readAttribute(texts[0], "AXValue")) });
    }
    for (let path = cwd; path !== "/";) {
      path = path.slice(0, path.lastIndexOf("/")) || "/";
      const matches = places.filter(place => place.name === shownName(path));
      if (matches.length === 1) return { outline: outlines[0], row: matches[0].row };
    }
    return null;
  }

  function folderRow(sheet, deadline) {
    const stack = [{ element: sheet }];
    let best, ambiguous = false, count = 0;
    while (stack.length) {
      if (Date.now() >= deadline) return { reason: "inspection_timeout" };
      if (++count > 4096) return { reason: "inspection_limit" };
      const node = stack.pop();
      const { element, parent } = node;
      node.role = readAttribute(element, "AXRole");
      if (["AXSheet", "AXDialog", "AXPopover", "AXMenu"].includes(node.role) && parent) return { reason: "dialog_present" };
      if (node.role === "AXTextField" && parent?.role === "AXGroup" && parent.parent?.role === "AXList") {
        const path = folderPath(element);
        if (!path || ![path.slice(path.lastIndexOf("/") + 1), shownName(path)].includes(composed(readAttribute(element, "AXValue")))) continue;
        if (!best || path.length > best.path.length) {
          best = { element, path, row: parent.element, list: parent.parent.element };
          ambiguous = false;
        } else if (path === best.path) ambiguous = true;
        continue;
      }
      if (["AXOutline", "AXToolbar", "AXButton", "AXImage", "AXStaticText", "AXTextField"].includes(node.role)) continue;
      const children = readAttribute(element, "AXChildren") || [];
      if (children.length + count + stack.length > 4096) return { reason: "inspection_limit" };
      for (const child of children) stack.push({ element: child, parent: node });
    }
    return ambiguous ? { reason: "folder_ambiguous" } : best;
  }

  function selectLocalFolder(app, draft, pid, deadline) {
    const item = openFolderItem(app);
    if (!item) return blocked("folder_menu_unavailable");
    const current = inspectClaudeDraft(app, cwd, expected, deadline, false, true);
    if (!sameControls(draft, current) || !clickReady(pid, deadline)) return blocked("draft_changed");
    if ($.AXUIElementPerformAction(item, "AXPress") !== 0) return blocked("folder_menu_unconfirmed");
    const progress = { panel: null, opened: false };
    try {
      const outcome = navigatePanel(app, draft, pid, deadline, progress);
      if (progress.panel && !progress.opened) cancelPanel(app, draft, pid, progress.panel);
      return outcome;
    } catch (error) {
      if (progress.panel && !progress.opened) cancelPanel(app, draft, pid, progress.panel);
      throw error;
    }
  }

  function navigatePanel(app, draft, pid, deadline, progress) {
    const parent = cwd.slice(0, cwd.lastIndexOf("/")) || "/";
    let previous, movedAt, jumped = false, asked = false, confirmed = false;
    const inspect = () => localPanel(app, draft, pid, deadline, progress.opened);
    const samePanel = () => {
      const sheet = inspect();
      return !!sheet && $.CFEqual(sheet, progress.panel) && clickReady(pid, deadline);
    };
    const stop = reason => blocked(Date.now() < deadline ? reason
      : progress.opened ? "folder_open_unconfirmed" : progress.panel ? "folder_path_unavailable" : "folder_panel_timeout");
    while (Date.now() < deadline) {
      delay(0.1);
      const sheet = inspectWhenReady(inspect, deadline);
      if (sheet === false || sheet && progress.panel && !$.CFEqual(progress.panel, sheet)) return stop("folder_panel_changed");
      if (!sheet) {
        if (!progress.panel) continue;
        if (!progress.opened) return stop("folder_selection_cancelled");
        const target = inspectWhenReady(() => inspectClaudeDraft(app, cwd, expected, deadline, true), deadline);
        if (!target.reason) return $.CFEqual(draft.window, target.window) ? result("opened", "folder_selected") : blocked("draft_changed");
        if (target.loading || ["folder_mismatch", "prompt_unavailable", "send_unavailable", "trust_button_disabled"].includes(target.reason)) continue;
        return stop(target.reason);
      }
      progress.panel = sheet;
      movedAt ??= Date.now();
      if (progress.opened) continue;
      const go = inspectWhenReady(() => goToPanel(app, draft, sheet), deadline);
      if (go === false || go && !asked) return stop("dialog_present");
      if (asked && !confirmed) {
        const field = go && inspectWhenReady(() => identified(go, "AXTextField", "PathTextField", deadline), deadline);
        if (!field) continue;
        if (composed(inspectWhenReady(() => readAttribute(field, "AXValue"), deadline)) !== parent) {
          if (!samePanel()) return stop("folder_panel_changed");
          $.AXUIElementSetAttributeValue(field, "AXValue", $(parent));
          continue;
        }
        if (readAttribute(field, "AXFocused") !== true) {
          $.AXUIElementSetAttributeValue(field, "AXFocused", $.NSNumber.numberWithBool(true));
          continue;
        }
        if (!samePanel()) return stop("folder_panel_changed");
        pressKey(36, 0);
        confirmed = true;
        previous = undefined;
        continue;
      }
      if (go) continue;
      const choice = inspectWhenReady(() => folderRow(sheet, deadline), deadline);
      if (choice?.reason) return stop(choice.reason);
      if (!choice || choice.path === previous) {
        if (asked || Date.now() - movedAt < 2000) continue;
        const place = jumped ? null : inspectWhenReady(() => sidebarPlace(sheet, deadline), deadline);
        if (!samePanel()) return stop("folder_panel_changed");
        jumped = true;
        if (place && $.AXUIElementSetAttributeValue(place.outline, "AXSelectedRows", $.NSArray.arrayWithObject(place.row)) === 0) {
          previous = undefined;
          movedAt = Date.now();
          continue;
        }
        pressKey(5, Number($.kCGEventFlagMaskCommand) | Number($.kCGEventFlagMaskShift));
        asked = true;
        continue;
      }
      if (previous && !choice.path.startsWith(previous + "/")) return stop("folder_panel_changed");
      if (!samePanel() || folderPath(choice.element) !== choice.path) return stop("folder_panel_changed");
      if (choice.path === cwd) {
        const actions = Ref();
        if ($.AXUIElementCopyActionNames(choice.element, actions) !== 0 || !ObjC.deepUnwrap(actions[0]).includes("AXOpen")) return stop("folder_open_unavailable");
        const status = $.AXUIElementPerformAction(choice.element, "AXOpen");
        if (![0, -25205, -25202, -25204].includes(status)) return stop("folder_open_failed");
        progress.opened = true;
      } else {
        const selected = $.NSArray.arrayWithObject(choice.row);
        if ($.AXUIElementSetAttributeValue(choice.list, "AXSelectedChildren", selected) !== 0) return stop("folder_navigation_failed");
        previous = choice.path;
        movedAt = Date.now();
      }
    }
    return stop();
  }

  const result = (status, reason) => JSON.stringify({ status, reason });
  const blocked = reason => result("blocked", reason);
  const cwd = composed(argv[0]), nonce = argv[1], mode = argv[2], pid = Number(argv[3]), appPath = argv[4];
  if (![5, 6].includes(argv.length) || argv.length === 6 && !/^\/[^\x00-\x1f]+$/.test(argv[5]) || !["send", "trust", "preflight", "resume", "select"].includes(mode)
      || !/^\d{1,10}$/.test(argv[3]) || !/^\/(?:[^/\x00-\x1f]+\/)*[^/\x00-\x1f]+\.app$/.test(appPath)
      || !/^\/(?:[^/\x00-\x1f]+\/)*[^/\x00-\x1f]+$/.test(cwd) || /\/\.{1,2}(?:\/|$)/.test(cwd)
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce)) return blocked("invalid_arguments");
  let expected = "[Codex Bridge " + nonce + "] Reply only READY. Do not use tools or change files.";
  let attempted;
  try {
    ObjC.import("Cocoa");
    ObjC.import("CoreGraphics");
    if (argv.length === 6) {
      const prompt = $.NSString.stringWithContentsOfFileEncodingError(argv[5], 4, null);
      if (prompt.isNil() || !prompt.js.endsWith("Bridge request " + nonce + "]")) return blocked("prompt_unverified");
      expected = compact(prompt.js);
    }
    ObjC.bindFunction("AXIsProcessTrusted", ["unsigned char", []]);
    ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
    ObjC.bindFunction("AXUIElementCreateSystemWide", ["id", []]);
    ObjC.bindFunction("AXUIElementCopyElementAtPosition", ["int", ["id", "float", "float", "id*"]]);
    ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]]);
    ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id*"]]);
    ObjC.bindFunction("AXUIElementSetAttributeValue", ["int", ["id", "id", "id"]]);
    ObjC.bindFunction("AXUIElementCopyActionNames", ["int", ["id", "id*"]]);
    ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
    if (!$.AXIsProcessTrusted()) return blocked("accessibility_required");
    const bundle = "com.anthropic.claudefordesktop";
    const preflight = mode === "preflight" || mode === "resume";
    if (pid === 0) return preflight ? result("ready", "desktop_not_running") : blocked("app_unverified");
    const running = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (running.isNil() || running.bundleIdentifier.js !== bundle || composed(running.bundleURL.path.js) !== composed(appPath)) return blocked("app_unverified");
    const app = $.AXUIElementCreateApplication(pid);
    const choosing = mode === "select";
    const deadline = Date.now() + (preflight ? 10000 : choosing ? 45000 : 20000);
    if (preflight) {
      return inspectWhenReady(() => {
        const view = inspectClaudeWindow(app, deadline);
        if (view.reason) return blocked(view.reason);
        if (view.dialog) {
          if (mode !== "resume") return blocked("dialog_present");
          const dialog = inspectTrustDialog(view, cwd, expected);
          return dialog.trust ? result("opened", "existing_trust_dialog") : blocked(dialog.reason);
        }
        const { reason, matched } = checkDraftText(view.controls, mode === "resume" ? expected : null);
        if (matched) return result("opened", "existing_handshake");
        return reason ? blocked(reason) : result("ready", "no_unsent_draft");
      }, deadline);
    }
    const allowTrust = mode === "trust";
    const inspect = () => inspectWhenReady(() => inspectClaudeDraft(app, cwd, expected, deadline, allowTrust, choosing), deadline);
    let accepted, lastReason;
    do {
      const draft = inspect();
      if (draft.reason) {
        if (draft.reason === "inspection_timeout" && lastReason) break;
        if (!((allowTrust || choosing) && draft.loading)
            && !["window_unavailable", "prompt_unavailable", "handshake_mismatch", "send_unavailable", "trust_button_disabled"].includes(draft.reason)) return blocked(draft.reason);
        lastReason = draft.reason;
        delay(0.2);
        continue;
      }
      if (choosing) return selectLocalFolder(app, draft, pid, deadline);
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
            || composed(readAttribute(current.path, "AXValue") || label(current.path)) !== cwd) return blocked("draft_changed");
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
