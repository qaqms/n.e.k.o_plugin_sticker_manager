// Run with: node tests/hosted_ui_regression.cjs --node-modules <dev node_modules>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const moduleFlag = process.argv.indexOf("--node-modules");
const moduleRoot = moduleFlag >= 0 ? process.argv[moduleFlag + 1] : null;
const devRequire = moduleRoot
  ? createRequire(path.join(path.resolve(moduleRoot), "__hosted_ui_tests__.cjs"))
  : require;
const ts = devRequire("typescript");

function environment(options = {}) {
  const frames = new Map();
  const scrollCalls = [];
  let frameId = 0;
  let activeRunner = null;
  const scroll = { scrollLeft: 0, scrollTop: 0 };
  const document = {
    scrollingElement: scroll,
    documentElement: scroll,
    getElementById: (id) => ({
      scrollIntoView: (settings) => scrollCalls.push({ anchor: id, settings }),
      focus: (settings) => scrollCalls.push({ focus: id, settings }),
      querySelector: () => ({
        focus: (settings) => scrollCalls.push({ focus: `${id}/button`, settings }),
      }),
    }),
  };
  const window = {
    innerWidth: options.width || 1280,
    scrollX: 0,
    scrollY: 0,
    scrollTo(x, y) {
      this.scrollX = scroll.scrollLeft = x;
      this.scrollY = scroll.scrollTop = y;
      scrollCalls.push({ x, y });
    },
    requestAnimationFrame(callback) {
      const id = ++frameId;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
  };
  const kit = {
    useState(initial) {
      const runner = activeRunner;
      const index = runner.cursor++;
      if (!runner.hooks[index]) {
        runner.hooks[index] = { value: typeof initial === "function" ? initial() : initial };
      }
      const hook = runner.hooks[index];
      return [
        hook.value,
        (next) => {
          const value = typeof next === "function" ? next(hook.value) : next;
          if (!Object.is(value, hook.value)) {
            hook.value = value;
            runner.dirty = true;
          }
          return value;
        },
      ];
    },
    useRef(initial) {
      return kit.useState(() => ({ current: initial }))[0];
    },
    useEffect(effect, dependencies) {
      const runner = activeRunner;
      const index = runner.cursor++;
      const previous = runner.hooks[index];
      const changed = !previous || !dependencies ||
        dependencies.some((value, slot) => !Object.is(value, previous.dependencies[slot]));
      if (!changed) return;
      const hook = { dependencies, cleanup: previous?.cleanup };
      runner.hooks[index] = hook;
      runner.effects.push(() => {
        if (hook.cleanup) hook.cleanup();
        hook.cleanup = effect();
      });
    },
    useConfirm: () => options.confirm || (async () => true),
    useElementSize: () => ({ width: options.width || 1280, height: 900 }),
  };
  for (const name of [
    "Accordion", "Alert", "Button", "Card", "Checkbox", "Divider", "EmptyState",
    "Field", "Inline", "Input", "KeyValue", "Page", "Progress", "Section",
    "SegmentedControl", "Select", "Slider", "Stack", "StatusBadge", "Switch",
    "Tabs", "Text", "Textarea",
  ]) {
    kit[name] = function UiComponent() {};
    Object.defineProperty(kit[name], "name", { value: name });
  }
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((value) => value !== null && value !== false),
  });
  const preview = {
    primeStickerPreview: () => {},
    useStickerPreview: () => ({
      preview: "data:image/png;base64,cHJldmlldw==",
      loading: false,
      boxRef: { current: null },
      retry: () => {},
      onError: () => {},
    }),
  };
  const sandbox = {
    console: { ...console, warn: () => {} },
    Error,
    window,
    document,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    FileReader: class {
      readAsDataURL() {
        this.result = "data:application/octet-stream;base64,cHJldmlldw==";
        this.onload();
      }
    },
    h,
    Fragment: "fragment",
  };
  const context = vm.createContext(sandbox);
  const modules = new Map();
  const load = (relative) => {
    let filename = path.resolve(root, relative);
    if (!path.extname(filename)) {
      filename = fs.existsSync(`${filename}.tsx`) ? `${filename}.tsx` : `${filename}.ts`;
    }
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const source = fs.readFileSync(filename, "utf8");
    const compiled = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React,
        jsxFactory: "h",
        jsxFragmentFactory: "Fragment",
      },
    }).outputText;
    const requireModule = (specifier) => {
      if (specifier === "@neko/plugin-ui") return kit;
      const resolved = path.resolve(path.dirname(filename), specifier);
      if (resolved === path.resolve(root, "ui/preview") && !options.realPreview) return preview;
      return load(resolved);
    };
    vm.runInContext(`(function(require, module, exports) { ${compiled}\n})`, context, {
      filename,
    })(requireModule, module, module.exports);
    return module.exports;
  };
  return {
    kit,
    load,
    window,
    scrollCalls,
    sandbox,
    runner(render) {
      const runner = { hooks: [], cursor: 0, effects: [], dirty: false, value: null };
      runner.render = () => {
        for (let attempt = 0; attempt < 20; attempt++) {
          activeRunner = runner;
          runner.cursor = 0;
          runner.dirty = false;
          runner.value = render();
          activeRunner = null;
          for (const effect of runner.effects.splice(0)) effect();
          if (!runner.dirty) return runner.value;
        }
        throw new Error("Hook mock did not settle");
      };
      runner.unmount = () => {
        for (const hook of runner.hooks) if (hook?.cleanup) hook.cleanup();
      };
      return runner;
    },
    flushFrames() {
      for (let guard = 0; frames.size && guard < 10; guard++) {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback());
      }
      assert.equal(frames.size, 0);
    },
  };
}

function walk(node, predicate) {
  if (!node || typeof node !== "object") return [];
  const found = predicate(node) ? [node] : [];
  return found.concat((node.children || []).flatMap((child) => walk(child, predicate)));
}

function text(node) {
  if (typeof node === "string") return node;
  return node && typeof node === "object" ? (node.children || []).map(text).join("") : "";
}

function button(node, label) {
  const result = walk(node, (item) =>
    (item.type === "button" || item.type.name === "Button") && text(item) === label,
  )[0];
  assert.ok(result, `Missing button: ${label}`);
  return result;
}

function surface(call = async () => ({ result: {} })) {
  return {
    state: {
      active_zone: "z1",
      zones: [{ id: "z1", name: "One" }, { id: "z2", name: "Two" }],
      stickers: [
        { id: "s1", zone: "z1", group: "g1", desc: "Original", tags: ["tag"] },
        { id: "s2", zone: "z2", group: "g2", desc: "Other" },
      ],
      groups: [
        { name: "g1", zone: "z1", count: 1 },
        { name: "g2", zone: "z2", count: 1 },
      ],
    },
    api: { call, refresh: async () => {} },
    t: (_key, params = {}) => (params.defaultValue || _key).replace(
      /\{([^}]+)\}/g, (match, key) => params[key] === undefined ? match : String(params[key]),
    ),
  };
}

test("action errors preserve host messages and translate complete error codes", async () => {
  const env = environment();
  const { extractCode, callAction } = env.load("ui/shared.ts");
  assert.equal(extractCode("action: UI action 'set_eagerness' is not a plugin entry"),
    "action: UI action 'set_eagerness' is not a plugin entry");
  assert.equal(extractCode("config_unavailable"), "config_unavailable");
  assert.equal(extractCode("action: config_unavailable"), "config_unavailable");
  assert.equal(extractCode("Network request failed"), "Network request failed");
  const denied = Object.assign(new Error("action: UI action was not found"), {
    code: "PLUGIN_UI_ACTION_NOT_FOUND",
  });
  await assert.rejects(callAction(surface(async () => { throw denied; }), "preview", {}),
    /plugin_ui_action_not_found/);
  const original = new Error("action: Connection closed");
  await assert.rejects(callAction(surface(async () => { throw original; }), "switch", {}),
    (error) => error === original);
});

async function settle() {
  for (let step = 0; step < 20; step++) await Promise.resolve();
}

function largeSurface(call, count = 201) {
  const props = surface(call);
  props.state.stickers = Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    zone: "z1",
    group: "g1",
    desc: `Item ${index}`,
    tags: [],
  }));
  props.state.groups[0].count = count;
  return props;
}

