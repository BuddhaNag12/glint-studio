import { CSSProperties, FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, JobEvent, Model, onJobEvents, Quality, secs, Style, System } from "./api";
import { Alert, Fit, Icon, iconOr, Tabs, useConfirm } from "./ui";
import History, { HistoryItem } from "./History";
import StyleEditor, { BLANK, copyOf, Listed } from "./Styles";

// Each built-in style's tile, made with the model itself (src/dashboard/styles/<id>.jpg).
const SAMPLES = import.meta.glob("./styles/*.jpg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const sampleOf = (id: string): string | undefined => SAMPLES[`./styles/${id}.jpg`];

const EXAMPLES = [
  "A lighthouse on a cliff at dusk, warm light in the windows",
  "A red fox curled up in fresh snow",
  "A cozy reading nook with rain on the window",
  "A tiny astronaut tending a garden on the moon",
];
const QUALITY: Record<Quality, string> = { fast: "Fast", standard: "Standard", best: "Best" };

type Body = {
  prompt: string;
  model: string;
  style?: string;
  size?: string;
  quality?: Quality;
  seed?: number;
  steps?: number;
  cfg?: number;
  negative_prompt?: string;
};
// GET /api/v1/jobs/{id}: jobs.view() plus seed and data once done.
type JobView = {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  queue_position: number;
  progress: number;
  elapsed_ms: number | null;
  steps?: number | null; // the steps it ran, for time per step
  error: { code: string; message: string } | null;
  seed?: number | null;
  data?: { b64_json?: string }[];
};
/** One prompt and the image it made, persisted by the host in SQLite. */
type Turn = Omit<JobView, "data"> & {
  chat?: string;
  body: Body;
  modelName: string;
  styleName: string;
  shape: string;
  w: number;
  h: number;
  created: number;
  image?: string; // base64 PNG
  preview?: string; // base64 JPEG while sampling; never stored
};
// Mirrors Chats.list_chats() in host/app/chats.py.
type ChatSummary = {
  id: string;
  title: string;
  model: string;
  created: number;
  updated: number;
  count: number;
  thumb_id: string | null;
};

// The page scrolls, with the composer stuck to the bottom: the newest turn is at the very end.
const toEnd = (behavior: ScrollBehavior) => requestAnimationFrame(() => document.scrollingElement?.scrollTo({ top: 1e9, behavior }));
const finished = (r: { status: string }) => ["done", "failed", "cancelled"].includes(r.status);
const FIRST = "first";
const chatOf = (t: Turn) => t.chat ?? FIRST;
const newChat = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const WIDE = "(min-width: 1200px)"; // room for the history beside the chat; narrower, it opens as a sheet

const STYLE_AURORAS: Record<string, [string, string, string]> = {
  "ai-art": ["hsla(275, 78%, 62%, 0.42)", "hsla(328, 80%, 60%, 0.34)", "hsla(215, 85%, 60%, 0.38)"],
  cartoon: ["hsla(36, 94%, 58%, 0.44)", "hsla(192, 85%, 56%, 0.36)", "hsla(342, 85%, 62%, 0.34)"],
  realistic: ["hsla(205, 45%, 56%, 0.36)", "hsla(32, 48%, 62%, 0.32)", "hsla(165, 38%, 52%, 0.30)"],
  anime: ["hsla(328, 86%, 64%, 0.44)", "hsla(252, 82%, 66%, 0.38)", "hsla(195, 88%, 60%, 0.34)"],
  "3d-render": ["hsla(195, 86%, 56%, 0.42)", "hsla(258, 76%, 64%, 0.36)", "hsla(156, 70%, 52%, 0.32)"],
  "pixel-art": ["hsla(148, 78%, 52%, 0.40)", "hsla(282, 76%, 60%, 0.36)", "hsla(46, 92%, 56%, 0.34)"],
  watercolor: ["hsla(188, 72%, 64%, 0.40)", "hsla(338, 70%, 68%, 0.34)", "hsla(44, 78%, 68%, 0.32)"],
  cinematic: ["hsla(24, 82%, 52%, 0.40)", "hsla(212, 72%, 48%, 0.38)", "hsla(260, 48%, 42%, 0.34)"],
  "lockscreen-wallpaper": ["hsla(222, 84%, 58%, 0.42)", "hsla(284, 76%, 58%, 0.36)", "hsla(172, 74%, 50%, 0.34)"],
};

function auroraFor(styleId?: string): [string, string, string] | null {
  if (!styleId) return null;
  if (STYLE_AURORAS[styleId]) return STYLE_AURORAS[styleId];
  let hash = 0;
  for (let i = 0; i < styleId.length; i++) hash = (hash * 31 + styleId.charCodeAt(i)) >>> 0;
  const h = hash % 360;
  return [
    `hsla(${h}, 76%, 60%, 0.40)`,
    `hsla(${(h + 52) % 360}, 74%, 58%, 0.34)`,
    `hsla(${(h + 140) % 360}, 72%, 56%, 0.34)`,
  ];
}

// Legacy browser IndexedDB read for one-time migration to host SQLite.
const legacyIndexedDbTurns = () =>
  new Promise<Turn[]>((ok) => {
    try {
      const open = indexedDB.open("glint-chat", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("turns", { keyPath: "id" });
      open.onerror = () => ok([]);
      open.onsuccess = () => {
        try {
          const tx = open.result.transaction("turns", "readonly");
          const req = tx.objectStore("turns").getAll();
          tx.oncomplete = () => ok((req.result as Turn[]) ?? []);
          tx.onerror = () => ok([]);
        } catch {
          ok([]);
        }
      };
    } catch {
      ok([]);
    }
  });

// Mirrors Profile in host/app/history.py: "" and null mean the default.
type Profile = {
  name: string;
  model: string;
  style: string;
  shape: string;
  quality: Quality | "";
  steps: number | null;
  cfg: number | null;
  seed: number | null;
  negative: string;
};

/** A chat: each message is a full prompt, each reply the image it made. `phone` is the paired-phone page. */
export default function Generate({ phone }: { phone?: boolean }) {
  const [models, setModels] = useState<Model[]>([]);
  const [fits, setFits] = useState<Record<string, Fit>>({});
  const [loadedModel, setLoadedModel] = useState<string | null>(null);
  const [styles, setStyles] = useState<Listed[]>([]);
  const [modelId, setModelId] = useState("");
  const [styleId, setStyleId] = useState("");
  const [shape, setShape] = useState(""); // "": the style's shape, else the model's default
  const [quality, setQuality] = useState<Quality | "">("");
  const [seed, setSeed] = useState("");
  const [steps, setSteps] = useState("");
  const [cfg, setCfg] = useState("");
  const [negative, setNegative] = useState("");
  const [prompt, setPrompt] = useState("");
  const [panel, setPanel] = useState<"" | "style" | "more">(""); // the drawer open above the prompt
  const [turns, setTurns] = useState<Turn[]>([]);
  const [chatList, setChatList] = useState<ChatSummary[]>([]);
  const [chatQuery, setChatQuery] = useState("");
  const [editing, setEditing] = useState<{ style: Style; fresh: boolean } | null>(null);
  const [full, setFull] = useState<Turn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  const [sheet, setSheet] = useState(false); // the history, on narrow screens
  const [chatId, setChatId] = useState(newChat);
  const [side, setSide] = useState<"chats" | "images">("chats");
  const live = useRef(turns);
  live.current = turns;
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const box = useRef<HTMLTextAreaElement>(null);
  const composer = useRef<HTMLDivElement>(null);

  // An open drawer closes like a menu: Esc, or a press outside the composer (not while the style editor is open).
  useEffect(() => {
    if (!panel) return;
    const close = (e: Event) => {
      if (document.querySelector("dialog[open]")) return;
      if (e.type === "keydown" ? (e as globalThis.KeyboardEvent).key === "Escape" : !composer.current?.contains(e.target as Node)) setPanel("");
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => (document.removeEventListener("keydown", close), document.removeEventListener("pointerdown", close));
  }, [panel]);
  const confirm = useConfirm();
  useEffect(() => {
    const m = matchMedia(WIDE);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);

  const loadStyles = () =>
    api<{ styles: Listed[] }>("/api/v1/styles").then(
      (r) => (setStyles(r.styles), r.styles),
      (e) => (setError(e.message), [] as Listed[]),
    );
  const loadChats = (query = chatQuery) =>
    api<{ chats: ChatSummary[] }>(`/api/v1/chats?q=${encodeURIComponent(query.trim())}`).then(
      (r) => (setChatList(r.chats), r.chats),
      () => [] as ChatSummary[],
    );
  const loadChat = (id: string, availableModels?: Model[]) =>
    api<{ id: string; model: string; turns: Turn[] }>(`/api/v1/chats/${id}`).then((c) => {
      setChatId(c.id);
      setTurns(c.turns);
      const list = availableModels ?? models;
      if (c.model && list.some((m) => m.id === c.model)) setModelId(c.model);
      for (const t of c.turns.filter((x) => !finished(x)))
        api<JobView>(`/api/v1/jobs/${t.id}`).then(
          ({ data, ...v }) => merge(t.id, { ...v, image: data?.[0]?.b64_json }),
          () => merge(t.id, { status: "failed", error: { code: "lost", message: "This one was lost when the engine restarted." } }),
        );
      toEnd("auto");
    }, (e) => setError(e.message));

  const chatQueryInit = useRef(true);
  useEffect(() => {
    let tryPrefill: { model?: string; prompt?: string } | null = null;
    try {
      const raw = sessionStorage.getItem("glint-try");
      if (raw) {
        sessionStorage.removeItem("glint-try");
        tryPrefill = JSON.parse(raw);
      }
    } catch {}
    const modelsReq = api<{ models: Model[] }>("/api/v1/models").then(
      (r) => {
        // Chat only lists models ready to run right now (installed local models, imported workflows, or cloud/remote models).
        const usable = r.models.filter((m) => m.available !== false);
        setModels(usable);
        const wanted = tryPrefill?.model && usable.some((m) => m.id === tryPrefill.model) ? tryPrefill.model : "";
        setModelId((id) => wanted || (id && usable.some((m) => m.id === id) ? id : usable[0]?.id || ""));
        if (tryPrefill?.prompt) setPrompt(tryPrefill.prompt);
        return usable;
      },
      (e) => (setError(e.message), [] as Model[]),
    );
    loadStyles();
    if (!phone) {
      api<{ models: { id: string; fit: Fit }[] }>("/api/v1/local-models")
        .then((r) => setFits(Object.fromEntries(r.models.map((m) => [m.id, m.fit]))), () => {});
      api<System>("/api/v1/system")
        .then((s) => setLoadedModel(s.engine.model.status === "loaded" ? s.engine.model.model : null), () => {});
    }
    Promise.all([modelsReq, loadChats("")]).then(async ([loadedModels, list]) => {
      if (!list.length && !localStorage.getItem("glint-chats-migrated")) {
        const legacy = await legacyIndexedDbTurns();
        const done = legacy.filter(finished).map((t) => ({
          ...t,
          chat: chatOf(t),
          created: t.created < 1e12 ? t.created * 1000 : t.created,
        }));
        if (done.length) {
          await api("/api/v1/chats/import", { method: "POST", body: JSON.stringify({ turns: done }) }).catch(() => {});
          list = await loadChats("");
        }
        try {
          localStorage.setItem("glint-chats-migrated", "1");
        } catch {}
      }
      if (!tryPrefill && list.length && !live.current.length) {
        loadChat(list[0].id, loadedModels).catch(() => {});
      }
    });
  }, []);

  useEffect(() => {
    if (chatQueryInit.current) {
      chatQueryInit.current = false;
      return;
    }
    const t = setTimeout(() => loadChats(chatQuery), chatQuery ? 200 : 0);
    return () => clearTimeout(t);
  }, [chatQuery]);

  // A finished turn never goes back to unfinished, whichever of the event and the fetch lands last.
  // The job's own `created` is in seconds; the turn keeps its ms one.
  const merge = (id: string, v: Partial<Turn>) =>
    setTurns((all) => all.map((t) => (t.id !== id || (finished(t) && !finished({ status: v.status ?? t.status })) ? t : { ...t, ...v, created: t.created })));
  const refresh = (id: string) =>
    api<JobView>(`/api/v1/jobs/${id}`).then(
      ({ data, ...v }) => {
        merge(id, { ...v, image: data?.[0]?.b64_json });
        if (finished(v)) loadChats();
      },
      () => {},
    );

  // Events carry progress and previews; the image and seed come from the job once it's done. After a
  // reconnect, catch up on every unfinished turn, since its events may have been missed.
  useEffect(
    () =>
      onJobEvents(
        ({ event, preview, ...e }: JobEvent) => {
          merge(e.id, event === "preview" ? { ...e, preview } : e);
          if (finished(e)) {
            refresh(e.id);
            if (!phone) {
              api<System>("/api/v1/system")
                .then((s) => setLoadedModel(s.engine.model.status === "loaded" ? s.engine.model.model : null), () => {});
            }
          }
        },
        () => live.current.filter((t) => !finished(t)).forEach((t) => refresh(t.id)),
      ),
    [],
  );

  const model = models.find((m) => m.id === modelId);
  const usable = styles.filter((s) => !s.models || s.models.includes(modelId));
  const style = usable.find((s) => s.id === styleId);
  const qualities = (Object.keys(QUALITY) as Quality[]).filter((q) => model?.quality[q]);
  const preset = quality ? model?.quality[quality] : undefined;
  const [minSteps, maxSteps] = model?.limits.steps ?? [];
  const [minCfg, maxCfg] = model?.limits.cfg ?? [];
  const pickModel = (id: string) => {
    setModelId(id);
    setShape("");
    setQuality("");
    setSteps("");
    setCfg("");
    if (chatList.some((c) => c.id === chatIdRef.current)) {
      api(`/api/v1/chats/${chatIdRef.current}`, { method: "PATCH", body: JSON.stringify({ model: id }) })
        .then(() => loadChats(), () => {});
    }
  };

  const send = (body: Body, m: Model, styleName: string, shapeName: string) => {
    // The frame takes the image's shape before the image exists: the shape asked for, the style's, or the model's.
    const named = shapeName || String(styles.find((s) => s.id === body.style)?.overrides.shape ?? "") || m.defaults.shape;
    const [w, h] = m.limits.sizes[named] ?? [1, 1];
    const activeChat = chatIdRef.current;
    setError(null);
    api<JobView>("/api/v1/jobs", { method: "POST", body: JSON.stringify(body) }).then(
      (job) => {
        const turn: Turn = { ...job, chat: activeChat, progress: 0, elapsed_ms: null, error: null, body, modelName: m.name, styleName, shape: shapeName, w, h, created: Date.now() };
        setTurns((all) => [...all, turn]);
        api(`/api/v1/chats/${activeChat}/turns`, { method: "POST", body: JSON.stringify(turn) })
          .then(() => loadChats(), () => {});
        toEnd("smooth");
        refresh(job.id); // in case it finished before it was in the list
      },
      (e) => setError(e.message),
    );
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!model || !prompt.trim()) return;
    const size = shape && model.limits.sizes[shape];
    const num = (v: string) => (v === "" ? undefined : Number(v));
    send(
      {
        prompt: prompt.trim(),
        model: modelId,
        style: styleId || undefined,
        size: size ? `${size[0]}x${size[1]}` : undefined,
        quality: quality || undefined,
        seed: num(seed),
        steps: num(steps),
        cfg: num(cfg),
        negative_prompt: negative.trim() || undefined,
      },
      model,
      style?.name ?? "",
      shape,
    );
    setPrompt("");
  };
  // Desktop: Enter sends, Shift+Enter is a new line. On a phone the keyboard's return is a new line.
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!phone && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  // The box grows with the prompt up to its max height, then scrolls.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [prompt]);

  const again = (t: Turn) => {
    const m = models.find((x) => x.id === t.body.model);
    if (!m) return setError(`${t.modelName} isn't available any more.`);
    send({ ...t.body, seed: undefined }, m, t.styleName, t.shape);
  };
  const edit = (t: Turn) => {
    setPrompt(t.body.prompt);
    if (models.some((m) => m.id === t.body.model)) setModelId(t.body.model);
    setStyleId(t.body.style ?? "");
    setShape(t.shape);
    box.current?.focus();
  };

  // A past image from the host's history, as a turn, so the chat's own actions work on it.
  const fromHistory = (h: HistoryItem, image?: string): Turn => {
    const m = models.find((x) => x.id === h.model);
    const sized = Object.entries(m?.limits.sizes ?? {}).find(([, [w, ht]]) => w === h.width && ht === h.height);
    return {
      id: h.id, status: "done", queue_position: 0, progress: 1, elapsed_ms: h.elapsed_ms, steps: h.steps, error: null, seed: h.seed,
      body: { prompt: h.prompt, model: h.model, style: h.style ?? undefined, steps: h.steps ?? undefined, cfg: h.cfg ?? undefined, negative_prompt: h.negative ?? undefined },
      modelName: m?.name ?? h.model, styleName: styles.find((s) => s.id === h.style)?.name ?? h.style ?? "", shape: sized?.[0] ?? "",
      w: h.width ?? 1, h: h.height ?? 1, created: h.created * 1000, image,
    };
  };
  const reuse = (h: HistoryItem) => {
    const t = fromHistory(h);
    edit(t);
    setSteps(t.body.steps?.toString() ?? "");
    setCfg(t.body.cfg?.toString() ?? "");
    setNegative(t.body.negative_prompt ?? "");
    setSeed(h.seed?.toString() ?? "");
    setSheet(false);
  };
  const made = turns.filter((t) => t.status === "done").length; // refreshes the history as images finish
  const history = (
    <History
      refresh={made}
      names={(h) => { const t = fromHistory(h); return { model: t.modelName, style: t.styleName }; }}
      onOpen={(h, image) => setFull(fromHistory(h, image))}
      onUse={reuse}
      onAgain={(h) => (setSheet(false), again(fromHistory(h)))}
    />
  );

  const num = (v: string) => (v === "" ? null : Number(v));
  const current = { model: modelId, style: styleId, shape, quality, steps: num(steps), cfg: num(cfg), seed: num(seed), negative };
  const apply = (p: Profile) => {
    const m = models.find((x) => x.id === p.model) ?? model;
    if (m && m.id !== modelId) pickModel(m.id);
    setStyleId(p.style);
    setShape(m?.limits.sizes[p.shape] ? p.shape : "");
    setQuality(p.quality && m?.quality[p.quality] ? p.quality : "");
    setSteps(p.steps?.toString() ?? "");
    setCfg(p.cfg?.toString() ?? "");
    setSeed(p.seed?.toString() ?? "");
    setNegative(p.negative);
    if (p.model && m?.id !== p.model) setError(`${p.model} isn't available, so the profile was applied to ${m?.name}.`);
  };
  const cancel = (id: string) => api(`/api/v1/jobs/${id}`, { method: "DELETE" }).catch((e) => setError(e.message));
  const shown = turns.filter((t) => chatOf(t) === chatId);
  const startChat = () => (setChatId(newChat()), setTurns([]), box.current?.focus());
  const openChat = (id: string) => {
    setSheet(false);
    loadChat(id);
  };
  const renameChat = (id: string, title: string): Promise<void> =>
    api(`/api/v1/chats/${id}`, { method: "PATCH", body: JSON.stringify({ title }) }).then(
      () => void loadChats(),
      (e) => setError(e.message),
    );
  const deleteChat = (id: string, title: string) =>
    confirm.ask({ title: "Delete this chat?", body: `"${title}" goes from Glint Studio. Its images stay under Images.`, action: "Delete chat" }).then((ok) => {
      if (!ok) return;
      api(`/api/v1/chats/${id}`, { method: "DELETE" }).then(() => {
        loadChats();
        if (id === chatId) startChat();
      }, (e) => setError(e.message));
    });
  const deleteAll = () =>
    confirm.ask({ title: "Delete all chats?", body: "Every chat goes from Glint Studio. The images stay under Images.", action: "Delete all" }).then((ok) => {
      if (!ok) return;
      api("/api/v1/chats", { method: "DELETE" }).then(() => {
        setChatList([]);
        startChat();
      }, (e) => setError(e.message));
    });
  const past = (
    <>
      <Tabs label="History" value={side} onChange={setSide} options={[["chats", "Chats"], ["images", "Images"]]} />
      {side === "chats" ? (
        <Chats
          chats={chatList}
          query={chatQuery}
          onQuery={setChatQuery}
          current={chatId}
          onOpen={openChat}
          onRename={renameChat}
          onDelete={deleteChat}
          onDeleteAll={deleteAll}
        />
      ) : (
        history
      )}
    </>
  );

  return (
    <div className={wide ? "gen wide" : "gen"}>
      {wide && (
        <aside className="history-side" aria-label="History">
          {past}
        </aside>
      )}
      <div className={phone ? "chat phone-chat" : "chat"}>
        <h1 className="sr-only">Generate</h1>
        {confirm.dialog}
        {(shown.length > 0 || !wide) && (
          <div className="chat-top">
            {!wide && (
              <button type="button" className="ghost small" aria-haspopup="dialog" onClick={() => setSheet(true)}>
                <Icon name="layers" size={16} />
                History
              </button>
            )}
            {shown.length > 0 && (
              <button type="button" className="ghost small" onClick={startChat}>
                <Icon name="newchat" size={16} />
                New chat
              </button>
            )}
          </div>
        )}

        <div className="chat-log" aria-live="polite">
          {shown.length === 0 ? (
            <div className="hello">
              <p className="hello-title">What should we make?</p>
              <p className="muted">Describe an image. Each message makes a new one, on this computer.</p>
              <div className="examples">
                {EXAMPLES.map((x) => (
                  <button key={x} type="button" className="example" onClick={() => (setPrompt(x), box.current?.focus())}>
                    {x}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            shown.map((t) => <TurnView key={t.id} t={t} onCancel={cancel} onAgain={again} onEdit={edit} onFull={setFull} />)
          )}
        </div>

        <form className="dock" onSubmit={submit}>
          {error && <Alert>{error}</Alert>}
          <div className="composer" ref={composer}>
            <div className={panel === "style" ? "drawer open" : "drawer"} inert={panel !== "style"}>
              <div>
                <StyleTiles
                  styles={usable}
                  value={styleId}
                  onChange={(id) => (setStyleId(id), setPanel(""), phone || box.current?.focus())}
                  onEdit={(s) => setEditing({ style: s, fresh: false })}
                  onNew={() => setEditing({ style: copyOf(BLANK, "New style", styles), fresh: true })}
                />
              </div>
            </div>
            <div className={panel === "more" ? "drawer open" : "drawer"} inert={panel !== "more"}>
              <div>
                {model && (
                  <div className="more-panel form">
                    {!phone && <Profiles current={current} onApply={apply} />}
                    <div className="two">
                      {qualities.length > 0 && (
                        <label>
                          Quality
                          <select value={quality} onChange={(e) => setQuality(e.target.value as Quality | "")}>
                            <option value="">Default</option>
                            {qualities.map((q) => (
                              <option key={q} value={q}>
                                {QUALITY[q]}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {model.limits.supports_seed && (
                        <label>
                          Variation number
                          <input type="number" min={0} value={seed} placeholder="Random" onChange={(e) => setSeed(e.target.value)} />
                        </label>
                      )}
                      {model.limits.steps && (
                        <label>
                          Steps ({minSteps}–{maxSteps})
                          <input
                            type="number"
                            min={minSteps}
                            max={maxSteps}
                            value={steps}
                            placeholder={`Auto (${preset?.steps ?? model.defaults.steps ?? "model's"})`}
                            onChange={(e) => setSteps(e.target.value)}
                          />
                        </label>
                      )}
                      {model.limits.cfg && (
                        <label>
                          CFG ({minCfg}–{maxCfg})
                          <input
                            type="number"
                            min={minCfg}
                            max={maxCfg}
                            step={0.1}
                            value={cfg}
                            placeholder={`Auto (${preset?.cfg ?? model.defaults.cfg ?? "model's"})`}
                            onChange={(e) => setCfg(e.target.value)}
                          />
                        </label>
                      )}
                    </div>
                    {model.limits.supports_negative && (
                      <label>
                        Negative prompt
                        <textarea value={negative} onChange={(e) => setNegative(e.target.value)} rows={2} maxLength={4000} />
                        <span className="help">Added to the model's and the style's, never replacing them</span>
                      </label>
                    )}
                  </div>
                )}
              </div>
            </div>
            <textarea
              ref={box}
              className="prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={onKey}
              rows={1}
              maxLength={4000}
              aria-label="Describe the image"
              placeholder={style ? `Describe the image · ${style.name}` : "Describe the image"}
            />
            <div className="composer-row">
              {models.length > 0 ? (
                <label className="pill">
                  <Icon name={model?.cloud ? "globe" : "cpu"} size={16} />
                  <span className="sr-only">Model</span>
                  <select value={modelId} onChange={(e) => pickModel(e.target.value)}>
                    {models.map((m) => {
                      const mark =
                        loadedModel === m.id
                          ? " · in memory"
                          : m.cloud
                            ? " · cloud"
                            : fits[m.id] === "great"
                              ? " · great fit"
                              : fits[m.id] === "slow"
                                ? " · slow"
                                : fits[m.id] === "wont_fit"
                                  ? " · won't fit"
                                  : "";
                      return (
                        <option key={m.id} value={m.id}>
                          {m.name}
                          {mark}
                        </option>
                      );
                    })}
                  </select>
                </label>
              ) : (
                !phone && (
                  <a className="pill" href="#models">
                    <Icon name="box" size={16} />
                    Install a model
                  </a>
                )
              )}
              <button type="button" className={panel === "style" ? "pill on" : "pill"} aria-expanded={panel === "style"} aria-label={`Style: ${style?.name ?? "None"}`} onClick={() => setPanel(panel === "style" ? "" : "style")}>
                {style && thumbOf(style) ? <img className="pill-art" src={thumbOf(style)} alt="" /> : <Icon name={style ? iconOr(style.icon) : "palette"} size={16} />}
                <span className="pill-name">{style?.name ?? "Style"}</span>
                <Icon name="chevron" size={14} className="chev" />
              </button>
              {model && (
                <label className="pill">
                  <Icon name="square" size={16} />
                  <span className="sr-only">Shape</span>
                  <select value={shape} onChange={(e) => setShape(e.target.value)}>
                    <option value="">{style?.overrides.shape ? `Style's (${style.overrides.shape})` : "Default shape"}</option>
                    {Object.entries(model.limits.sizes).map(([name, [w, h]]) => (
                      <option key={name} value={name}>
                        {name[0].toUpperCase() + name.slice(1)} · {w}×{h}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button type="button" className={panel === "more" ? "pill on" : "pill"} aria-expanded={panel === "more"} aria-label="More settings" onClick={() => setPanel(panel === "more" ? "" : "more")}>
                <Icon name="sliders" size={16} />
                <span className="pill-name">More</span>
              </button>
              <button type="submit" className="send" aria-label="Generate" disabled={!model || !prompt.trim()}>
                <Icon name="up" size={20} />
              </button>
            </div>
            {!phone && model && !model.cloud && loadedModel !== model.id && (
              <span className="composer-note">
                {loadedModel
                  ? `Will load ${model.name} into memory first.`
                  : "Will load into memory on your next image."}
              </span>
            )}
          </div>
        </form>

        {editing && (
          <StyleEditor
            start={editing.style}
            fresh={editing.fresh}
            styles={styles}
            reload={loadStyles}
            onSaved={setStyleId}
            onClose={() => setEditing(null)}
          />
        )}
        {full?.image && <Lightbox t={full} onClose={() => setFull(null)} />}
      </div>
      {sheet && <HistorySheet onClose={() => setSheet(false)}>{past}</HistorySheet>}
    </div>
  );
}

// Sample art only for a built-in style as shipped; an edited one may not look like it any more.
const thumbOf = (s: Listed) => (s.builtin && !s.edited ? sampleOf(s.id) : undefined);

/** The grid of style tiles: None, every style, then "+". Hover a tile for its pencil, or long-press it on a phone. */
function StyleTiles({
  styles,
  value,
  onChange,
  onEdit,
  onNew,
}: {
  styles: Listed[];
  value: string;
  onChange: (id: string) => void;
  onEdit: (s: Listed) => void;
  onNew: () => void;
}) {
  const timer = useRef(0);
  const held = useRef(false);
  const press = (s: Listed) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") return;
      held.current = false;
      timer.current = window.setTimeout(() => ((held.current = true), onEdit(s)), 500);
    },
    onPointerUp: () => clearTimeout(timer.current),
    onPointerLeave: () => clearTimeout(timer.current),
    onPointerCancel: () => clearTimeout(timer.current),
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });
  return (
    <div className="style-grid" role="radiogroup" aria-label="Style">
      <div className="style-tile">
        <button type="button" role="radio" aria-checked={value === ""} onClick={() => onChange("")}>
          <span className="art none">
            <Icon name="ban" size={22} />
          </span>
          <span className="name">None</span>
        </button>
      </div>
      {styles.map((s) => {
        const img = thumbOf(s);
        return (
          <div key={s.id} className="style-tile">
            <button
              type="button"
              role="radio"
              aria-checked={value === s.id}
              onClick={() => (held.current ? (held.current = false) : onChange(s.id))}
              {...press(s)}
            >
              <span className={img ? "art" : "art mine"}>
                {img ? <img src={img} alt="" draggable={false} /> : <Icon name={iconOr(s.icon)} size={22} />}
              </span>
              <span className="name">{s.name}</span>
            </button>
            <button type="button" className="tile-edit" aria-label={`Edit ${s.name}`} onClick={() => onEdit(s)}>
              <Icon name="pencil" size={14} />
            </button>
          </div>
        );
      })}
      <div className="style-tile">
        <button type="button" onClick={onNew}>
          <span className="art add">
            <Icon name="plus" size={22} />
          </span>
          <span className="name">New style</span>
        </button>
      </div>
    </div>
  );
}

/** One prompt (right) and its image forming in place (left). */
function TurnView({
  t,
  onCancel,
  onAgain,
  onEdit,
  onFull,
}: {
  t: Turn;
  onCancel: (id: string) => void;
  onAgain: (t: Turn) => void;
  onEdit: (t: Turn) => void;
  onFull: (t: Turn) => void;
}) {
  const tags = [t.styleName, t.shape].filter(Boolean);
  const aurora = auroraFor(t.body.style);
  const frame = {
    aspectRatio: `${t.w} / ${t.h}`,
    "--ratio": t.w / t.h,
    "--p": t.progress,
    ...(aurora ? { "--aurora-a": aurora[0], "--aurora-b": aurora[1], "--aurora-c": aurora[2] } : {}),
  } as CSSProperties;
  const label =
    t.status === "queued"
      ? t.queue_position
        ? `Waiting · ${t.queue_position} ahead`
        : "Waiting"
      : t.progress > 0
        ? `Generating · ${Math.round(t.progress * 100)}%`
        : "Starting the engine…";
  return (
    <article className="turn">
      <div className="you">
        <p>{t.body.prompt}</p>
        {tags.length > 0 && (
          <div className="you-tags">
            {tags.map((x) => (
              <span key={x} className="tag">
                {x}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="reply">
        {t.status === "done" && t.image ? (
          <>
            <button type="button" className="shot done" style={frame} onClick={() => onFull(t)} aria-label="Open full screen">
              <img src={`data:image/png;base64,${t.image}`} alt={t.body.prompt} />
            </button>
            <div className="reply-bar">
              <a className="button icon" href={`data:image/png;base64,${t.image}`} download={`glint-${t.seed ?? t.id}-1.png`} aria-label="Download" title="Download">
                <Icon name="download" />
              </a>
              <button type="button" className="icon" aria-label="Try again with a new variation" title="Try again" onClick={() => onAgain(t)}>
                <Icon name="refresh" />
              </button>
              <button type="button" className="icon" aria-label="Edit this prompt" title="Edit prompt" onClick={() => onEdit(t)}>
                <Icon name="pencil" />
              </button>
              <button type="button" className="icon" aria-label="Full screen" title="Full screen" onClick={() => onFull(t)}>
                <Icon name="maximize" />
              </button>
              <span className="muted small num" title="Run time, and time per step (includes loading the model on a first run)">
                {[t.modelName, secs(t.elapsed_ms), `${t.elapsed_ms != null && t.steps ? (t.elapsed_ms / 1000 / t.steps).toFixed(2) : "–"} s/step`, t.seed != null && `variation ${t.seed}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
          </>
        ) : finished(t) ? (
          <div className="reply-note">
            <Icon name={t.status === "failed" ? "error" : "x"} size={16} />
            <span>{t.status === "failed" ? t.error?.message ?? "This one failed." : "Cancelled."}</span>
            <button type="button" className="ghost small" onClick={() => onAgain(t)}>
              Try again
            </button>
          </div>
        ) : (
          <div className="shot forming" style={frame} role="status">
            {t.preview && <img className="preview" src={`data:image/jpeg;base64,${t.preview}`} alt="" />}
            <span className="shimmer" aria-hidden="true" />
            <div className="forming-bar">
              <span className="num">{label}</span>
              <button type="button" className="ghost small" onClick={() => onCancel(t.id)}>
                Cancel
              </button>
              <span className="forming-track" aria-hidden="true">
                <span style={{ transform: `scaleX(${t.progress})` }} />
              </span>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

/** The image on its own, as large as the screen allows. Esc or a click closes it. */
function Lightbox({ t, onClose }: { t: Turn; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className="lightbox" aria-label={t.body.prompt} onClose={onClose} onClick={() => ref.current?.close()}>
      <img src={`data:image/png;base64,${t.image}`} alt={t.body.prompt} />
      <button type="button" className="icon" aria-label="Close" autoFocus>
        <Icon name="x" />
      </button>
    </dialog>
  );
}

const chatThumbs = new Map<string, Promise<string>>();
function chatThumbOf(turnId: string): Promise<string> {
  let p = chatThumbs.get(turnId);
  if (!p) {
    p = api<{ b64_json: string }>(`/api/v1/chats/image/${turnId}`).then((r) => r.b64_json);
    p.catch(() => chatThumbs.delete(turnId));
    chatThumbs.set(turnId, p);
    if (chatThumbs.size > 60) chatThumbs.delete(chatThumbs.keys().next().value!);
  }
  return p;
}

function ChatThumb({ id }: { id: string }) {
  const [src, setSrc] = useState<string>();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting) return;
        io.disconnect();
        chatThumbOf(id).then((b) => live && setSrc(b), () => {});
      },
      { rootMargin: "160px" },
    );
    io.observe(el);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [id]);
  return <span ref={ref} className="thumb">{src && <img src={`data:image/png;base64,${src}`} alt="" />}</span>;
}

/** Chats persisted on the host, newest first: search, rename, open, or delete one or all of them. */
function Chats({
  chats,
  query,
  onQuery,
  current,
  onOpen,
  onRename,
  onDelete,
  onDeleteAll,
}: {
  chats: ChatSummary[];
  query: string;
  onQuery: (q: string) => void;
  current: string;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string, title: string) => void;
  onDeleteAll: () => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const saveRename = (id: string) => {
    const next = draft.trim();
    if (!next) return;
    onRename(id, next).then(() => setRenaming(null));
  };

  return (
    <div className="history">
      <input type="search" aria-label="Search chats" placeholder="Search chats" value={query} onChange={(e) => onQuery(e.target.value)} />
      {!chats.length && <p className="muted small">{query.trim() ? "No chats match." : "Your chats show up here."}</p>}
      {chats.length > 0 && (
        <>
          <ul className="history-list">
            {chats.map((c) => (
              <li key={c.id} className="chat-item">
                {renaming === c.id ? (
                  <form
                    className="chat-rename"
                    onSubmit={(e) => {
                      e.preventDefault();
                      saveRename(c.id);
                    }}
                  >
                    <input
                      value={draft}
                      maxLength={120}
                      autoFocus
                      aria-label="Chat title"
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                    />
                    <button type="submit" className="icon" aria-label="Save name" title="Save" disabled={!draft.trim()}>
                      <Icon name="check" size={14} />
                    </button>
                    <button type="button" className="icon" aria-label="Cancel rename" title="Cancel" onClick={() => setRenaming(null)}>
                      <Icon name="x" size={14} />
                    </button>
                  </form>
                ) : (
                  <>
                    <button type="button" className="chat-open" aria-current={c.id === current || undefined} onClick={() => onOpen(c.id)}>
                      {c.thumb_id ? <ChatThumb id={c.thumb_id} /> : <span className="thumb" />}
                      <span>
                        <span className="chat-title">{c.title}</span>
                        <span className="meta num">
                          {c.count === 1 ? "1 image" : `${c.count} images`} · {new Date(c.updated).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
                        </span>
                      </span>
                    </button>
                    <div className="chat-item-acts">
                      <button
                        type="button"
                        className="icon"
                        aria-label={`Rename chat: ${c.title}`}
                        title="Rename chat"
                        onClick={() => (setRenaming(c.id), setDraft(c.title))}
                      >
                        <Icon name="pencil" size={15} />
                      </button>
                      <button
                        type="button"
                        className="icon danger"
                        aria-label={`Delete chat: ${c.title}`}
                        title="Delete chat"
                        onClick={() => onDelete(c.id, c.title)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
          <button type="button" className="ghost small" onClick={onDeleteAll}>
            <Icon name="trash" size={16} />
            Delete all chats
          </button>
        </>
      )}
    </div>
  );
}

function HistorySheet({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className="sheet history-sheet" aria-labelledby="history-title" onClose={onClose}>
      <div className="sheet-head">
        <h2 id="history-title">History</h2>
        <button type="button" className="icon" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

/** Named sets of the settings above, kept by the host: pick one to apply it, or save, rename and delete. */
function Profiles({ current, onApply }: { current: Omit<Profile, "name">; onApply: (p: Profile) => void }) {
  const [list, setList] = useState<Profile[] | null>(null);
  const [picked, setPicked] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  useEffect(() => {
    api<{ profiles: Profile[] }>("/api/v1/profiles").then((r) => setList(r.profiles), () => setList(null));
  }, []);
  if (!list) return null; // only the main key can keep profiles

  const save = (next: Profile[]) =>
    api<{ profiles: Profile[] }>("/api/v1/profiles", { method: "PUT", body: JSON.stringify({ profiles: next }) }).then(
      (r) => (setList(r.profiles), setError(null), true),
      (e) => (setError(e.message), false),
    );
  const clean = name.trim();
  const same = (p: Profile) => p.name.toLowerCase() === clean.toLowerCase();
  const saveAs = () => {
    const p = { ...current, name: clean };
    save(list.some(same) ? list.map((x) => (same(x) ? p : x)) : [...list, p]).then((ok) => ok && setPicked(p.name));
  };
  const rename = () => save(list.map((x) => (x.name === picked ? { ...x, name: clean } : x))).then((ok) => ok && setPicked(clean));
  const remove = () =>
    confirm.ask({ title: `Delete "${picked}"?`, body: "This removes the saved settings. Images aren't touched.", action: "Delete" }).then(
      (ok) => ok && save(list.filter((x) => x.name !== picked)).then((done) => done && (setPicked(""), setName(""))),
    );

  return (
    <div className="profile-row">
      {confirm.dialog}
      <label>
        Profile
        <select
          value={picked}
          onChange={(e) => {
            const p = list.find((x) => x.name === e.target.value);
            setPicked(e.target.value);
            setName(e.target.value);
            if (p) onApply(p);
          }}
        >
          <option value="">{list.length ? "Pick one to apply" : "None saved yet"}</option>
          {list.map((p) => (
            <option key={p.name}>{p.name}</option>
          ))}
        </select>
      </label>
      <label>
        Name
        <input
          value={name}
          maxLength={60}
          placeholder="e.g. Phone wallpapers"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} // Enter would make an image
        />
      </label>
      <div className="profile-acts">
        <button type="button" disabled={!clean} onClick={saveAs} title="Save these settings under this name">
          Save
        </button>
        {picked && (
          <>
            <button type="button" disabled={!clean || clean === picked} onClick={rename}>
              Rename
            </button>
            <button type="button" className="danger" onClick={remove}>
              Delete
            </button>
          </>
        )}
      </div>
      {error && <Alert>{error}</Alert>}
    </div>
  );
}
