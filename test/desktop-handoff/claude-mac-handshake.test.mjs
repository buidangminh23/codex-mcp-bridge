import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import executeHandshake from "../../src/claude-desktop-handshake.cjs";

const script = fileURLToPath(new URL("../../src/claude-desktop-handshake.cjs", import.meta.url));
const cwd = "/tmp/Project One";
const nonce = "52bb6b69-23a9-4e4a-89a6-ef8ebcb0fbb0";
const handshake = "[Codex Bridge " + nonce + "] Reply only READY. Do not use tools or change files.";
const bundle = "com.anthropic.claudefordesktop";

const mainApp = "/Applications/Claude.app";

function simulate(modify = () => {}, input = [cwd, nonce], instance = ["457", mainApp]) {
  const argv = [input[0], input[1], input[2] ?? "send", ...input.slice(3), ...instance];
  const code = { AXRole: "AXRadioButton", AXTitle: "Code", AXValue: 1 };
  const folder = { AXRole: "AXPopUpButton", AXDescription: "Folder: Project One" };
  const local = { AXRole: "AXButton", AXTitle: "Runs on: Local" };
  const prompt = { AXRole: "AXTextArea", AXDescription: "Prompt", AXEnabled: true, AXValue: handshake };
  const send = { AXRole: "AXButton", AXTitle: "Send", AXEnabled: true,
    AXPosition: { x: 240, y: 72 }, AXSize: { width: 38, height: 34 } };
  const pane = { AXRole: "AXGroup", AXChildren: [folder, local, prompt, send] };
  const web = { AXRole: "AXWebArea", AXChildren: [code, pane] };
  const window = { AXRole: "AXWindow", AXMinimized: false, AXChildren: [web] };
  const app = { AXWindows: [window] };
  const process = { processIdentifier: 457, bundleIdentifier: { js: bundle }, bundleURL: { path: { js: "/Applications/Claude.app" } } };
  const actions = [];
  const events = [];
  const keys = [];
  const state = { code, folder, local, prompt, send, pane, web, window, app, process, trusted: true, actionResult: () => 0 };
  modify(state);
  let time = 0;
  const raw = executeHandshake(argv, {
    ObjC: { import() {}, bindFunction() {}, deepUnwrap: value => value }, Ref: () => [],
    Date: { now: () => time }, delay(seconds) { time += seconds * 1000; state.onDelay?.(); },
    $: Object.assign(value => value, {
      AXIsProcessTrusted: () => state.trusted, CFEqual: Object.is,
      NSRunningApplication: { runningApplicationWithProcessIdentifier: pid => ({ ...process, isNil: () => pid !== process.processIdentifier }) },
      NSWorkspace: { sharedWorkspace: { frontmostApplication: { get processIdentifier() { return state.frontmost ?? process.processIdentifier; } } } },
      AXUIElementCreateApplication: pid => pid === process.processIdentifier ? app : null,
      NSString: { stringWithContentsOfFileEncodingError: (file, encoding) => {
        assert.equal(encoding, 4);
        return { js: state.promptFiles?.[file], isNil: () => state.promptFiles?.[file] === undefined };
      } },
      NSArray: { arrayWithObject: row => [row] },
      NSFileManager: { defaultManager: { displayNameAtPath: path => ({ js: state.shownNames?.[path] ?? (path.split("/").pop() || "Macintosh HD") }) } },
      NSNumber: { numberWithBool: value => value },
      kCGEventFlagMaskCommand: "1048576", kCGEventFlagMaskShift: "131072",
      CGEventCreateKeyboardEvent: (source, key, down) => ({ key, down }),
      CGEventSetFlags(event, flags) { event.flags = flags; },
      AXUIElementSetAttributeValue(element, name, value) {
        if (["AXValue", "AXFocused"].includes(name)) {
          assert.equal(element, state.pathField);
          element[name] = value;
          return 0;
        }
        if (name === "AXSelectedRows") {
          assert.equal(element, state.outline);
          return state.choosePlace(value[0]);
        }
        assert.equal(name, "AXSelectedChildren");
        assert.equal(element, state.list);
        assert.deepEqual(value, [state.parentRow]);
        return state.navigate();
      },
      AXUIElementCopyAttributeValue(element, name, output) {
        time += state.elapse?.() ?? 0;
        const error = state.readError?.(element, name);
        if (error) return error;
        if (!(name in element)) return -25205;
        output[0] = ["AXParent", "AXMenuBar", "AXURL"].includes(name) ? element[name] : { js: element[name] };
        return 0;
      },
      NSMutableData: { dataWithLength() { const bytes = {}; return { bytes, mutableBytes: bytes }; } },
      NSValue: { valueWithBytesObjCType: bytes => bytes },
      AXValueGetValue(value, kind, bytes) {
        if (!value.js) return false;
        bytes[kind === 1 ? "pointValue" : "sizeValue"] = value.js;
        return true;
      },
      AXUIElementCreateSystemWide: () => ({}),
      AXUIElementCopyElementAtPosition(root, x, y, output) {
        output[0] = state.hit ?? (x === 92 ? state.trustButton : send);
        return state.hitError ?? 0;
      },
      AXUIElementCopyActionNames(element, output) {
        output[0] = element === state.leaf ? state.leafActions ?? ["AXOpen"]
          : element === send && state.sendActions ? state.sendActions : ["AXPress"];
        return 0;
      },
      CGPointMake: (x, y) => ({ x, y }),
      CGWindowListCopyWindowInfo: () => state.windows ?? [
        { kCGWindowOwnerPID: 457, kCGWindowNumber: 671, kCGWindowLayer: 0, kCGWindowBounds: { X: 0, Y: 0, Width: 300, Height: 120 } },
      ],
      kCGSessionEventTap: 1, kCGEventLeftMouseDown: 1, kCGEventLeftMouseUp: 2, kCGMouseButtonLeft: 0, kCGMouseEventClickState: 1,
      CGEventSourceButtonState: () => Boolean(state.mouseDown),
      kCGMouseEventWindowUnderMousePointer: 91, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent: 92,
      CGEventCreateMouseEvent: (source, type, point, button) => ({ type, point, button }),
      CGEventSetIntegerValueField(event, field, value) { event[field] = value; },
      CGEventPost(tap, event) {
        if (event.key) {
          assert.equal(tap, 1);
          if (event.down) {
            keys.push([event.key, event.flags]);
            state.onKey?.(event.key);
          }
          return;
        }
        events.push({ tap, ...event });
        if (event.type === 2) {
          const element = event.point.x === 92 ? state.trustButton : send;
          actions.push({ element, action: "buttonClick" });
          if (state.actionResult(element)) throw new Error("unconfirmed");
        }
      },
      AXUIElementPerformAction(element, action) {
        if (action === "AXRaise") {
          assert.equal(element, window);
          state.raises = (state.raises ?? 0) + 1;
          state.onRaise?.();
          return 0;
        }
        actions.push({ element, action });
        return state.actionResult(element);
      },
    }),
  });
  for (const [index, action] of actions.entries()) {
    if (argv[2] === "select") {
      if ([state.cancelPanel, state.closeGoTo].includes(action.element)) {
        assert.equal(action.action, "AXPress");
        continue;
      }
      assert.equal(action.element, index ? state.leaf : state.openItem);
      assert.equal(action.action, index ? "AXOpen" : "AXPress");
      assert.ok(index < 2);
      continue;
    }
    assert.equal(action.element, state.trustButton && !index ? state.trustButton : send);
    assert.equal(action.action, action.element === state.trustButton || state.sendActions && !state.sendActions.includes("AXPress") ? "buttonClick" : "AXPress");
  }
  assert.deepEqual(events, actions.filter(a => a.action === "buttonClick").flatMap(a =>
    [1, 2].map(type => ({ tap: 1, type, point: a.element === send ? { x: 259, y: 89 } : { x: 92, y: 37 }, button: 0, 1: 1, 91: 671, 92: 671 }))));
  assert.doesNotMatch(raw, /Project One|private|Codex Bridge/i);
  return { ...JSON.parse(raw), actions: actions.length, ...(keys.length ? { keys } : {}) };
}