test("narrow panels replace the gallery with detail and restore its exact scroll", () => {
  const env = environment({ width: 700 });
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  node = runner.render();
  env.flushFrames();
  env.window.scrollTo(11, 987);
  walk(node, (item) => item.type.name === "CategorySection")[0].props.onOpen("s1");
  node = runner.render();
  env.flushFrames();
  assert.equal(walk(node, (item) => item.type.name === "CategorySection").length, 0);
  assert.equal(walk(node, (item) => item.type.name === "AwarenessCard").length, 0);
  const detail = walk(node, (item) => item.type.name === "FocusCard")[0];
  assert.equal(detail.props.row.id, "s1");
  assert.equal(detail.props.layout, "page");
  assert.equal(env.window.scrollY, 0);
  detail.props.onExit();
  node = runner.render();
  env.flushFrames();
  assert.equal(walk(node, (item) => item.type.name === "FocusCard").length, 0);
  assert.equal(walk(node, (item) => item.type.name === "CategorySection").length, 1);
  assert.equal(env.window.scrollX, 11);
  assert.equal(env.window.scrollY, 987);
  assert.ok(env.scrollCalls.some((call) => call.anchor === "sticker-tile-s1"));
  assert.ok(env.scrollCalls.some((call) => call.focus === "sticker-open-s1"));
});

test("wide panels show detail beside the gallery without moving the scroll position", () => {
  const env = environment({ width: 1280 });
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  node = runner.render();
  env.window.scrollTo(0, 640);
  walk(node, (item) => item.type.name === "CategorySection")[0].props.onOpen("s1");
  node = runner.render();
  env.flushFrames();
  const detail = walk(node, (item) => item.type.name === "FocusCard")[0];
  assert.equal(detail.props.layout, "side");
  assert.equal(walk(node, (item) => item.type.name === "CategorySection").length, 1);
  assert.equal(walk(node, (item) => item.type.name === "CategorySection")[0].props.activeId, "s1");
  assert.equal(env.window.scrollY, 640);
  assert.ok(env.scrollCalls.some((call) => call.focus === "sticker-focus-back/button"));
  detail.props.onExit();
  node = runner.render();
  env.flushFrames();
  assert.equal(walk(node, (item) => item.type.name === "FocusCard").length, 0);
  assert.equal(env.window.scrollY, 640);
  assert.ok(env.scrollCalls.some((call) => call.focus === "sticker-open-s1"));
});

test("detail preserves search and selection; changing zones clears old focus and selection", () => {
  const env = environment();
  const { useLibraryModel } = env.load("ui/library_model.ts");
  const runner = env.runner(() => useLibraryModel(surface()));
  let model = runner.render();
  model.setQuery("Original");
  model.toggleSelected("s1");
  model.openFocus("s1");
  model = runner.render();
  model.closeFocus();
  model = runner.render();
  assert.equal(model.query, "Original");
  assert.deepEqual(Array.from(model.selected), ["s1"]);
  model.openFocus("s1");
  model = runner.render();
  model.setViewZone("z2");
  model = runner.render();
  assert.equal(model.view, "z2");
  assert.equal(model.focus, "");
  assert.deepEqual(Array.from(model.selected), []);
});

test("removing the focused row returns to the gallery without a ghost detail", () => {
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  node = runner.render();
  walk(node, (item) => item.type.name === "CategorySection")[0].props.onOpen("s1");
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "FocusCard").length, 1);
  props.state = { ...props.state, stickers: props.state.stickers.filter((row) => row.id !== "s1") };
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "FocusCard").length, 0);
});

test("failed saves keep the draft; cancel and reopening reload the current row", async () => {
  const env = environment();
  const { FocusCard } = env.load("ui/components/focus_card.tsx");
  const props = surface(async () => { throw new Error("update_failed"); });
  const detailProps = { surface: props, row: props.state.stickers[0], onExit: () => {} };
  const runner = env.runner(() => FocusCard(detailProps));
  let node = runner.render();
  button(node, "编辑").props.onClick();
  node = runner.render();
  const input = walk(node, (item) => item.type.name === "Input" && item.props.value === "Original")[0];
  input.props.onChange("Unsubmitted draft");
  node = runner.render();
  await button(node, "保存").props.onClick();
  node = runner.render();
  assert.ok(walk(node, (item) => item.type.name === "Input")
    .some((item) => item.props.value === "Unsubmitted draft"));
  assert.equal(walk(node, (item) => item.type.name === "Alert").length, 1);
  button(node, "取消").props.onClick();
  node = runner.render();
  detailProps.row = { ...detailProps.row, desc: "Server value" };
  node = runner.render();
  button(node, "编辑").props.onClick();
  node = runner.render();
  assert.ok(walk(node, (item) => item.type.name === "Input")
    .some((item) => item.props.value === "Server value"));
});

test("failed deletes do not close detail; pending actions block duplicate requests", async () => {
  let exits = 0;
  let calls = 0;
  let rejectRequest;
  const env = environment();
  const { FocusCard } = env.load("ui/components/focus_card.tsx");
  const props = surface(() => {
    calls++;
    return new Promise((_resolve, reject) => { rejectRequest = reject; });
  });
  const runner = env.runner(() => FocusCard({
    surface: props,
    row: props.state.stickers[0],
    onExit: () => exits++,
  }));
  let node = runner.render();
  const remove = button(node, "删除").props.onClick;
  const pending = remove();
  await Promise.resolve();
  node = runner.render();
  assert.ok(walk(node, (item) => item.type.name === "Button").every((item) => item.props.disabled));
  await remove();
  assert.equal(calls, 1);
  rejectRequest(new Error("remove_failed"));
  await pending;
  node = runner.render();
  assert.equal(exits, 0);
  assert.equal(walk(node, (item) => item.type.name === "Alert").length, 1);
  assert.equal(button(node, "删除").props.disabled, false);
});

test("raw DOM length values use explicit CSS units rather than React-only numeric pixels", () => {
  const lengths = new Set([
    "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "gap",
    "top", "right", "bottom", "left", "borderRadius", "fontSize", "padding",
    "paddingTop", "paddingBottom", "margin", "marginTop", "marginBottom",
  ]);
  const filenames = [
    "ui/components/focus_card.tsx",
    "ui/components/sticker_tile.tsx",
    "ui/components/category_section.tsx",
  ];
  for (const filename of filenames) {
    const source = ts.createSourceFile(
      filename, fs.readFileSync(path.join(root, filename), "utf8"), ts.ScriptTarget.Latest, true,
    );
    const check = (node) => {
      if (ts.isPropertyAssignment(node) && lengths.has(node.name.getText(source))) {
        const value = node.initializer;
        if (ts.isNumericLiteral(value)) {
          assert.equal(Number(value.text), 0, `${filename}: ${node.getText(source)} lacks CSS units`);
        }
      }
      ts.forEachChild(node, check);
    };
    check(source);
  }
});

test("the selected original image jumps ahead of queued thumbnails and stale tasks are skipped", async () => {
  const calls = [];
  const pending = new Map();
  const env = environment({ realPreview: true });
  const { useStickerPreview } = env.load("ui/preview.ts");
  const props = surface((_action, args) => {
    calls.push(args.id);
    return new Promise((resolve) => pending.set(args.id, resolve));
  });
  const previewRunner = (id, auto, kind) => {
    const runner = env.runner(() => useStickerPreview(props, id, auto, kind));
    runner.render();
    return runner;
  };
  const first = previewRunner("first", true, "thumb");
  const second = previewRunner("second", true, "thumb");
  const stale = previewRunner("stale", true, "thumb");
  previewRunner("last", true, "thumb");
  previewRunner("original", true, "full");
  stale.unmount();
  assert.deepEqual(calls, ["first", "second"]);
  const finish = (id) => pending.get(id)({ result: {
    mime: "image/png", chunk_base64: "cHJldmlldw==", done: true,
  } });
  const settle = async () => {
    for (let step = 0; step < 12; step++) await Promise.resolve();
  };
  finish("first");
  await settle();
  assert.equal(calls[2], "original");
  finish("second");
  await settle();
  assert.equal(calls[3], "last");
  finish("original");
  finish("last");
  await settle();
  assert.equal(calls.includes("stale"), false);
  first.unmount();
  second.unmount();
});

test("category creation and ZIP upload freeze the browsed target zone", async () => {
  const calls = [];
  let releaseChunk;
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "import_upload_start") return { result: { session: "test", chunk_bytes: 1 } };
    if (action === "import_upload_chunk") await new Promise((resolve) => { releaseChunk = resolve; });
    return { result: { imported: 1 } };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  model.setViewZone("z2");
  model.setNewName("New category");
  model = runner.render();
  await model.createCategory();
  assert.equal(calls.find((call) => call.action === "group_create").args.zone, "z2");
  model = runner.render();
  const upload = model.importZip({ name: "test.zip", size: 1, slice: () => ({}) });
  await settle();
  model.setViewZone("z1");
  runner.render();
  releaseChunk();
  await upload;
  assert.equal(calls.find((call) => call.action === "import_upload_finish").args.zone, "z2");
  assert.match(runner.render().libraryNote, /Two/);
});

test("a chunk that times out is re-sent with the same seq and the upload completes", async () => {
  const calls = [];
  let failures = 1;
  const props = surface(async (action, args, options) => {
    calls.push({ action, args, options });
    if (action === "import_upload_start") return { result: { session: "s", chunk_bytes: 1 } };
    if (action === "import_upload_chunk" && args.seq === 1 && failures > 0) {
      failures -= 1;
      throw new Error("Hosted surface request timed out");
    }
    return { result: { imported: 1 } };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  await runner.render().importZip({ name: "big.zip", size: 3, slice: () => ({}) });
  const chunks = calls.filter((call) => call.action === "import_upload_chunk");
  assert.deepEqual(chunks.map((call) => call.args.seq), [0, 1, 1, 2]);
  assert.ok(chunks.every((call) => call.options && call.options.timeoutMs >= 60000));
  assert.equal(calls.at(-1).action, "import_upload_finish");
  assert.equal(calls.some((call) => call.action === "import_upload_abort"), false);
});

test("a definite chunk rejection is not retried and frees the staged upload", async () => {
  const calls = [];
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "import_upload_start") return { result: { session: "s", chunk_bytes: 1 } };
    if (action === "import_upload_chunk" && args.seq === 1) {
      throw new Error("Plugin 'sticker_manager' entry 'import_upload_chunk' execution failed: upload_seq_gap");
    }
    return { result: {} };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  await runner.render().importZip({ name: "big.zip", size: 3, slice: () => ({}) });
  await settle();
  assert.deepEqual(calls.filter((call) => call.action === "import_upload_chunk").map((call) => call.args.seq), [0, 1]);
  assert.equal(calls.at(-1).action, "import_upload_abort");
  assert.equal(calls.at(-1).args.session, "s");
  assert.equal(calls.some((call) => call.action === "import_upload_finish"), false);
});

test("uploadChunk gives up after a bounded number of attempts", async () => {
  const env = environment();
  const { uploadChunk } = env.load("ui/library_model.ts");
  let attempts = 0;
  const waits = [];
  const props = surface(async () => { attempts += 1; throw new Error("Hosted surface request timed out"); });
  await assert.rejects(uploadChunk(props, "s", 0, "AA==", async (ms) => { waits.push(ms); }), /timed out/);
  assert.equal(attempts, 4);
  assert.deepEqual(waits, [500, 1000, 1500]);
});

test("multi-image collection freezes the zone even if the browsing view changes", async () => {
  const calls = [];
  const env = environment();
  let runner;
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "add_batch" && calls.length === 1) {
      runner.render().setViewZone("z2");
      runner.render();
    }
    return { result: { results: args.images.map((_image, index) => ({
      note: "sticker_added", id: `new-${calls.length}-${index}`,
    })) } };
  });
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  runner = env.runner(() => useModel(props));
  let model = runner.render();
  model.collectInto("g1");
  model = runner.render();
  await model.chooseCollectedFiles(Array.from({ length: 9 }, () => ({ size: 1 })));
  assert.deepEqual(calls.map((call) => call.args.zone), ["z1", "z1"]);
});

test("image collection uses bounded batches, accounts for duplicates, and refreshes once", async () => {
  const calls = [];
  let refreshes = 0;
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    return { result: { results: args.images.map((_image, index) =>
      index === 0 ? { code: "duplicate_image" } : { note: "sticker_added", id: `new-${calls.length}-${index}` },
    ) } };
  });
  props.api.refresh = async () => { refreshes++; };
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  const importing = runner.render().importDroppedFiles(
    Array.from({ length: 18 }, () => ({ name: "image.png", size: 1 })), "g1",
  );
  await runner.render().importDroppedFiles([{ name: "ignored.png", size: 1 }]);
  await importing;
  assert.deepEqual(calls.map((call) => call.args.images.length), [8, 8, 2]);
  assert.ok(calls.every((call) => call.action === "add_batch" && call.args.group === "g1" && call.args.zone === "z1"));
  assert.equal(refreshes, 1);
  assert.match(runner.render().libraryNote, /已收 15 · 重复跳过 3/);
});

test("large images use the ordered chunk upload channel without oversized add requests", async () => {
  const calls = [];
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "import_upload_start") return { result: { session: "image", chunk_bytes: 1024 * 1024 } };
    if (action === "import_upload_finish") return { result: { imported: 1 } };
    return { result: {} };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  await runner.render().importDroppedFiles([{ name: "large.gif", size: 3 * 1024 * 1024, slice: () => ({}) }], "g1");
  assert.equal(calls[0].args.kind, "image");
  assert.deepEqual(calls.filter((call) => call.action === "import_upload_chunk").map((call) => call.args.seq), [0, 1, 2]);
  assert.equal(calls.at(-1).args.group, "g1");
  assert.equal(calls.at(-1).args.zone, "z1");
  assert.match(runner.render().libraryNote, /已收 1/);
});