function workspaceDialog(state) {
  state.directory = { AXRole: "AXStaticText", AXValue: cwd };
  state.trustButton = { AXRole: "AXButton", AXTitle: "Trust workspace", AXEnabled: true,
    AXPosition: { x: 12, y: 20 }, AXSize: { width: 160, height: 34 } };
  state.cancel = { AXRole: "AXButton", AXTitle: "Cancel", AXEnabled: true };
  state.dialog = {
    AXRole: "AXGroup", AXSubrole: "AXApplicationDialog", AXTitle: "Trust this workspace?",
    AXChildren: [state.directory, state.trustButton, state.cancel],
  };
  state.window.AXChildren = [state.dialog];
  state.actionResult = element => {
    if (element === state.trustButton) state.window.AXChildren = [state.web];
    return 0;
  };
}

function macModeGroup(s) {
  s.claude = { AXRole: "AXRadioButton", AXTitle: "Claude", AXValue: "", AXSelected: false, AXKeyShortcutsValue: "Alt+Meta+ArrowLeft" };
  s.code.AXValue = "";
  s.code.AXSelected = false;
  s.mode = { AXRole: "AXRadioGroup", AXTitle: "Mode", AXChildren: [s.claude, s.code] };
  s.web.AXChildren = [s.mode, s.pane];
  s.prompt.AXValue += "\n";
  s.send.AXKeyShortcutsValue = "Enter";
  s.sendActions = ["AXShowMenu", "AXScrollToVisible"];
}

function folderPicker(s) {
  macModeGroup(s);
  s.folder.AXDescription = "Folder: Previous";
  s.openItem = { AXRole: "AXMenuItem", AXTitle: "Open Folder…", AXMenuItemCmdChar: "O", AXEnabled: true };
  s.fileMenu = { AXRole: "AXMenu", AXChildren: [s.openItem] };
  s.app.AXMenuBar = { AXChildren: [{ AXTitle: "File", AXChildren: [s.fileMenu] }] };
  const row = el => ({ AXRole: "AXGroup", AXChildren: [el] });
  const cell = path => ({ AXRole: "AXTextField", AXValue: path.split("/").pop(), AXURL: { isFileURL: true, path: { js: path } } });
  s.parentRow = row(cell("/tmp"));
  s.leaf = cell(cwd);
  s.list = { AXRole: "AXList", AXChildren: [row(cell("/tmp-other")), s.parentRow, row(cell("/other/Project One"))] };
  s.sheet = { AXRole: "AXSheet", AXIdentifier: "open-panel", AXTitle: "select folder for local session",
    AXChildren: [{ AXRole: "AXBrowser", AXChildren: [s.list] }] };
  s.navigate = () => { s.list.AXChildren.push(row(s.leaf)); return 0; };
  s.actionResult = element => {
    if (element === s.openItem) {
      s.window.AXChildren.push(s.sheet);
      return 0;
    }
    s.window.AXChildren = [s.web];
    s.folder.AXDescription = "Folder: Project One";
    return -25205;
  };
}

it("selects the exact file URL in the native local folder sheet without clicking Trust or Send", () => {
  const argv = [cwd, nonce, "select"];
  const result = { status: "opened", reason: "folder_selected", actions: 2 };
  assert.deepEqual(simulate(folderPicker, argv), result);
  assert.deepEqual(simulate(s => { folderPicker(s); s.navigate(); }, argv), result);
  assert.deepEqual(simulate(s => {
    folderPicker(s);
    s.pane.AXChildren = s.pane.AXChildren.filter(c => c !== s.folder);
    const act = s.actionResult;
    s.actionResult = el => { if (el === s.leaf) s.pane.AXChildren.push(s.folder); return act(el); };
  }, argv), result);
});

function elsewherePicker(s, place = "sheet") {
  folderPicker(s);
  s.list.AXChildren = [{ AXRole: "AXGroup", AXChildren: [
    { AXRole: "AXTextField", AXValue: "Win_Dev", AXURL: { isFileURL: true, path: { js: "/Volumes/Win_Dev" } } }] }];
  s.cancelPanel = { AXRole: "AXButton", AXIdentifier: "CancelButton" };
  s.sheet.AXChildren.push(s.cancelPanel);
  s.pathField = { AXRole: "AXTextField", AXIdentifier: "PathTextField", AXValue: "/Volumes", AXFocused: false };
  s.closeGoTo = { AXRole: "AXButton", AXIdentifier: "CloseButton" };
  s.goTo = { AXRole: "AXSheet", AXIdentifier: "GoToWindow", AXChildren: [{ AXRole: "AXGroup", AXChildren: [s.pathField, s.closeGoTo] }] };
  s.cancelled = 0;
  const holder = () => place === "app" ? s.app.AXWindows : place === "window" ? s.window.AXChildren : s.sheet.AXChildren;
  const close = () => { const list = holder(); const at = list.indexOf(s.goTo); if (at >= 0) list.splice(at, 1); };
  s.onKey = key => {
    if (key === 5) return holder().push(s.goTo);
    assert.equal(s.pathField.AXValue, "/tmp");
    assert.equal(s.pathField.AXFocused, true);
    close();
    s.navigate();
  };
  const act = s.actionResult;
  s.actionResult = element => {
    if (element === s.closeGoTo) { close(); return 0; }
    if (element === s.cancelPanel) {
      s.cancelled++;
      s.window.AXChildren = s.window.AXChildren.filter(child => child !== s.sheet);
      return 0;
    }
    return act(element);
  };
}