test("file drops consume browser navigation, respect busy state and route to the category", () => {
  const env = environment();
  const useFileDrop = env.load("ui/file_drop.ts").useFileDrop;
  const received = [];
  let disabled = false;
  const runner = env.runner(() => useFileDrop((files) => received.push(files), disabled));
  let prevented = 0;
  let stopped = 0;
  const files = [{ name: "one.png" }];
  const event = {
    dataTransfer: { types: ["Files"], files },
    preventDefault: () => prevented++,
    stopPropagation: () => stopped++,
  };
  runner.render().handlers.onDragEnter(event);
  assert.equal(runner.render().dragging, true);
  runner.render().handlers.onDragOver(event);
  assert.equal(event.dataTransfer.dropEffect, "copy");
  runner.render().handlers.onDrop(event);
  assert.equal(runner.render().dragging, false);
  assert.deepEqual(Array.from(received[0]), files);
  disabled = true;
  runner.render().handlers.onDragOver(event);
  assert.equal(event.dataTransfer.dropEffect, "none");
  runner.render().handlers.onDrop(event);
  assert.equal(received.length, 1);
  assert.equal(prevented, stopped);
  const Panel = env.load("ui/panel.tsx").default;
  const panelRunner = env.runner(() => Panel(surface()));
  walk(panelRunner.render(), (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  const node = panelRunner.render();
  assert.equal(typeof walk(node, (item) => item.props.className?.startsWith("sticker-browse"))[0].props.onDrop, "function");
  assert.equal(typeof walk(node, (item) => item.type.name === "CategorySection")[0].props.onDropFiles, "function");
});

test("small imported previews are reused for tiles and full images", () => {
  const env = environment({ realPreview: true });
  const { primeStickerPreview, useStickerPreview } = env.load("ui/preview.ts");
  const image = "data:image/png;base64,cHJldmlldw==";
  primeStickerPreview("new", image);
  let calls = 0;
  const props = surface(async () => { calls++; return { result: {} }; });
  for (const kind of ["thumb", "full"]) {
    const runner = env.runner(() => useStickerPreview(props, "new", true, kind));
    const state = runner.render();
    assert.equal(state.preview, image);
    assert.equal(state.loading, false);
    runner.unmount();
  }
  assert.equal(calls, 0);
});

test("large batch updates and deletes send every ID in chunks of at most 200", async () => {
  const calls = [];
  const props = largeSurface(async (action, args) => {
    calls.push({ action, ids: Array.from(args.ids) });
    return { result: { updated: args.ids.length, removed: args.ids.length, missing: [] } };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  props.state.stickers.forEach((row) => model.toggleSelected(row.id));
  model = runner.render();
  await model.runBatch({ disabled: true });
  assert.deepEqual(calls.map((call) => call.ids.length), [200, 1]);
  assert.equal(new Set(calls.flatMap((call) => call.ids)).size, 201);
  calls.length = 0;
  model = runner.render();
  await model.batchDelete();
  assert.deepEqual(calls.map((call) => call.ids.length), [200, 1]);
  assert.equal(runner.render().selected.length, 0);
});

test("a partial batch failure preserves unconfirmed and failed deletion selections", async () => {
  let callCount = 0;
  const props = largeSurface(async (_action, args) => {
    callCount++;
    if (callCount === 2) throw new Error("temporary_timeout");
    return { result: { removed: args.ids.length - 1, missing: [args.ids[0]] } };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  props.state.stickers.forEach((row) => model.toggleSelected(row.id));
  model = runner.render();
  await model.batchDelete();
  model = runner.render();
  assert.deepEqual(Array.from(model.selected), ["item-0", "item-200"]);
  assert.match(model.libraryNote, /199/);
  assert.match(model.libraryNote, /temporary_timeout/);
});

test("management locking is synchronous and refresh retries never repeat a write", async () => {
  let calls = 0;
  let release;
  const props = surface(() => {
    calls++;
    return new Promise((resolve) => { release = () => resolve({ result: {} }); });
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  const exporting = model.exportPack();
  await model.exportPack();
  await model.repair();
  assert.equal(calls, 1);
  assert.equal(runner.render().pending, "export_pack");
  release();
  await exporting;
  model = runner.render();
  props.api.call = async () => { calls++; return { result: {} }; };
  props.api.refresh = async () => { throw new Error("refresh_timeout"); };
  model.setNewName("Created once");
  model = runner.render();
  await model.createCategory();
  model = runner.render();
  assert.equal(model.refreshFailed, true);
  assert.equal(model.creating, false);
  assert.match(model.libraryNote, /刷新失败/);
  const writes = calls;
  await model.repair();
  assert.equal(calls, writes);
  props.api.refresh = async () => {};
  await model.retryRefresh();
  assert.equal(calls, writes);
  assert.equal(runner.render().refreshFailed, false);
});

test("hidden selections can be cleared and destructive confirmation names hidden items", async () => {
  let confirmation;
  const env = environment({ confirm: async (settings) => { confirmation = settings; return false; } });
  const props = largeSurface(async () => ({ result: {} }), 3);
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  props.state.stickers.forEach((row) => model.toggleSelected(row.id));
  model = runner.render();
  await model.batchDelete(2);
  assert.match(confirmation.message, /3/);
  assert.match(confirmation.message, /2.*筛选/);
  model.clearHiddenSelection(["item-1"]);
  assert.deepEqual(Array.from(runner.render().selected), ["item-1"]);
});

test("failed zone description saves keep the editor and its draft", async () => {
  const env = environment();
  const ZoneBar = env.load("ui/components/zone_bar.tsx").ZoneBar;
  const props = surface();
  const zoneProps = {
    surface: props, zones: props.state.zones, view: "z1", activeZone: "z1",
    onSetDesc: async () => false, onRename: async () => false,
  };
  const runner = env.runner(() => ZoneBar(zoneProps));
  let node = runner.render();
  button(node, "改说明").props.onClick();
  node = runner.render();
  walk(node, (item) => item.type.name === "Input")[0].props.onChange("Keep this draft");
  node = runner.render();
  await button(node, "保存").props.onClick();
  node = runner.render();
  assert.ok(walk(node, (item) => item.type.name === "Input")
    .some((item) => item.props.value === "Keep this draft"));
  assert.ok(button(node, "取消"));
});

test("zone management and category descriptions expand without hiding the image grid", () => {
  const env = environment();
  const ZoneBar = env.load("ui/components/zone_bar.tsx").ZoneBar;
  const CategorySection = env.load("ui/components/category_section.tsx").CategorySection;
  const props = surface();
  const zoneNode = env.runner(() => ZoneBar({
    surface: props, zones: props.state.zones, view: "z2", activeZone: "z1",
  })).render();
  const zoneMenu = walk(zoneNode, (item) => item.type === "details")[0];
  assert.equal(zoneMenu.props.open, undefined);
  assert.ok(button(zoneMenu, "新建收藏区"));
  assert.ok(button(zoneMenu, "改说明"));
  assert.equal(walk(zoneMenu, (item) => item.type.name === "Button")
    .some((item) => text(item).includes("让猫娘用这个区")), false);
  assert.ok(button(zoneNode, "让猫娘用这个区"));
  const categoryProps = {
    surface: props,
    section: { name: "One", group: "g1", desc: "Long category description", editable: true,
      total: 1, rows: [props.state.stickers[0]] },
    selected: [], descEditing: "", collectBusy: false, selecting: false,
  };
  const categoryRunner = env.runner(() => CategorySection(categoryProps));
  let categoryNode = categoryRunner.render();
  // 2026-12-04 改版：编辑说明 / 删分类 / 添加图片收进标题行的“⋯”菜单，说明仍直接摆出来。
  const kebab = walk(categoryNode, (item) => item.type === "details");
  assert.equal(kebab.length, 1);
  assert.equal(kebab[0].props.className, "sticker-kebab");
  assert.equal(kebab[0].props.open, undefined);
  const description = walk(categoryNode, (item) => item.props.className === "sticker-category-desc")[0];
  assert.match(text(description), /Long category description/);
  assert.ok(button(kebab[0], "编辑说明"));
  assert.ok(button(kebab[0], "删分类"));
  assert.ok(button(kebab[0], "添加图片"));
  let removed = 0;
  categoryProps.onRemoveCategory = () => { removed++; };
  categoryNode = categoryRunner.render();
  const opened = { removed: false, removeAttribute(name) { if (name === "open") this.removed = true; } };
  button(categoryNode, "删分类").props.onClick({ currentTarget: { closest: () => opened } });
  assert.equal(removed, 1);
  assert.equal(opened.removed, true);
  assert.equal(walk(categoryNode, (item) => text(item) === "全选本组" && item.type.name === "Button").length, 0);
  assert.equal(walk(categoryNode, (item) => item.type.name === "StickerTile").length, 1);
  categoryProps.selecting = true;
  categoryNode = categoryRunner.render();
  assert.ok(button(categoryNode, "全选本组"));
  assert.equal(walk(categoryNode, (item) => item.type.name === "StickerTile")[0].props.selecting, true);
});

test("preview retry is explicit, protects double clicks and recovers decode failures", async () => {
  let calls = 0;
  const props = surface(async () => {
    calls++;
    if (calls === 1) throw new Error("temporary_timeout");
    return { result: { mime: "image/png", chunk_base64: "cHJldmlldw==", done: true } };
  });
  const env = environment({ realPreview: true });
  const hook = env.load("ui/preview.ts").useStickerPreview;
  const runner = env.runner(() => hook(props, "retry-image", true));
  runner.render();
  await settle();
  let model = runner.render();
  assert.equal(model.preview, "");
  assert.equal(calls, 1);
  model.retry();
  model.retry();
  runner.render();
  await settle();
  model = runner.render();
  assert.equal(calls, 2);
  assert.match(model.preview, /^data:image\/png/);
  model.onError();
  model = runner.render();
  assert.equal(model.preview, "");
  model.retry();
  runner.render();
  await settle();
  assert.equal(calls, 3);
  assert.match(runner.render().preview, /^data:image\/png/);
  runner.unmount();
});

test("reopening a detail joins the same unfinished original-image request", async () => {
  let calls = 0;
  let finish;
  const props = surface(() => {
    calls++;
    return new Promise((resolve) => { finish = resolve; });
  });
  const env = environment({ realPreview: true });
  const hook = env.load("ui/preview.ts").useStickerPreview;
  const first = env.runner(() => hook(props, "shared-image", true));
  first.render();
  first.unmount();
  const reopened = env.runner(() => hook(props, "shared-image", true));
  reopened.render();
  assert.equal(calls, 1);
  finish({ result: { mime: "image/png", chunk_base64: "cHJldmlldw==", done: true } });
  await settle();
  assert.match(reopened.render().preview, /^data:image\/png/);
  reopened.unmount();
});

test("a successful detail save exits edit mode even when refresh fails", async () => {
  let writes = 0;
  let reports = 0;
  const props = surface(async () => { writes++; return { result: {} }; });
  props.api.refresh = async () => { throw new Error("refresh_timeout"); };
  const env = environment();
  const FocusCard = env.load("ui/components/focus_card.tsx").FocusCard;
  const runner = env.runner(() => FocusCard({
    surface: props, row: props.state.stickers[0], onExit: () => {},
    onRefreshFailed: () => reports++,
  }));
  let node = runner.render();
  button(node, "编辑").props.onClick();
  node = runner.render();
  walk(node, (item) => item.type.name === "Input")[1].props.onChange("New meaning");
  node = runner.render();
  await button(node, "保存").props.onClick();
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "Input").length, 0);
  assert.equal(reports, 1);
  assert.equal(button(node, "编辑").props.disabled, true);
  props.api.refresh = async () => {};
  await button(node, "重新刷新").props.onClick();
  assert.equal(writes, 1);
  assert.equal(button(runner.render(), "编辑").props.disabled, false);
});

test("detail save sends only changed fields so untouched ones stay open to auto labeling", async () => {
  const calls = [];
  const props = surface(async (action, args) => { calls.push({ action, args }); return { result: {} }; });
  const env = environment();
  const FocusCard = env.load("ui/components/focus_card.tsx").FocusCard;
  const runner = env.runner(() => FocusCard({ surface: props, row: props.state.stickers[0], onExit: () => {} }));
  let node = runner.render();
  button(node, "编辑").props.onClick();
  node = runner.render();
  await button(node, "保存").props.onClick();
  assert.equal(calls.length, 0);
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "Input").length, 0);
  button(node, "编辑").props.onClick();
  node = runner.render();
  walk(node, (item) => item.type.name === "Input")[1].props.onChange("New meaning");
  node = runner.render();
  await button(node, "保存").props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((call) => call.args))), [{ id: "s1", caption: "New meaning" }]);
});

test("labeling progress, tile badges and suggestion actions follow the queue state", async () => {
  const env = environment();
  const calls = [];
  const props = surface(async (action, args) => { calls.push({ action, args }); return { result: {} }; });
  props.state.labeling = { status: "running", queued: 3, working_id: "s1", run: { total: 5, done: 1, failed: 1 }, eta_sec: 200 };
  const control = { busy: "", note: "", run: async (op, args) => { calls.push({ action: "auto_label", args: { op, ...args } }); } };
  const Progress = env.load("ui/components/label_progress.tsx").LabelProgress;
  let node = env.runner(() => Progress({ surface: props, control, variant: "strip" })).render();
  assert.match(text(node), /正在识图 2 \/ 5/);
  assert.match(text(node), /约 3 分钟/);
  await button(node, "暂停").props.onClick();
  props.state.labeling = { status: "paused", reason: "quota", queued: 3, run: { total: 5, done: 2 } };
  node = env.runner(() => Progress({ surface: props, control, variant: "strip" })).render();
  assert.match(text(node), /免费额度用完/);
  assert.equal(walk(node, (item) => item.type.name === "Button" && text(item) === "继续").length, 0);
  props.state.labeling = { status: "finished", failed_total: 2, run: { total: 5, done: 3, failed: 2 } };
  node = env.runner(() => Progress({ surface: props, control, variant: "strip", onShowFailed: () => {} })).render();
  assert.match(text(node), /3 张成功，2 张失败/);
  await button(node, "重试失败的").props.onClick();
  props.state.labeling = { status: "idle" };
  assert.equal(env.runner(() => Progress({ surface: props, control, variant: "strip" })).render(), null);
  assert.deepEqual(calls.map((call) => call.args.op), ["pause", "retry_failed"]);

  const StickerTile = env.load("ui/components/sticker_tile.tsx").StickerTile;
  const badge = (row) => walk(env.runner(() => StickerTile({ surface: props, row })).render(),
    (item) => String(item.props?.className || "").startsWith("sticker-tile-label"))[0];
  assert.equal(text(badge({ id: "a", label_state: "queued" })), "排队");
  assert.equal(text(badge({ id: "b", label_state: "failed" })), "失败");
  assert.equal(text(badge({ id: "c", label_state: "done", auto_fields: ["caption"] })), "自动");
  assert.equal(badge({ id: "d" }), undefined);

  const FocusCard = env.load("ui/components/focus_card.tsx").FocusCard;
  props.state.labeling = { status: "idle" };
  const row = { id: "s1", zone: "z1", desc: "x", caption: "y", auto_fields: ["caption"], suggested_group: "g1" };
  node = env.runner(() => FocusCard({ surface: props, row, onExit: () => {} })).render();
  assert.match(text(node), /模型建议放到「g1」/);
  assert.match(text(node), /自动/);
  calls.length = 0;
  await button(node, "移过去").props.onClick();
  await button(env.runner(() => FocusCard({ surface: props, row, onExit: () => {} })).render(), "重新识别").props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((call) => [call.action, call.args]))), [
    ["update", { id: "s1", group: "g1" }],
    ["auto_label", { op: "one", sticker_id: "s1" }],
  ]);
});

test("image buttons and named checkboxes are siblings with guarded disabled handlers", () => {
  const env = environment();
  const StickerTile = env.load("ui/components/sticker_tile.tsx").StickerTile;
  let opens = 0;
  let selections = 0;
  const props = surface();
  const tileProps = {
    surface: props, row: props.state.stickers[0], disabled: true, selecting: false,
    onOpen: () => opens++, onToggleSelect: () => selections++,
  };
  const runner = env.runner(() => StickerTile(tileProps));
  assert.equal(walk(runner.render(), (item) => item.type === "input").length, 0);
  tileProps.selecting = true;
  let node = runner.render();
  const imageButton = walk(node, (item) => item.type === "button")[0];
  const checkbox = walk(node, (item) => item.type === "input")[0];
  assert.equal(imageButton.props.id, "sticker-open-s1");
  assert.match(imageButton.props["aria-label"], /Original/);
  assert.match(checkbox.props["aria-label"], /Original/);
  assert.equal(walk(imageButton, (item) => item.type === "input").length, 0);
  imageButton.props.onClick();
  checkbox.props.onChange();
  assert.equal(opens, 0);
  assert.equal(selections, 0);
  tileProps.disabled = false;
  node = runner.render();
  walk(node, (item) => item.type === "button")[0].props.onClick();
  assert.equal(opens, 0);
  assert.equal(selections, 1);
  tileProps.selecting = false;
  node = runner.render();
  walk(node, (item) => item.type === "button")[0].props.onClick();
  assert.equal(opens, 1);
});

test("overview is the default view and the five module tabs switch pages", () => {
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  const navigation = walk(node, (item) => item.type.name === "SegmentedControl")[0];
  assert.equal(navigation.props.value, "overview");
  assert.deepEqual(Array.from(navigation.props.options, (option) => option.value),
    ["overview", "market", "library", "import", "settings"]);
  assert.deepEqual(Array.from(navigation.props.options, (option) => option.label),
    ["概览", "市场", "管理", "导入", "设置"]);
  assert.equal(walk(node, (item) => item.type.name === "OverviewPage").length, 1);
  assert.equal(walk(node, (item) => item.type.name === "CategorySection").length, 0);
  assert.equal(walk(node, (item) => item.type.name === "Card").length, 0);
  // 每个模块一件事：市场和导入各占一页，设置页上面是发送分组、下面是折叠的高级与诊断
  const pages = {
    market: { MarketPage: 1, ImportPage: 0, LabelProgress: 0 },
    library: { CategoryNav: 1, MarketPage: 0, LabelProgress: 1 },
    import: { ImportPage: 1, MarketPage: 0, LabelProgress: 0 },
    settings: { AwarenessCard: 2, LabelSettings: 1, Switch: 1 },
  };
  for (const [tab, components] of Object.entries(pages)) {
    walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange(tab);
    node = runner.render();
    for (const [component, count] of Object.entries(components)) {
      assert.equal(walk(node, (item) => item.type.name === component).length, count, `${tab}:${component}`);
    }
    assert.equal(walk(node, (item) => item.type.name === "OverviewPage").length, 0, tab);
  }
  assert.deepEqual(walk(node, (item) => item.type.name === "AwarenessCard").map((item) => item.props.mode),
    ["settings", "advanced"]);
});