const goToKeys = [[5, 1179648], [36, 0]];

it("goes to the parent folder once when the panel opens somewhere else", () => {
  for (const place of ["sheet", "window", "app"]) {
    assert.deepEqual(simulate(s => elsewherePicker(s, place), [cwd, nonce, "select"]),
      { status: "opened", reason: "folder_selected", actions: 2, keys: goToKeys });
  }
  let selected = 0;
  assert.deepEqual(simulate(s => {
    elsewherePicker(s);
    s.list.AXChildren.push(s.parentRow);
    const open = s.navigate;
    s.navigate = () => ++selected === 1 ? 0 : open();
  }, [cwd, nonce, "select"]), { status: "opened", reason: "folder_selected", actions: 2, keys: goToKeys });
});

it("closes only its own folder panel after a failed selection", () => {
  const run = change => {
    let state;
    const outcome = simulate(s => { elsewherePicker(s); state = s; change(s); }, [cwd, nonce, "select"]);
    return { outcome, state };
  };
  for (const [change, reason, keys, cancelled] of [
    [s => { s.navigate = () => 0; }, "folder_path_unavailable", 2, 1],
    [s => { s.onKey = () => {}; }, "folder_path_unavailable", 1, 1],
    [s => { s.goTo.AXChildren[0].AXChildren.shift(); }, "folder_path_unavailable", 1, 1],
    [s => { const key = s.onKey; s.onKey = code => { if (code === 5) key(code); }; }, "folder_path_unavailable", 2, 1],
    [s => { s.sheet.AXChildren.push(s.goTo); }, "dialog_present", 0, 1],
    [s => { const key = s.onKey; s.onKey = code => { key(code); s.sheet.AXChildren.push({ ...s.goTo }); }; }, "dialog_present", 1, 0],
    [s => { const key = s.onKey; s.onKey = code => { key(code); s.frontmost = 777; }; }, "folder_panel_changed", 1, 0],
    [s => { const key = s.onKey; s.onKey = code => { key(code); s.prompt.AXValue = "private"; }; }, "folder_panel_changed", 1, 0],
    [s => { const key = s.onKey; s.onKey = code => { key(code); s.window.AXChildren = [s.web]; }; }, "folder_selection_cancelled", 1, 0],
  ]) {
    const { outcome, state } = run(change);
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.reason, reason, change.toString());
    assert.equal(outcome.keys?.length ?? 0, keys, change.toString());
    assert.equal(state.cancelled, cancelled, change.toString());
  }
});

function collapsedSidebar(s) {
  s.toggle = { AXRole: "AXButton", AXTitle: "Show sidebar", AXEnabled: true };
  s.web.AXChildren = [s.toggle, s.pane];
}

it("accepts the marked local draft while a collapsed sidebar hides the mode switch", () => {
  assert.deepEqual(simulate(s => { folderPicker(s); collapsedSidebar(s); }, [cwd, nonce, "select"]),
    { status: "opened", reason: "folder_selected", actions: 2 });
  assert.deepEqual(simulate(collapsedSidebar), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    s.local.AXTitle = "Environment: Local";
    s.toggle.AXTitle = "Open sidebar (Cmd+.)";
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Claude", AXValue: 0, AXSize: { width: 0, height: 24 } });
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Code", AXValue: 1, AXSize: { width: 0, height: 24 } });
  }), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    s.local.AXTitle = "Environment: Local";
    Object.assign(s.pane, { AXSubrole: "AXLandmarkRegion", AXDescription: "Primary pane" });
    const otherPane = {
      AXRole: "AXGroup", AXSubrole: "AXLandmarkRegion", AXDescription: "Secondary pane",
      AXChildren: [
        { AXRole: "AXPopUpButton", AXDescription: "Folder: Other Project" },
        { AXRole: "AXButton", AXTitle: "Environment: Local" },
        { AXRole: "AXTextArea", AXDescription: "Prompt", AXEnabled: true, AXValue: "" },
        { AXRole: "AXButton", AXTitle: "Send", AXEnabled: false },
      ],
    };
    s.web.AXChildren.push(otherPane);
  }), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  for (const change of [
    s => { s.toggle.AXTitle = "Hide sidebar"; },
    s => { s.toggle.AXEnabled = false; },
    s => { s.web.AXChildren.push({ ...s.toggle }); },
    s => { s.web.AXChildren.push({ ...s.toggle, AXTitle: "Hide sidebar" }); },
    s => { s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Claude", AXValue: 1 }); },
    s => { s.web.AXChildren.push({ ...s.code, AXValue: 0 }); },
    s => { s.local.AXTitle = "Runs on: Cloud"; },
    s => { s.folder.AXDescription = "Folder: Previous"; },
    s => { s.prompt.AXValue = "private"; },
  ]) {
    const outcome = simulate(s => { collapsedSidebar(s); change(s); });
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.actions, 0, change.toString());
  }
});

it("reports the unmet requirement when time runs out during a window read", () => {
  assert.deepEqual(simulate(s => {
    folderPicker(s);
    s.web.AXChildren = [s.pane];
    let reads = 0;
    s.elapse = () => ++reads % 7 ? 0 : 1;
  }, [cwd, nonce, "select"]), { status: "blocked", reason: "code_not_selected", actions: 0 });
  assert.deepEqual(simulate(s => { s.elapse = () => 5000; }), { status: "blocked", reason: "inspection_timeout", actions: 0 });
  assert.deepEqual(simulate(s => { s.web.AXChildren.push(...Array.from({ length: 4096 }, () => ({ AXRole: "AXGroup" }))); }),
    { status: "blocked", reason: "inspection_limit", actions: 0 });
});

function sidebarPicker(s, names = ["Recents", "tmp", "Other"]) {
  elsewherePicker(s);
  s.places = names.map(name => ({ AXRole: "AXRow", AXChildren: [{ AXRole: "AXCell", AXChildren: [{ AXRole: "AXStaticText", AXValue: name }] }] }));
  s.outline = { AXRole: "AXOutline", AXRows: s.places };
  s.sheet.AXChildren.push({ AXRole: "AXSplitGroup", AXChildren: [{ AXRole: "AXScrollArea", AXChildren: [s.outline] }] });
  s.chosen = [];
  s.choosePlace = row => { s.chosen.push(s.places.indexOf(row)); s.navigate(); return 0; };
}