test("the market loads its catalog only when opened, then polls a running download until it is done", async () => {
  const calls = [];
  let refreshes = 0;
  let polls = 0;
  let lastJob = null;
  const pack = { id: "official", name: "官方表情包", version: 1, bytes: 1000, count: 190, groups: 22, status: "available", cover: "data:image/webp;base64,AA" };
  const running = { id: "official", name: "官方表情包", version: 1, state: "downloading", done: 400, total: 1000, speed: 200, routes: ["gitee.com"], error: "", summary: {} };
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "market_list") return { result: { packs: [pack], via: "gitee.com", job: lastJob } };
    if (action === "market_install") return { result: { job: (lastJob = running) } };
    if (action === "market_status") {
      polls += 1;
      lastJob = polls < 2 ? running : { ...running, state: "done", done: 1000, summary: { imported: 190, duplicates: 0 } };
      return { result: { job: lastJob } };
    }
    return { result: {} };
  });
  props.api.refresh = async () => { refreshes += 1; };
  const env = environment();
  const { useMarketModel, MARKET_POLL_MS } = env.load("ui/market_model.ts");
  let active = false;
  const runner = env.runner(() => useMarketModel(props, active));
  runner.render();
  await settle();
  assert.equal(calls.length, 0);
  active = true;
  runner.render();
  await settle();
  let model = runner.render();
  assert.deepEqual(calls.map((call) => call.action), ["market_list"]);
  assert.equal(model.packs[0].id, "official");
  assert.equal(model.via, "gitee.com");
  await model.install("official");
  model = runner.render();
  assert.equal(calls.at(-1).args.pack, "official");
  assert.equal(model.job.state, "downloading");
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, MARKET_POLL_MS + 50));
    await settle();
    model = runner.render();
  }
  assert.equal(model.job.state, "done");
  assert.match(model.note, /收进 190 张/);
  assert.equal(refreshes, 1);
  assert.equal(calls.filter((call) => call.action === "market_list").length, 2);
});

test("a finished download marks its card installed even when the follow-up catalog refresh times out", async () => {
  // 2026-12-05 实机：装完后的目录刷新报「Hosted surface request timed out」，卡片还挂着
  // 「下载并导入」，又被点了一遍，同一套整包重下。
  let lists = 0;
  let polls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const pack = { id: "marisa", name: "魔理沙表情包", version: 1, bytes: 1000, status: "available" };
  const running = { id: "marisa", name: "魔理沙表情包", version: 1, state: "downloading", done: 400, total: 1000, speed: 200, routes: [], error: "", summary: {} };
  const props = surface(async (action) => {
    if (action === "market_list") {
      lists += 1;
      if (lists > 1) throw new Error("Hosted surface request timed out");
      return { result: { packs: [pack], via: "gitee.com", job: null } };
    }
    if (action === "market_install") return { result: { job: running } };
    if (action === "market_status") {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      polls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight -= 1;
      return { result: { job: polls < 2 ? running : { ...running, state: "done", done: 1000, summary: { imported: 165, duplicates: 0 } } } };
    }
    return { result: {} };
  });
  props.api.refresh = async () => undefined;
  const env = environment();
  const { useMarketModel, MARKET_POLL_MS } = env.load("ui/market_model.ts");
  const runner = env.runner(() => useMarketModel(props, true));
  runner.render();
  await settle();
  let model = runner.render();
  await model.install("marisa");
  model = runner.render();
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, MARKET_POLL_MS + 80));
    await settle();
    model = runner.render();
  }
  assert.equal(model.job.state, "done");
  assert.equal(lists, 2);
  assert.equal(model.packs[0].status, "installed");
  assert.equal(model.error, "", "a failed refresh after a good load is not a hard error");
  assert.match(model.note, /已导入/);
  assert.equal(maxInFlight, 1, "status polls never overlap");
});

test("market cards offer resume and discard for a paused pack and show progress for the running one", () => {
  const env = environment();
  const { MarketPage } = env.load("ui/components/market_page.tsx");
  const props = surface();
  const actions = [];
  const model = {
    packs: [
      { id: "a", name: "A", version: 1, bytes: 1000, status: "paused", partial: 250 },
      { id: "b", name: "B", version: 2, bytes: 1000, status: "update", installed_version: 1 },
      { id: "c", name: "C", version: 1, bytes: 1000, status: "installed" },
    ],
    via: "raw.githubusercontent.com", loading: false, loaded: true, error: "", note: "", busy: "", job: null,
    refresh() {}, install: (id) => actions.push(["install", id]), pause() {}, discard: (id) => actions.push(["discard", id]),
  };
  let node = env.runner(() => MarketPage({ surface: props, model })).render();
  button(node, "继续下载（已下 25%）").props.onClick();
  button(node, "删掉已下的").props.onClick();
  button(node, "更新到 v2").props.onClick();
  assert.deepEqual(actions.map((a) => a.join(":")), ["install:a", "discard:a", "install:b"]);
  assert.match(text(node), /已安装|目录来源：raw.githubusercontent.com/);
  model.job = { id: "a", name: "A", version: 1, state: "downloading", done: 500, total: 1000, speed: 2048, routes: ["gitee.com", "ghfast.top"], error: "", summary: {} };
  node = env.runner(() => MarketPage({ surface: props, model })).render();
  assert.match(text(node), /50% · 500 B \/ 1000 B · 2 KB\/s/);
  assert.match(text(node), /线路：gitee.com、ghfast.top/);
  assert.equal(button(node, "暂停").props.disabled, false);
  assert.equal(button(node, "更新到 v2").props.disabled, true);
});

test("installed market cards say whether the pack is in use and can switch to it or open it", () => {
  const env = environment();
  const { MarketPage } = env.load("ui/components/market_page.tsx");
  const props = surface();
  const used = [];
  const model = {
    packs: [
      { id: "one", name: "One", version: 1, bytes: 1000, status: "installed" },
      { id: "two", name: "包二", zone: "Two", version: 1, bytes: 1000, status: "installed" },
      { id: "gone", name: "Gone", version: 1, bytes: 1000, status: "installed" },
    ],
    via: "", loading: false, loaded: true, error: "", note: "", busy: "", job: null,
    refresh() {}, install() {}, pause() {}, discard() {},
  };
  const zones = [{ id: "z1", name: "One", active: true }, { id: "z2", name: "Two", active: false }];
  const node = env.runner(() => MarketPage({
    surface: props, model, zones,
    onActivateZone: (id) => used.push(["use", id]),
    onOpenZone: (id) => used.push(["open", id]),
  })).render();
  // 状态挂在封面角上的小旗：正在用的包是绿旗，没在用和区被删掉的包都只说已安装
  const flags = walk(node, (item) => String(item.props.className || "").startsWith("sticker-market-flag"))
    .map((item) => [text(item), item.props.className]);
  assert.deepEqual(flags, [
    ["猫娘正在用", "sticker-market-flag is-using"],
    ["已安装", "sticker-market-flag"],
    ["已安装", "sticker-market-flag"],
  ]);
  assert.equal(walk(node, (item) => item.type.name === "StatusBadge").length, 0);
  button(node, "让猫娘用这套").props.onClick();
  const opens = walk(node, (item) => item.type.name === "Button" && text(item) === "在管理里查看");
  assert.equal(opens.length, 2);
  opens[1].props.onClick();
  assert.deepEqual(used.map((a) => a.join(":")), ["use:z2", "open:z2"]);
});

test("home shows the three-step guide until the active zone has usable stickers and the switch is on", async () => {
  const calls = [];
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const Overview = env.load("ui/components/overview.tsx").OverviewPage;
  const props = surface(async (action) => {
    calls.push(action);
    if (action === "market_list") return { result: { packs: [], via: "x", job: null } };
    return { result: {} };
  });
  props.state.stickers = props.state.stickers.filter((row) => row.zone !== "z1");
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  await settle();
  node = runner.render();
  let overviewProps = walk(node, (item) => item.type.name === "OverviewPage")[0].props;
  assert.equal(overviewProps.onboarding, true);
  let page = env.runner(() => Overview(overviewProps)).render();
  assert.match(text(page), /三步让猫娘在聊天里发表情包/);
  assert.equal(walk(page, (item) => item.type.name === "MarketPage").length, 1);
  assert.deepEqual(calls, ["market_list"]); // 第 1 步要挑包时首页才取目录
  // 有了能用的图但开关没开：引导还在，第 1 步收起，第 3 步给打开按钮
  props.state.stickers.push({ id: "s9", zone: "z1", group: "g1", desc: "新图" });
  node = runner.render();
  overviewProps = walk(node, (item) => item.type.name === "OverviewPage")[0].props;
  page = env.runner(() => Overview(overviewProps)).render();
  assert.equal(walk(page, (item) => item.type.name === "MarketPage").length, 0);
  assert.match(text(page), /有 1 张可用的图/);
  assert.ok(button(page, "让猫娘发表情包"));
  // 开关也开了：引导消失
  props.state.enabled = true;
  node = runner.render();
  overviewProps = walk(node, (item) => item.type.name === "OverviewPage")[0].props;
  assert.equal(overviewProps.onboarding, false);
  page = env.runner(() => Overview(overviewProps)).render();
  assert.doesNotMatch(text(page), /三步让/);
  await settle();
  assert.deepEqual(calls, ["market_list"]);
});

test("overview counts undescribed stickers and opens the missing filter in the library", () => {
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  props.state.enabled = true;
  props.state.stickers.push({ id: "s3", zone: "z1", group: "g1", desc: "IMG_0412" });
  props.state.groups[0].count = 2;
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  const Overview = env.load("ui/components/overview.tsx").OverviewPage;
  const overviewProps = walk(node, (item) => item.type.name === "OverviewPage")[0].props;
  const overview = env.runner(() => Overview(overviewProps)).render();
  assert.match(text(overview), /1 张图还没有梗义和标签/);
  button(overview, "去补描述").props.onClick();
  node = runner.render();
  const nav = walk(node, (item) => item.type.name === "CategoryNav")[0];
  assert.equal(nav.props.value, "missing");
  assert.equal(nav.props.missing, 1);
  const shown = walk(node, (item) => item.type.name === "CategorySection")
    .flatMap((item) => item.props.section.rows.map((row) => row.id));
  assert.deepEqual(shown, ["s3"]);
});

test("category navigation survives detail return and reports selections hidden by a filter", () => {
  const env = environment({ width: 700 });
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  props.state.groups.push({ name: "g3", zone: "z1", count: 1 });
  props.state.stickers.push({ id: "s3", zone: "z1", group: "g3", desc: "Third" });
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  node = runner.render();
  walk(node, (item) => item.type.name === "LibraryToolbar")[0].props.onToggleSelecting();
  node = runner.render();
  const categories = walk(node, (item) => item.type.name === "CategorySection");
  assert.equal(categories[0].props.selecting, true);
  categories[0].props.onToggleSelect("s1");
  categories[1].props.onToggleSelect("s3");
  node = runner.render();
  walk(node, (item) => item.type.name === "CategoryNav")[0].props.onChange("group:g1");
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "CategorySection").length, 1);
  assert.equal(walk(node, (item) => item.type.name === "BatchBar")[0].props.hiddenCount, 1);
  walk(node, (item) => item.type.name === "LibraryToolbar")[0].props.onToggleSelecting();
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "BatchBar").length, 0);
  walk(node, (item) => item.type.name === "CategorySection")[0].props.onOpen("s1");
  node = runner.render();
  walk(node, (item) => item.type.name === "FocusCard")[0].props.onExit();
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "CategoryNav")[0].props.value, "group:g1");
});

test("malformed batch acknowledgements preserve every unconfirmed selection", async () => {
  const props = largeSurface(async () => ({ result: { removed: 200, missing: [] } }), 201);
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  props.state.stickers.forEach((row) => model.toggleSelected(row.id));
  model = runner.render();
  await model.batchDelete();
  model = runner.render();
  assert.deepEqual(Array.from(model.selected), ["item-200"]);
  assert.match(model.libraryNote, /invalid_batch_result/);
});

// 2026-12-04 改版：设置改完即存——数字框在 change（失焦或回车）时提交，输入过程只改草稿。
function cooldownInput(node) {
  return walk(node, (item) => item.type === "input" && item.props.type === "number")[0];
}
function typeCooldown(node, value) {
  cooldownInput(node).props.onInput({ target: { value } });
}
function commitCooldown(node, value) {
  cooldownInput(node).props.onChange({ target: { value } });
}

test("send cooldown saves numeric zero on commit and blocks duplicate saves while pending", async () => {
  const calls = [];
  let finish;
  const props = surface((action, args) => {
    calls.push({ action, args: { ...args } });
    return new Promise((resolve) => { finish = resolve; });
  });
  props.state.config = { cooldown_sec: 20 };
  props.state.awareness = { min_interval_sec: 0 };
  const env = environment();
  const AwarenessCard = env.load("ui/components/awareness_card.tsx").AwarenessCard;
  const runner = env.runner(() => AwarenessCard({ surface: props, mode: "settings" }));
  let node = runner.render();
  const input = cooldownInput(node);
  assert.equal(input.props.value, "20");
  assert.equal(input.props.max, 3600);
  assert.equal(walk(node, (item) => item.type.name === "Button").length, 0); // 没有“保存”按钮
  typeCooldown(node, "0");
  node = runner.render();
  assert.equal(calls.length, 0); // 打字过程中不保存
  assert.equal(cooldownInput(node).props.value, "0");
  commitCooldown(node, "0");
  commitCooldown(node, "0");
  node = runner.render();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "set_send_cooldown");
  assert.deepEqual(calls[0].args, { cooldown_sec: 0 });
  assert.equal(cooldownInput(node).props.disabled, true);
  props.state.config.cooldown_sec = 0;
  finish({ result: { cooldown_sec: 0, note: "send_cooldown_set" } });
  await settle();
  node = runner.render();
  const saved = walk(node, (item) => item.props.className === "sticker-save-note")[0];
  assert.match(text(saved), /发送冷却已保存/);
  commitCooldown(node, "0");
  assert.equal(calls.length, 1); // 和当前值一样就不再提交
});

test("invalid cooldown drafts never invoke an action and an external update refreshes the input", () => {
  const calls = [];
  const props = surface(async (...args) => { calls.push(args); return { result: {} }; });
  props.state.config = { cooldown_sec: 12.5 };
  const env = environment();
  const AwarenessCard = env.load("ui/components/awareness_card.tsx").AwarenessCard;
  const runner = env.runner(() => AwarenessCard({ surface: props, mode: "settings" }));
  let node = runner.render();
  for (const value of ["", "-1", "3601", "NaN", "Infinity"]) {
    typeCooldown(node, value);
    node = runner.render();
    assert.equal(cooldownInput(node).props["aria-invalid"], "true", value);
    assert.match(text(node), /请输入 0–3600 之间的数字/);
    commitCooldown(node, value);
    node = runner.render();
    assert.equal(calls.length, 0);
  }
  props.state.config.cooldown_sec = 60;
  node = runner.render();
  assert.equal(cooldownInput(node).props.value, "60");
  assert.equal(cooldownInput(node).props["aria-invalid"], "false");
});

test("failed cooldown save keeps the draft and allows retry", async () => {
  let calls = 0;
  const props = surface(async () => { calls++; throw new Error("config_unavailable"); });
  props.state.config = { cooldown_sec: 20 };
  const env = environment();
  const AwarenessCard = env.load("ui/components/awareness_card.tsx").AwarenessCard;
  const runner = env.runner(() => AwarenessCard({ surface: props, mode: "settings" }));
  let node = runner.render();
  typeCooldown(node, "0");
  commitCooldown(runner.render(), "0");
  await settle();
  node = runner.render();
  assert.equal(cooldownInput(node).props.value, "0");
  assert.equal(cooldownInput(node).props.disabled, false);
  assert.equal(walk(node, (item) => item.type.name === "Alert")[0].props.tone, "danger");
  commitCooldown(node, "0");
  await settle();
  assert.equal(calls, 2);
});

test("probability slider drafts while dragging and saves once on release", async () => {
  const calls = [];
  const props = surface(async (action, args) => { calls.push({ action, args }); return { result: {} }; });
  props.state.config = { probability: 0.5 };
  const env = environment();
  const AwarenessCard = env.load("ui/components/awareness_card.tsx").AwarenessCard;
  const runner = env.runner(() => AwarenessCard({ surface: props, mode: "settings" }));
  let node = runner.render();
  const range = () => walk(node, (item) => item.type === "input" && item.props.type === "range")[0];
  assert.equal(range().props.value, "50");
  range().props.onInput({ target: { value: "70" } });
  node = runner.render();
  assert.match(text(node), /70%/);
  assert.equal(calls.length, 0);
  range().props.onChange({ target: { value: "70" } });
  await settle();
  assert.equal(JSON.stringify(calls), JSON.stringify([{ action: "set_send_probability", args: { probability: 0.7 } }]));
});

test("advanced reminder and diagnostics stay collapsed below the ordinary send rows", () => {
  const env = environment();
  const AwarenessCard = env.load("ui/components/awareness_card.tsx").AwarenessCard;
  const rows = env.runner(() => AwarenessCard({ surface: surface(), mode: "settings" })).render();
  assert.equal(walk(rows, (item) => item.type === "details").length, 0);
  assert.equal(walk(rows, (item) => item.type === "input").length, 2);
  const node = env.runner(() => AwarenessCard({ surface: surface(), mode: "advanced" })).render();
  const panels = walk(node, (item) => item.type === "details");
  assert.equal(panels.length, 2);
  assert.ok(panels.every((item) => !item.props.open));
  assert.equal(walk(panels[0], (item) => item.type.name === "Slider").length, 1);
  assert.equal(walk(panels[1], (item) => item.type === "dl").length, 2);
  assert.equal(walk(node, (item) => item.type === "input").length, 0);
});