it("starts from the closest sidebar place before using the keyboard", () => {
  const opened = { status: "opened", reason: "folder_selected", actions: 2 };
  let state;
  const run = (names, change = () => {}) => simulate(s => { sidebarPicker(s, names); state = s; change(s); }, [cwd, nonce, "select"]);
  assert.deepEqual(run(), opened);
  assert.deepEqual(state.chosen, [1]);
  assert.deepEqual(run(["Macintosh HD", "tmp"]), opened);
  assert.deepEqual(state.chosen, [1]);
  assert.deepEqual(run(["Macintosh HD", "Other"]), opened);
  assert.deepEqual(state.chosen, [0]);
  assert.deepEqual(run(["Tạm"], s => { s.shownNames = { "/tmp": "Tạm" }; }), opened);
  assert.deepEqual(state.chosen, [0]);
  for (const [names, change] of [
    [["Project One"]], [["tmp", "tmp"]], [["tmp"], s => { s.places[0].AXChildren[0].AXChildren[0].AXIdentifier = "xSidebarHeader"; }],
  ]) {
    assert.deepEqual(run(names, change), { ...opened, keys: goToKeys });
    assert.deepEqual(state.chosen, []);
  }
  assert.deepEqual(run(["tmp"], s => { s.choosePlace = () => 1; }), { ...opened, keys: goToKeys });
  assert.deepEqual(run(["tmp"], s => { s.choosePlace = () => 0; }), { ...opened, keys: goToKeys });
});

it("recognizes a folder shown under its localized name", () => {
  assert.deepEqual(simulate(s => {
    folderPicker(s);
    s.shownNames = { "/tmp": "Tạm" };
    s.parentRow.AXChildren[0].AXValue = "Tạm";
  }, [cwd, nonce, "select"]), { status: "opened", reason: "folder_selected", actions: 2 });
});

it("matches an accented folder in either Unicode form and still refuses a different one", () => {
  const run = (argument, shown, label = shown) => simulate(s => {
    folderPicker(s);
    const { actionResult } = s;
    s.leaf.AXValue = shown;
    s.leaf.AXURL.path.js = "/tmp/" + shown;
    s.actionResult = element => {
      const status = actionResult(element);
      if (element === s.leaf) s.folder.AXDescription = "Folder: " + label;
      return status;
    };
  }, ["/tmp/" + argument, nonce, "select"]);
  const [composed, decomposed] = ["NFC", "NFD"].map(form => "D\u1ef1 \u00e1n".normalize(form));
  for (const argument of [composed, decomposed]) {
    for (const shown of [composed, decomposed]) assert.deepEqual(run(argument, shown), { status: "opened", reason: "folder_selected", actions: 2 });
    assert.equal(run(argument, decomposed, "Du an").status, "blocked");
  }
});

it("finishes the selection when the Trust dialog replaces the composer", () => {
  const run = change => simulate(s => {
    folderPicker(s);
    const { actionResult } = s;
    workspaceDialog(s);
    s.window.AXChildren = [s.web];
    s.actionResult = element => {
      const status = actionResult(element);
      if (element === s.leaf) {
        s.window.AXChildren = [s.dialog];
        s.readError = target => target === s.prompt ? -25202 : 0;
        change(s);
      }
      return status;
    };
  }, [cwd, nonce, "select"]);
  assert.deepEqual(run(() => {}), { status: "opened", reason: "folder_selected", actions: 2 });
  assert.deepEqual(run(s => {
    s.trustButton.AXEnabled = false;
    let waits = 0;
    s.onDelay = () => { if (++waits > 3) s.trustButton.AXEnabled = true; };
  }), { status: "opened", reason: "folder_selected", actions: 2 });
  assert.deepEqual(run(s => { s.directory.AXValue = "/other/Project One"; }),
    { status: "blocked", reason: "trust_directory_unverified", actions: 2 });
});

it("reports a panel that never opened as a timeout", () => {
  assert.deepEqual(simulate(s => { folderPicker(s); s.actionResult = () => 0; }, [cwd, nonce, "select"]),
    { status: "blocked", reason: "folder_panel_timeout", actions: 1 });
});

it("does not open a picker for unverified drafts or a different File menu command", () => {
  for (const change of [
    s => { s.prompt.AXValue = "private"; },
    s => { s.local.AXTitle = "Runs on: Cloud"; },
    s => { s.openItem.AXTitle = "Open File…"; },
    s => { s.openItem.AXEnabled = false; },
    s => { s.openItem.AXMenuItemCmdChar = "F"; },
    s => { s.fileMenu.AXChildren.push({ ...s.openItem }); },
    s => { s.app.AXMenuBar.AXChildren[0].AXTitle = "Other"; },
    s => { s.frontmost = 5; },
    s => { s.mouseDown = true; },
    workspaceDialog,
  ]) {
    const outcome = simulate(s => { folderPicker(s); change(s); }, [cwd, nonce, "select"]);
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.actions, 0);
  }
});

it("refuses unrelated panels, ambiguous rows, changed paths, focus loss and cancellation", () => {
  for (const change of [
    s => { s.sheet.AXIdentifier = "save-panel"; },
    s => { s.sheet.AXTitle = "Select folder"; },
    s => { s.sheet.AXChildren.push({ AXRole: "AXSheet" }); },
    s => { s.leaf.AXURL.isFileURL = false; },
    s => { s.leaf.AXURL.path.js = "/other/Project One"; },
    s => { s.leaf.AXValue = "Other"; },
    s => { s.leafActions = ["AXPress"]; },
    s => { s.navigate = () => 1; },
    s => { const step = s.navigate; s.navigate = () => { step(); return step(); }; },
    s => { s.navigate = () => { s.window.AXChildren = [s.web]; return 0; }; },
    s => { s.onDelay = () => { s.frontmost = 777; }; },
    s => { s.onDelay = () => { s.prompt.AXValue = "private"; }; },
    s => { s.onDelay = () => { s.window.AXChildren = [s.web, { ...s.sheet }]; }; },
    s => { s.onDelay = () => { s.app.AXWindows = [{ ...s.window }]; }; },
    s => { s.onDelay = () => { s.window.AXChildren.push({ ...s.sheet }); }; },
  ]) {
    const outcome = simulate(s => { folderPicker(s); change(s); }, [cwd, nonce, "select"]);
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.actions, 1, change.toString());
  }
});