test("toolbar toggles selection mode and category creation keeps the form visible", () => {
  const env = environment();
  const Toolbar = env.load("ui/components/library_toolbar.tsx").LibraryToolbar;
  let toggles = 0;
  const props = {
    surface: surface(), query: "", selecting: false, creating: false,
    imgInputRef: { current: null }, onToggleSelecting: () => toggles++,
  };
  const runner = env.runner(() => Toolbar(props));
  let node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "Select").length, 0);
  button(node, "选择").props.onClick();
  assert.equal(toggles, 1);
  props.selecting = true;
  node = runner.render();
  assert.ok(button(node, "完成选择"));
  props.creating = true;
  node = runner.render();
  assert.ok(button(node, "创建分类"));
  const Nav = env.load("ui/components/category_nav.tsx").CategoryNav;
  const picks = [];
  let creates = 0;
  const navNode = env.runner(() => Nav({
    surface: surface(), total: 3, missing: 2, value: "",
    sections: [{ group: "g1", name: "g1", total: 1 }, { group: "", name: "未分组", total: 2 }],
    onChange: (value) => picks.push(value), onCreate: () => creates++,
  })).render();
  const items = walk(navNode, (item) => item.type === "button");
  assert.deepEqual(items.map((item) => text(item)), ["全部分类3", "g11", "未分组2", "缺描述2", "＋ 新建分类"]);
  items.forEach((item) => item.props.onClick());
  assert.deepEqual(picks, ["", "group:g1", "group:", "missing"]);
  assert.equal(creates, 1);
});

test("empty batch tags disable actions and stale clicks never dispatch a request", () => {
  const env = environment();
  const BatchBar = env.load("ui/components/batch_bar.tsx").BatchBar;
  const calls = [];
  const props = {
    surface: surface(), selected: ["s1"], hiddenCount: 0, zone: "z1",
    batchTags: "", batchGroup: "", onRun: (patch) => calls.push(patch),
  };
  for (const draft of ["", "  ", ",，、", "x".repeat(25)]) {
    props.batchTags = draft;
    const node = BatchBar(props);
    for (const name of ["加标签", "删标签"]) {
      const action = button(node, name);
      assert.equal(action.props.disabled, true);
      action.props.onClick();
    }
  }
  assert.equal(calls.length, 0);
  props.batchTags = "喜欢， 温柔";
  let node = BatchBar(props);
  assert.equal(button(node, "删标签").props.disabled, false);
  button(node, "删标签").props.onClick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tags_remove, props.batchTags);
  props.disabled = true;
  node = BatchBar(props);
  button(node, "加标签").props.onClick();
  assert.equal(calls.length, 1);
});

test("batch model rejects empty tag edits while allowing valid edits and empty-category moves", async () => {
  const calls = [];
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    return { result: { updated: args.ids.length, missing: [] } };
  });
  const env = environment();
  const useModel = env.load("ui/library_model.ts").useLibraryModel;
  const runner = env.runner(() => useModel(props));
  let model = runner.render();
  model.toggleSelected("s1");
  model = runner.render();
  for (const patch of [{}, { tags_add: " " }, { tags_remove: "，、" }, { tags_add: "x".repeat(25) }]) {
    await model.runBatch(patch);
  }
  model = runner.render();
  assert.equal(calls.length, 0);
  assert.match(model.libraryNote, /请先填写有效标签/);
  assert.deepEqual(Array.from(model.selected), ["s1"]);
  await model.runBatch({ tags_add: "温柔，温柔, 喜欢" });
  assert.equal(calls[0].args.tags_add, "温柔,喜欢");
  await model.runBatch({ group: "", tags_remove: "" });
  assert.equal(calls[1].args.group, "");
  assert.equal("tags_remove" in calls[1].args, false);
});

test("grid thumbnails are fetched in batches, with deferred and fallback items handled", async () => {
  const calls = [];
  const env = environment({ realPreview: true });
  const { useStickerPreview } = env.load("ui/preview.ts");
  const thumb = (id) => ({ id, mime: "image/jpeg", chunk_base64: Buffer.from(id).toString("base64") });
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    if (action === "preview_batch" && calls.filter((c) => c.action === "preview_batch").length === 1) {
      return { result: { items: [thumb("a"), thumb("b"), thumb("c")], missing: [], fallback: ["e"], deferred: ["d"] } };
    }
    if (action === "preview_batch") {
      return { result: { items: args.ids.map(thumb), missing: [], fallback: [], deferred: [] } };
    }
    return { result: { mime: "image/png", chunk_base64: "b3JpZw==", done: true } };
  });
  const runners = ["a", "b", "c", "d", "e"].map((id) => {
    const runner = env.runner(() => useStickerPreview(props, id, false, "thumb"));
    runner.render();
    return runner;
  });
  const settle = async () => {
    for (let round = 0; round < 6; round++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await settle();
  const batches = calls.filter((c) => c.action === "preview_batch");
  assert.deepEqual(Array.from(batches[0].args.ids), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(Array.from(batches[1].args.ids), ["d"]);
  const singles = calls.filter((c) => c.action === "preview");
  assert.deepEqual(singles.map((c) => [c.args.id, c.args.kind]), [["e", "thumb"]]);
  const values = runners.map((runner) => runner.render().preview);
  assert.equal(values[0], `data:image/jpeg;base64,${Buffer.from("a").toString("base64")}`);
  assert.equal(values[3], `data:image/jpeg;base64,${Buffer.from("d").toString("base64")}`);
  assert.equal(values[4], "data:image/png;base64,b3JpZw==");
  runners.forEach((runner) => runner.unmount());
});

test("the library grid renders tiles in pages and grows on demand", () => {
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const props = surface();
  props.state.stickers = Array.from({ length: 300 }, (_, index) => ({
    id: `p${index}`, zone: "z1", group: "g1", desc: `图 ${index}`,
  }));
  props.state.groups = [{ name: "g1", zone: "z1", count: 300 }];
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("library");
  node = runner.render();
  const section = () => walk(node, (item) => item.type.name === "CategorySection")[0];
  assert.equal(section().props.limit, 120);
  assert.equal(section().props.section.rows.length, 300);
  button(node, "显示更多（还有 180 张）").props.onClick();
  node = runner.render();
  assert.equal(section().props.limit, 240);
  button(node, "显示更多（还有 60 张）").props.onClick();
  node = runner.render();
  assert.equal(section().props.limit, 300);
  assert.equal(walk(node, (item) => item.type.name === "Button" && text(item).startsWith("显示更多")).length, 0);
});

test("the master switch lives on the settings tab and the overview hero toggles it in one click", async () => {
  const calls = [];
  const env = environment();
  const Panel = env.load("ui/panel.tsx").default;
  const Overview = env.load("ui/components/overview.tsx").OverviewPage;
  const props = surface(async (action, args) => {
    calls.push({ action, args });
    return { result: {} };
  });
  props.state.enabled = false;
  props.state.lanlan = "YUI";
  const runner = env.runner(() => Panel(props));
  let node = runner.render();
  const switches = () => walk(node, (item) => item.type.name === "Switch");
  assert.equal(switches().length, 0);
  assert.equal(walk(node, (item) => item.type.name === "StatusBadge")[0].props.label, "发表情包已关闭");
  walk(node, (item) => item.type.name === "OverviewPage")[0].props.onToggleEnabled(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.find((c) => c.action === "switch").args.enabled, true);
  props.state.enabled = true;
  node = runner.render();
  assert.equal(walk(node, (item) => item.type.name === "StatusBadge")[0].props.label, "YUI 发表情包中");
  // 主卡上的电源按钮：开着时再点一下就关掉
  const overviewProps = walk(node, (item) => item.type.name === "OverviewPage")[0].props;
  assert.equal(overviewProps.onboarding, false);
  const page = env.runner(() => Overview(overviewProps)).render();
  const power = walk(page, (item) => item.type === "button" && item.props.role === "switch")[0];
  assert.equal(power.props["aria-checked"], "true");
  power.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.filter((c) => c.action === "switch").at(-1).args.enabled, false);
  walk(node, (item) => item.type.name === "SegmentedControl")[0].props.onChange("settings");
  node = runner.render();
  assert.equal(switches().length, 1);
  assert.equal(switches()[0].props.label, "YUI 发表情包");
});