it("requires the picker to close and the marked local draft to match after one AXOpen", () => {
  for (const change of [
    s => { s.window.AXChildren.push(s.sheet); },
    s => { s.folder.AXDescription = "Folder: Previous"; },
    s => { s.folder.AXHelp = "/other/Project One"; },
    s => { s.prompt.AXValue = "private"; },
    s => { s.local.AXTitle = "Runs on: Remote"; },
    s => { s.window.AXChildren.push({ AXRole: "AXDialog", AXTitle: "Other" }); },
  ]) {
    const outcome = simulate(s => {
      folderPicker(s);
      const act = s.actionResult;
      s.actionResult = el => { const status = act(el); if (el === s.leaf) change(s); return status; };
    }, [cwd, nonce, "select"]);
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.actions, 2);
  }
});

it("binds a Mac Code mode with empty radio values to its exact mode-switch shortcut and marked composer", () => {
  assert.deepEqual(simulate(macModeGroup), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.deepEqual(simulate(s => { macModeGroup(s); workspaceDialog(s); }, [cwd, nonce, "trust"]),
    { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 });
  for (const change of [
    s => { s.mode.AXTitle = "Other"; }, s => { s.code.AXValue = 0; },
    s => { s.code.AXKeyShortcutsValue = "Alt+Meta+ArrowRight"; },
    s => { delete s.claude.AXKeyShortcutsValue; }, s => { s.claude.AXSelected = true; },
    s => { s.mode.AXChildren.push({ ...s.claude }); }, s => { s.claude.AXTitle = "Other"; },
    s => { s.prompt.AXValue += "private"; }, s => { s.local.AXTitle = "Runs on: Cloud"; },
    s => { s.hit = s.folder; }, s => { s.send.AXKeyShortcutsValue = "Other"; },
    s => { s.frontmost = 55; }, s => { s.mouseDown = true; },
  ]) {
    const outcome = simulate(s => { macModeGroup(s); change(s); });
    assert.equal(outcome.status, "blocked", change.toString());
    assert.equal(outcome.actions, 0);
  }
});

it("preflights before opening a new draft without changing any user input or modal", () => {
  const argv = [cwd, nonce, "preflight"];
  const ready = { status: "ready", reason: "no_unsent_draft", actions: 0 };
  assert.deepEqual(simulate(undefined, argv, ["0", mainApp]), { ...ready, reason: "desktop_not_running" });
  assert.deepEqual(simulate(s => { s.prompt.AXValue = ""; }, argv), ready);
  assert.deepEqual(simulate(s => { s.prompt.AXValue = "\n"; }, argv), ready);
  assert.deepEqual(simulate(s => { s.web.AXChildren = [s.code]; }, argv), ready);
  for (const change of [
    workspaceDialog,
    s => { s.trusted = false; },
    s => { s.process.processIdentifier = 458; },
    s => { s.window.AXMinimized = true; },
    s => { s.prompt.AXValue = "private"; },
    s => { s.prompt.AXValue = " "; },
    s => { s.prompt.AXValue = " \n"; },
    s => { s.prompt.AXValue = "\n\n"; },
    s => { s.prompt.AXValue = "\n"; s.prompt.AXDescription = "Other"; },
    s => { s.prompt.AXValue = "\n"; s.prompt.AXRole = "AXTextField"; },
    s => { delete s.prompt.AXValue; },
    s => { s.prompt.AXDescription = "Message"; },
  ]) {
    const result = simulate(change, argv);
    assert.equal(result.status, "blocked");
    assert.equal(result.actions, 0);
  }
});

it("uses the main window while sessions are open in their own windows", () => {
  const detached = { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXTitle: "Another session", AXMinimized: false, AXChildren: [] };
  const arrange = (extra, title = "Session \u2014 Claude") => s => { s.window.AXTitle = title; s.app.AXWindows.unshift(...extra); };
  for (const title of ["Session \u2014 Claude", "Claude"]) {
    assert.equal(simulate(arrange([detached, { ...detached, AXTitle: "Third" }], title)).status, "submitted");
  }
  for (const [extra, title] of [
    [[detached], "Unknown"], [[detached], ""],
    [[{ ...detached, AXTitle: "Copy \u2014 Claude" }]], [[{ ...detached, AXTitle: "" }]],
    [[{ ...detached, AXSubrole: "AXDialog" }]], [[{ ...detached, AXModal: true }]],
  ]) assert.deepEqual(simulate(arrange(extra, title), [cwd, nonce, "preflight"]), { status: "blocked", reason: "window_unavailable", actions: 0 });
});

it("submits the marked draft from its own pane beside another open session", () => {
  const split = (change = () => {}) => s => {
    const other = { AXRole: "AXGroup", AXSubrole: "AXLandmarkRegion", AXDescription: "Secondary pane", AXChildren: [
      { AXRole: "AXPopUpButton", AXDescription: "Folder: Other" }, { AXRole: "AXPopUpButton", AXTitle: "Environment: Local" },
      { AXRole: "AXTextArea", AXDescription: "Prompt", AXEnabled: true, AXValue: "\n" }] };
    Object.assign(s.pane, { AXSubrole: "AXLandmarkRegion", AXDescription: "Primary pane" });
    s.web.AXChildren.push(other);
    change(s, other);
  };
  assert.equal(simulate(split()).status, "submitted");
  for (const change of [
    (s, other) => { other.AXDescription = "Preview"; },
    (s, other) => { other.AXChildren[2].AXValue = "private"; },
    (s, other) => { other.AXChildren[2].AXValue = handshake; },
    s => { s.folder.AXDescription = "Folder: Other"; },
    s => { s.pane.AXChildren = s.pane.AXChildren.filter(node => node !== s.send); },
    s => { s.pane.AXChildren.push({ ...s.prompt, AXValue: "\n" }); },
  ]) {
    const result = simulate(split(change));
    assert.equal(result.status, "blocked");
    assert.equal(result.actions, 0);
  }
});

it("raises the main window once when a detached session covers Send", () => {
  const frame = (number, X, Width) => ({ kCGWindowOwnerPID: 457, kCGWindowNumber: number, kCGWindowLayer: 0, kCGWindowBounds: { X, Y: 0, Width, Height: 120 } });
  let state;
  const covered = raise => s => {
    state = s;
    s.sendActions = [];
    s.send.AXKeyShortcutsValue = "Enter";
    Object.assign(s.window, { AXPosition: { x: 0, y: 0 }, AXSize: { width: 300, height: 120 } });
    s.windows = [frame(672, 200, 90), frame(671, 0, 300)];
    s.hit = {};
    s.onRaise = () => { if (raise) { s.windows.reverse(); s.hit = null; } };
  };
  assert.deepEqual(simulate(covered(true)), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.equal(state.raises, 1);
  assert.deepEqual(simulate(covered(false)), { status: "blocked", reason: "send_target_unverified", actions: 0 });
  assert.equal(state.raises, 1);
});

it("recognizes only its own previously blocked marker when resuming a Mac composer", () => {
  const argv = [cwd, nonce, "resume"];
  const opened = { status: "opened", reason: "existing_handshake", actions: 0 };
  assert.deepEqual(simulate(undefined, argv), opened);
  assert.deepEqual(simulate(s => { s.prompt.AXValue += "\n"; }, argv), opened);
  assert.deepEqual(simulate(s => { s.prompt.AXValue = "\n"; }, argv),
    { status: "ready", reason: "no_unsent_draft", actions: 0 });
  for (const change of [
    s => { s.prompt.AXValue += " private"; },
    s => { s.prompt.AXValue = handshake.replace(nonce, nonce.replace(/^5/, "7")); },
    s => { s.pane.AXChildren.push({ ...s.prompt }); },
    s => { s.pane.AXChildren.push({ ...s.prompt, AXValue: "private" }); },
    s => { s.prompt.AXDescription = "Other"; },
    s => { workspaceDialog(s); s.directory.AXValue = "/other/Project One"; },
  ]) {
    const result = simulate(change, argv);
    assert.equal(result.status, "blocked", change.toString());
    assert.equal(result.actions, 0);
  }
});

it("resumes an exact Mac workspace alert and waits for delayed Trust on a new local draft", () => {
  const show = s => {
    workspaceDialog(s);
    s.dialog.AXSubrole = "AXApplicationAlertDialog";
  };
  assert.deepEqual(simulate(show, [cwd, nonce, "resume"]), { status: "opened", reason: "existing_trust_dialog", actions: 0 });
  assert.equal(simulate(show, [cwd, nonce, "preflight"]).reason, "dialog_present");
  const result = simulate(s => {
    s.code.AXValue = 0;
    s.onDelay = () => {
      s.onDelay = null;
      show(s);
      s.code.AXValue = 1;
    };
  }, [cwd, nonce, "trust"]);
  assert.deepEqual(result, { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 });
  const unselected = simulate(s => { s.code.AXValue = 0; }, [cwd, nonce, "trust"]);
  assert.deepEqual(unselected, { status: "blocked", reason: "code_not_selected", actions: 0 });
});

it("waits for a late Trust dialog when the marked composer arrives before the local destination controls", () => {
  const argv = [cwd, nonce, "trust"];
  const complete = { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 };
  for (const element of ["local", "folder"]) {
    for (const initial of [true, false]) {
      const result = simulate(s => {
        macModeGroup(s);
        const children = s.pane.AXChildren;
        const hide = () => { s.pane.AXChildren = children.filter(child => child !== s[element]); };
        if (initial) hide();
        let ticks = 0;
        s.onDelay = () => {
          if (++ticks === 1) hide();
          if (ticks === 4) {
            workspaceDialog(s);
            s.dialog.AXChildren = [];
          }
          if (ticks === 5) s.dialog.AXChildren = [s.directory];
          if (ticks === 6) s.dialog.AXChildren = [s.directory, s.trustButton, s.cancel];
          if (ticks === 10) s.pane.AXChildren = children;
        };
      }, argv);
      assert.deepEqual(result, complete);
    }
  }
  for (const mode of ["local", "folder"]) {
    const missing = simulate(s => { s.pane.AXChildren = s.pane.AXChildren.filter(child => child !== s[mode]); }, argv);
    assert.equal(missing.status, "blocked");
    assert.equal(missing.actions, 0);
  }
  const remote = simulate(s => {
    s.local.AXTitle = "Runs on: Cloud";
    s.onDelay = () => workspaceDialog(s);
  }, argv);
  assert.deepEqual(remote, { status: "blocked", reason: "local_mode_unverified", actions: 0 });
});

it("rescans transient Mac accessibility failures without repeating Trust or Send", () => {
  const argv = [cwd, nonce, "trust"];
  const success = { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 };
  for (const code of [-25202, -25204]) {
    assert.deepEqual(simulate(s => {
      macModeGroup(s);
      workspaceDialog(s);
      const stale = new Set([s.directory, s.prompt]);
      s.readError = element => stale.delete(element) ? code : 0;
    }, argv), success);
    assert.deepEqual(simulate(s => { s.readError = () => code; }, argv),
      { status: "blocked", reason: "accessibility_busy", actions: 0 });
  }
  assert.deepEqual(simulate(s => {
    s.prompt.AXValue = "";
    let busy = true;
    s.readError = () => busy ? -25204 : 0;
    s.onDelay = () => { busy = false; };
  }, [cwd, nonce, "preflight"]), { status: "ready", reason: "no_unsent_draft", actions: 0 });
  assert.deepEqual(simulate(s => { s.readError = () => -25211; }, argv),
    { status: "blocked", reason: "accessibility_unavailable", actions: 0 });
});

it("waits for the same Mac button to become hittable and stops if its identity or context changes", () => {
  const argv = [cwd, nonce, "trust"];
  const late = (s, change) => {
    macModeGroup(s);
    workspaceDialog(s);
    s.hitError = -25204;
    let ticks = 0;
    s.onDelay = () => {
      if (++ticks === 2) {
        s.hitError = 0;
        change?.(s);
      }
    };
  };
  assert.deepEqual(simulate(s => late(s), argv),
    { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 });
  for (const change of [
    s => { s.directory.AXValue = "/wrong"; },
    s => { s.dialog.AXChildren[1] = { ...s.trustButton }; },
    s => { s.window.AXChildren = [s.web]; },
    s => { s.frontmost = 42; },
  ]) {
    const result = simulate(s => late(s, change), argv);
    assert.equal(result.status, "blocked", change.toString());
    assert.equal(result.actions, 0);
  }
});

it("only trusts one exact workspace dialog when requested and rechecks the resulting draft", () => {
  const argv = [cwd, nonce, "trust"];
  const expected = { status: "submitted", reason: "handshake_invoked", trustConfirmed: true, actions: 2 };
  assert.deepEqual(simulate(workspaceDialog, argv), expected);
  assert.deepEqual(simulate(s => {
    workspaceDialog(s);
    s.hit = { AXRole: "AXStaticText", AXParent: s.trustButton };
  }, argv), expected);
  assert.deepEqual(simulate(s => {
    workspaceDialog(s);
    s.trustButton.AXEnabled = false;
    s.onDelay = () => { s.trustButton.AXEnabled = true; };
  }, argv), expected);
  assert.deepEqual(simulate(s => {
    workspaceDialog(s);
    s.dialog.AXRole = "AXSheet";
    delete s.dialog.AXTitle;
    s.dialog.AXChildren.push({ AXRole: "AXStaticText", AXValue: "Trust this workspace?" });
  }, argv), expected);
  assert.deepEqual(simulate(undefined, argv), { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.deepEqual(simulate(workspaceDialog), { status: "blocked", reason: "dialog_present", actions: 0 });
  for (const change of [
    s => { s.dialog.AXTitle = "Trust another workspace?"; },
    s => { s.directory.AXValue = "/other/Project One"; },
    s => { s.directory.AXValue = cwd + "/subdirectory"; },
    s => { s.directory.AXValue = "Project One"; },
    s => { s.dialog.AXChildren.push({ ...s.directory }); },
    s => { s.dialog.AXChildren.push({ ...s.trustButton }); },
    s => { s.dialog.AXChildren.pop(); },
    s => { s.trustButton.AXEnabled = false; },
    s => { s.trustButton.AXTitle = "Trust all"; },
    s => { s.hit = s.cancel; },
    s => { s.hit = { ...s.trustButton }; },
    s => { s.hit = { AXRole: "AXStaticText", AXParent: s.cancel }; },
    s => { s.hit = { AXRole: "AXGroup", AXParent: s.trustButton }; },
    s => { s.hitError = -25204; },
    s => { s.mouseDown = true; },
    s => { s.windows = []; },
    s => { s.windows = [{ kCGWindowOwnerPID: 77, kCGWindowNumber: 671, kCGWindowLayer: 0, kCGWindowBounds: { X: 0, Y: 0, Width: 300, Height: 200 } }]; },
    s => { delete s.trustButton.AXPosition; },
    s => { s.trustButton.AXSize.width = 0; },
    s => { s.trustButton.AXPosition.y = NaN; },
    s => { s.window.AXChildren.push({ ...s.dialog }); },
    s => { s.window.AXChildren.push(s.dialog.AXChildren.shift()); },
    s => { s.window.AXChildren.push(s.prompt); s.prompt.AXValue = "private"; },
    s => { s.onDelay = () => { s.directory.AXValue = "/other/Project One"; }; },
    s => { s.onDelay = () => { s.dialog.AXChildren[1] = { ...s.trustButton }; }; },
  ]) {
    const result = simulate(s => { workspaceDialog(s); change(s); }, argv);
    assert.equal(result.status, "blocked", change.toString());
    assert.equal(result.actions, 0, change.toString());
  }
  for (const change of [
    s => { s.prompt.AXValue = "private"; },
    s => { s.local.AXTitle = "Runs on: Cloud"; },
    s => { s.actionResult = () => 0; },
    s => { s.actionResult = () => { s.app.AXWindows = [{ ...s.window, AXChildren: [s.web] }]; return 0; }; },
  ]) {
    const result = simulate(s => { workspaceDialog(s); change(s); }, argv);
    assert.equal(result.status, "blocked", change.toString());
    assert.equal(result.actions, 1, change.toString());
  }
  for (const action of [() => -25204, () => { throw new Error("private"); }]) {
    assert.deepEqual(simulate(s => { workspaceDialog(s); s.actionResult = action; }, argv),
      { status: "uncertain", reason: "trust_unconfirmed", actions: 1 });
  }
});

it("only invokes the marked local Claude Code draft's own Send control once", () => {
  const expected = { status: "submitted", reason: "handshake_invoked", actions: 1 };
  assert.deepEqual(simulate(), expected);
  assert.deepEqual(simulate(s => { s.prompt.AXValue += "\n"; }), expected);
  assert.deepEqual(simulate(s => {
    s.folder.AXHelp = cwd;
    s.pane.AXChildren.push({ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 0 });
    s.send.AXEnabled = false;
    s.onDelay = () => { s.send.AXEnabled = true; };
  }), expected);
});

it("refuses invalid input, ambiguous or changed controls and unverified apps", () => {
  for (const args of [["relative", nonce], ["/tmp/../other", nonce], [cwd, "bad"], [cwd, nonce, "private"]]) {
    assert.deepEqual(simulate(undefined, args), { status: "blocked", reason: "invalid_arguments", actions: 0 });
  }
  for (const change of [
    s => { s.trusted = false; },
    s => { s.process.bundleIdentifier.js += ".helper"; },
    s => { s.process.bundleURL.path.js = "/tmp/Claude.app"; },
    s => { s.frontmost = 77; },
    s => { s.app.AXWindows.push({ ...s.window }); },
    s => { s.window.AXMinimized = true; },
    s => { s.window.AXChildren.push({ AXRole: "AXSheet" }); },
    s => { s.web.AXChildren.push({ AXRole: "AXGroup", AXSubrole: "AXDialog" }); },
    s => { s.code.AXValue = 0; },
    s => { s.prompt.AXValue += " private"; },
    s => { s.prompt.AXValue += " \n"; },
    s => { s.prompt.AXValue += "\n\n"; },
    s => { s.pane.AXChildren.push({ ...s.prompt }); },
    s => { s.pane.AXChildren.push({ ...s.send }); },
    s => { s.pane.AXChildren.push({ ...s.folder }); },
    s => { s.pane.AXChildren.push({ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 1 }); },
    s => { s.pane.AXChildren.push({ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 2, AXSelected: false }); },
    s => { s.local.AXTitle = "Runs on: Cloud"; },
    s => { s.folder.AXDescription = "Folder: Other"; },
    s => { s.folder.AXHelp = "/elsewhere/Project One"; },
    s => { s.send.AXEnabled = false; },
    s => { s.web.AXChildren.push(s.pane.AXChildren.pop()); },
    s => { s.onDelay = () => { s.prompt.AXValue = "private"; }; },
    s => { s.onDelay = () => { s.pane.AXChildren[3] = { ...s.send }; }; },
  ]) {
    const result = simulate(change);
    assert.equal(result.actions, 0, change.toString());
    assert.equal(result.status, "blocked", change.toString());
  }
});

it("does not press again after an uncertain macOS accessibility result", () => {
  for (const action of [() => -25204, () => { throw new Error("private"); }]) {
    assert.deepEqual(simulate(s => { s.actionResult = action; }), { status: "uncertain", reason: "send_unconfirmed", actions: 1 });
  }
});

it("loads via native osascript without inspecting apps for invalid input", { skip: process.platform !== "darwin" }, () => {
  const raw = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", script, cwd, "invalid"], { encoding: "utf8", timeout: 10000 });
  assert.deepEqual(JSON.parse(raw), { status: "blocked", reason: "invalid_arguments" });
});

it("blocks Send when a ticked Worktree or Cloud location sits outside the prompt container unless inside another prompt container", () => {
  assert.deepEqual(simulate(s => {
    s.web.AXChildren.push({ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 1 });
  }), { status: "blocked", reason: "worktree_unverified", actions: 0 });
  assert.deepEqual(simulate(s => {
    s.web.AXChildren.push({ AXRole: "AXButton", AXTitle: "Runs on: Cloud" });
  }), { status: "blocked", reason: "local_mode_unverified", actions: 0 });

  const addOtherPane = (s, extraInOtherPane = [], extraOutside = []) => {
    Object.assign(s.pane, { AXSubrole: "AXLandmarkRegion", AXDescription: "Primary pane" });
    const otherPane = {
      AXRole: "AXGroup", AXSubrole: "AXLandmarkRegion", AXDescription: "Secondary pane",
      AXChildren: [
        { AXRole: "AXPopUpButton", AXDescription: "Folder: Other Project" },
        { AXRole: "AXButton", AXTitle: "Runs on: Cloud" },
        { AXRole: "AXTextArea", AXDescription: "Prompt", AXEnabled: true, AXValue: "" },
        { AXRole: "AXButton", AXTitle: "Send", AXEnabled: false },
        ...extraInOtherPane,
      ],
    };
    s.web.AXChildren.push(otherPane, ...extraOutside);
  };

  assert.deepEqual(simulate(s => addOtherPane(s, [{ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 1 }])),
    { status: "submitted", reason: "handshake_invoked", actions: 1 });
  assert.deepEqual(simulate(s => addOtherPane(s, [], [{ AXRole: "AXCheckBox", AXTitle: "Worktree", AXValue: 1 }])),
    { status: "blocked", reason: "worktree_unverified", actions: 0 });
  assert.deepEqual(simulate(s => addOtherPane(s, [], [{ AXRole: "AXButton", AXTitle: "Runs on: Cloud" }])),
    { status: "blocked", reason: "local_mode_unverified", actions: 0 });
});

it("reads zero-size Claude and Code mode radios before falling back to the collapsed sidebar toggle", () => {
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Claude", AXValue: 1, AXSize: { width: 0, height: 24 } });
  }), { status: "blocked", reason: "code_not_selected", actions: 0 });
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Code", AXValue: 0, AXSize: { width: 0, height: 24 } });
  }), { status: "blocked", reason: "code_not_selected", actions: 0 });
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Claude", AXSize: { width: 0, height: 24 } });
    s.web.AXChildren.push({ AXRole: "AXRadioButton", AXTitle: "Code", AXSize: { width: 0, height: 24 } });
  }), { status: "submitted", reason: "handshake_invoked", actions: 1 });
});

it("blocks when zero-size mode radios show Claude mode only through their shortcuts", () => {
  assert.deepEqual(simulate(s => {
    collapsedSidebar(s);
    const hidden = { AXRole: "AXRadioButton", AXValue: "", AXSelected: false, AXSize: { width: 0, height: 24 } };
    s.web.AXChildren.push({ AXRole: "AXRadioGroup", AXTitle: "Mode", AXChildren: [
      { ...hidden, AXTitle: "Claude" }, { ...hidden, AXTitle: "Code", AXKeyShortcutsValue: "Alt+Meta+ArrowRight" }] });
  }), { status: "blocked", reason: "code_not_selected", actions: 0 });
});

it("keeps waiting while the app switches from Claude to Code mode", () => {
  assert.deepEqual(simulate(s => {
    const claude = { AXRole: "AXRadioButton", AXTitle: "Claude", AXValue: 1 };
    s.code.AXValue = 0;
    s.web.AXChildren.push(claude);
    s.onDelay = () => { claude.AXValue = 0; s.code.AXValue = 1; };
  }, [cwd, nonce, "trust"]), { status: "submitted", reason: "handshake_invoked", actions: 1 });
});

it("opens the folder picker in split view only from the focused marked pane", () => {
  const split = focused => s => {
    folderPicker(s);
    Object.assign(s.pane, { AXSubrole: "AXLandmarkRegion", AXDescription: "Primary pane" });
    if (focused !== undefined) s.prompt.AXFocused = focused;
    s.web.AXChildren.push({ AXRole: "AXGroup", AXSubrole: "AXLandmarkRegion", AXDescription: "Secondary pane", AXChildren: [
      { AXRole: "AXPopUpButton", AXDescription: "Folder: Other Project" }, { AXRole: "AXButton", AXTitle: "Runs on: Local" },
      { AXRole: "AXTextArea", AXDescription: "Prompt", AXEnabled: true, AXValue: "" }] });
  };
  for (const focused of [undefined, false]) {
    assert.deepEqual(simulate(split(focused), [cwd, nonce, "select"]), { status: "blocked", reason: "prompt_unavailable", actions: 0 });
  }
  assert.deepEqual(simulate(split(true), [cwd, nonce, "select"]), { status: "opened", reason: "folder_selected", actions: 2 });
});

it("waits with draft_scope_unverified loading true when the prompt pane has no Send, location or folder control yet", () => {
  assert.deepEqual(simulate(s => {
    s.pane.AXChildren = [s.prompt];
    s.web.AXChildren.push(s.folder, s.local, s.send);
    s.onDelay = () => {
      s.web.AXChildren = [s.code, s.pane];
      s.pane.AXChildren = [s.folder, s.local, s.prompt, s.send];
    };
  }, [cwd, nonce, "trust"]), { status: "submitted", reason: "handshake_invoked", actions: 1 });
});

it("submits only the exact brief stored in the private prompt file", () => {
  const file = "/private/tmp/claude-first-message/prompt.txt";
  const brief = "[From Codex · Project One · Fix]\n\n## Goal\n- Fix it.\n\n[Bridge request " + nonce + "]";
  const direct = (shown, stored = brief) => simulate(s => {
    s.prompt.AXValue = shown;
    s.promptFiles = stored === null ? {} : { [file]: stored };
  }, [cwd, nonce, "send"], ["457", mainApp, file]);
  assert.equal(direct(brief + "\n").status, "submitted");
  assert.equal(direct(brief.replaceAll("\n\n", "\n")).status, "submitted");
  for (const shown of [handshake, brief.replace("Fix it", "Delete it"), brief + " extra"]) assert.equal(direct(shown).status, "blocked");
  assert.equal(direct(brief, null).reason, "prompt_unverified");
  assert.equal(direct(brief, brief + " extra").reason, "prompt_unverified");
  assert.equal(simulate(s => { s.prompt.AXValue = brief; }).status, "blocked");
});
