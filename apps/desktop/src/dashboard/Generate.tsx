import { ClipboardEvent, CSSProperties, DragEvent, FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, JobEvent, Model, onJobEvents, Quality, secs, Style, System } from "./api";
import { Alert, Fit, Icon, iconOr, Tabs, useConfirm } from "./ui";
import History, { HistoryItem } from "./History";
import StyleEditor, { BLANK, copyOf, Listed } from "./Styles";

// Each built-in style's tile, made with the model itself (src/dashboard/styles/<id>.jpg).
const SAMPLES = import.meta.glob("./styles/*.jpg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const sampleOf = (id: string): string | undefined => SAMPLES[`./styles/${id}.jpg`];

type GenMode = "image" | "t2v" | "i2v";
const modeOf = (m?: Model | null): GenMode =>
  m?.media_type === "video" ? (m.limits.supports_init_image ? "i2v" : "t2v") : "image";

const EXAMPLES_BY_MODE: Record<GenMode, string[]> = {
  image: [
    "A lighthouse on a cliff at dusk, warm light in the windows",
    "A red fox curled up in fresh snow",
    "A cozy reading nook with rain on the window",
    "A tiny astronaut tending a garden on the moon",
  ],
  t2v: [
    "Slow aerial drone push over misty pine mountains at sunrise, golden volumetric light",
    "Ocean waves crashing in slow motion against wet basalt cliffs under a pastel sky",
    "Raindrops falling across a neon-lit Tokyo street at night, shimmering puddles",
    "A red fox trotting through fresh powder snow while snowflakes drift past the lens",
  ],
  i2v: [
    "Gentle camera push in, hair and clothing swaying softly in a warm breeze",
    "Clouds drifting slowly across the sky while water ripples in the foreground",
    "Subtle flickering candlelight and rising warm dust motes in the air",
    "Slow cinematic parallax pan from left to right with natural depth of field",
  ],
};

const formatElapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${rem.toString().padStart(2, "0")}s` : `${rem}s`;
};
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
  frames?: number;
  fps?: number;
  init_image?: string;
  has_init_image?: boolean;
  negative_prompt?: string;
};
// GET /api/v1/jobs/{id}: jobs.view() plus seed and data once done.
type JobView = {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  queue_position: number;
  progress: number;
  current_node?: string | null;
  elapsed_ms: number | null;
  steps?: number | null; // the steps it ran, for time per step
  error: { code: string; message: string } | null;
  seed?: number | null;
  data?: { b64_json?: string; mime_type?: string | null; media_type?: "image" | "video" | null }[];
};
/** One prompt and the image or video it made, persisted by the host in SQLite. */
type Turn = Omit<JobView, "data"> & {
  chat?: string;
  body: Body;
  modelName: string;
  styleName: string;
  shape: string;
  w: number;
  h: number;
  created: number;
  image?: string; // base64 PNG/MP4
  mime_type?: string | null;
  media_type?: "image" | "video" | null;
  preview?: string; // base64 JPEG while sampling; never stored
};
const mediaOf = (t: { mime_type?: string | null; media_type?: "image" | "video" | null; body?: { frames?: number } }) => {
  const mime = t.mime_type || (t.media_type === "video" || t.body?.frames != null ? "video/mp4" : "image/png");
  const isVideo = mime.startsWith("video/");
  const ext = mime === "video/mp4" ? "mp4" : mime === "video/webm" ? "webm" : mime === "image/gif" ? "gif" : "png";
  return { mime, isVideo, ext };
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
  const [mode, setMode] = useState<GenMode>("image");
  const [modelId, setModelId] = useState("");
  const [styleId, setStyleId] = useState("");
  const [shape, setShape] = useState(""); // "": the style's shape, else the model's default
  const [quality, setQuality] = useState<Quality | "">("");
  const [seed, setSeed] = useState("");
  const [steps, setSteps] = useState("");
  const [cfg, setCfg] = useState("");
  const [frames, setFrames] = useState("");
  const [fps, setFps] = useState("");
  const [initImage, setInitImage] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [negative, setNegative] = useState("");
  const [prompt, setPrompt] = useState("");
  const [panel, setPanel] = useState<"" | "plus" | "model" | "style" | "more">(""); // drawer open inside the composer
  const [moreTab, setMoreTab] = useState<"format" | "advanced" | "profiles">("format");
  const fileInput = useRef<HTMLInputElement>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [chatList, setChatList] = useState<ChatSummary[]>([]);
  const [chatQuery, setChatQuery] = useState("");
  const [editing, setEditing] = useState<{ style: Style; fresh: boolean } | null>(null);
  const [full, setFull] = useState<Turn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  const [sheet, setSheet] = useState(false); // the history, on narrow screens
  const [chatId, setChatId] = useState(newChat);
  const [side, setSide] = useState<"chats" | "images">("chats");
  const [historyRev, setHistoryRev] = useState(0);
  const live = useRef(turns);
  live.current = turns;
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const lastByMode = useRef<Partial<Record<GenMode, string>>>({});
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
      if (c.model) {
        const matched = list.find((m) => m.id === c.model);
        if (matched) {
          setModelId(c.model);
          setMode(modeOf(matched));
        }
      }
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
        const wanted = tryPrefill?.model ? usable.find((m) => m.id === tryPrefill.model) : undefined;
        const firstId = wanted?.id || usable[0]?.id || "";
        setModelId((id) => {
          const picked = wanted?.id || (id && usable.some((m) => m.id === id) ? id : firstId);
          const m = usable.find((x) => x.id === picked);
          if (m) setMode(modeOf(m));
          return picked;
        });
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
        merge(id, {
          ...v,
          image: data?.[0]?.b64_json,
          mime_type: data?.[0]?.mime_type,
          media_type: data?.[0]?.media_type,
        });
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

  const modeModels = models.filter((m) => modeOf(m) === mode);
  const model = models.find((m) => m.id === modelId);
  const usable = styles.filter((s) => !s.models || s.models.includes(modelId));
  const style = usable.find((s) => s.id === styleId);
  const qualities = (Object.keys(QUALITY) as Quality[]).filter((q) => model?.quality[q]);
  const preset = quality ? model?.quality[quality] : undefined;
  const [minSteps, maxSteps] = model?.limits.steps ?? [];
  const [minCfg, maxCfg] = model?.limits.cfg ?? [];
  const [minFrames, maxFrames] = model?.limits.frames ?? [];
  const [minFps, maxFps] = model?.limits.fps ?? [];

  const resetModelParams = (clearInit: boolean) => {
    setShape("");
    setQuality("");
    setSteps("");
    setCfg("");
    setFrames("");
    setFps("");
    if (clearInit) setInitImage("");
  };

  const pickModel = (id: string) => {
    const chosen = models.find((m) => m.id === id);
    if (chosen) {
      const mMode = modeOf(chosen);
      setMode(mMode);
      lastByMode.current[mMode] = id;
    }
    setModelId(id);
    resetModelParams(!chosen?.limits.supports_init_image);
    setPanel((p) => (p === "model" ? "" : p));
    if (chatList.some((c) => c.id === chatIdRef.current)) {
      api(`/api/v1/chats/${chatIdRef.current}`, { method: "PATCH", body: JSON.stringify({ model: id }) })
        .then(() => loadChats(), () => {});
    }
  };

  const switchMode = (nextMode: GenMode) => {
    setMode(nextMode);
    setPanel("");
    const pool = models.filter((m) => modeOf(m) === nextMode);
    const remembered = lastByMode.current[nextMode];
    const target = pool.find((m) => m.id === remembered) ?? pool[0];
    if (target) {
      setModelId(target.id);
      lastByMode.current[nextMode] = target.id;
    } else {
      setModelId("");
    }
    resetModelParams(nextMode !== "i2v");
  };

  const readImageFile = (file: File) => {
    if (!file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") return;
      if (!model?.limits.supports_init_image) {
        const i2vModel = models.find((m) => m.limits.supports_init_image);
        if (!i2vModel) {
          setError("Install an Image → Video model on the Models page to animate images.");
          return;
        }
        setMode("i2v");
        setModelId(i2vModel.id);
        lastByMode.current.i2v = i2vModel.id;
        resetModelParams(false);
      }
      setInitImage(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const animateWithImage = (dataUrl: string, seedPrompt?: string) => {
    const i2vPool = models.filter((m) => modeOf(m) === "i2v");
    const target = i2vPool.find((m) => m.id === lastByMode.current.i2v) ?? i2vPool[0];
    if (!target) {
      setError("No Image → Video model is installed yet. Download LTX-Video Distilled (I2V) or Wan 2.1 I2V on Models.");
      return;
    }
    setMode("i2v");
    setModelId(target.id);
    lastByMode.current.i2v = target.id;
    resetModelParams(false);
    setInitImage(dataUrl);
    if (seedPrompt && !prompt.trim()) setPrompt(seedPrompt);
    setSheet(false);
    box.current?.focus();
    toEnd("smooth");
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
    if (model.limits.requires_init_image && !initImage) {
      setError(`${model.name} requires a starting image. Attach a first frame first.`);
      return;
    }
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
        frames: num(frames),
        fps: num(fps),
        init_image: initImage || undefined,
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
    const chosen = models.find((m) => m.id === t.body.model);
    if (chosen) {
      setModelId(chosen.id);
      setMode(modeOf(chosen));
      lastByMode.current[modeOf(chosen)] = chosen.id;
    }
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
      body: {
        prompt: h.prompt,
        model: h.model,
        style: h.style ?? undefined,
        steps: h.steps ?? undefined,
        cfg: h.cfg ?? undefined,
        frames: h.frames ?? undefined,
        fps: h.fps ?? undefined,
        negative_prompt: h.negative ?? undefined,
      },
      modelName: m?.name ?? h.model, styleName: styles.find((s) => s.id === h.style)?.name ?? h.style ?? "", shape: sized?.[0] ?? "",
      w: h.width ?? 1, h: h.height ?? 1, created: h.created * 1000, image,
      mime_type: h.mime_type, media_type: h.media_type,
    };
  };
  const reuse = (h: HistoryItem) => {
    const t = fromHistory(h);
    edit(t);
    setSteps(t.body.steps?.toString() ?? "");
    setCfg(t.body.cfg?.toString() ?? "");
    setFrames(t.body.frames?.toString() ?? "");
    setFps(t.body.fps?.toString() ?? "");
    setNegative(t.body.negative_prompt ?? "");
    setSeed(h.seed?.toString() ?? "");
    setSheet(false);
  };
  const made = turns.filter((t) => t.status === "done").length; // refreshes the history as generations finish
  const runningAny = turns.some((t) => !finished(t));
  useEffect(() => {
    if (!runningAny) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [runningAny]);

  const history = (
    <History
      refresh={made + historyRev}
      names={(h) => { const t = fromHistory(h); return { model: t.modelName, style: t.styleName }; }}
      onOpen={(h, image) => setFull(fromHistory(h, image))}
      onUse={reuse}
      onAgain={(h) => (setSheet(false), again(fromHistory(h)))}
      onAnimate={(h, b64) => animateWithImage(`data:${h.mime_type || "image/png"};base64,${b64}`, h.prompt)}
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
    confirm.ask({ title: "Delete this chat?", body: `"${title}" goes from Glint Studio. Saved items stay in Gallery.`, action: "Delete chat" }).then((ok) => {
      if (!ok) return;
      api(`/api/v1/chats/${id}`, { method: "DELETE" }).then(() => {
        loadChats();
        if (id === chatId) startChat();
      }, (e) => setError(e.message));
    });
  const deleteAll = () =>
    confirm.ask({ title: "Delete all chats and images?", body: "Every chat and generated image goes from Glint Studio.", action: "Delete all" }).then((ok) => {
      if (!ok) return;
      Promise.all([
        api("/api/v1/chats", { method: "DELETE" }),
        api("/api/v1/history", { method: "DELETE" }),
      ]).then(() => {
        setChatList([]);
        setHistoryRev((n) => n + 1);
        startChat();
      }, (e) => setError(e.message));
    });
  const past = (
    <>
      <Tabs label="History" value={side} onChange={setSide} options={[["chats", "Chats"], ["images", "Gallery"]]} />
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
              <p className="hello-title">
                {mode === "i2v" ? "Animate any image" : mode === "t2v" ? "Generate a video" : "What should we make?"}
              </p>
              <p className="muted">
                {mode === "i2v"
                  ? "Attach or drop a starting frame, then describe the motion."
                  : mode === "t2v"
                    ? "Describe a scene in motion to generate an MP4 clip."
                    : "Describe an image or video. Each message creates a new one on this computer."}
              </p>
              <div className="examples">
                {EXAMPLES_BY_MODE[mode].map((x) => (
                  <button key={x} type="button" className="example" onClick={() => (setPrompt(x), box.current?.focus())}>
                    {x}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            shown.map((t) => (
              <TurnView
                key={t.id}
                t={t}
                now={now}
                onCancel={cancel}
                onAgain={again}
                onEdit={edit}
                onFull={setFull}
                onAnimate={models.some((m) => modeOf(m) === "i2v") ? (turn) => turn.image && animateWithImage(`data:${mediaOf(turn).mime};base64,${turn.image}`, turn.body.prompt) : undefined}
              />
            ))
          )}
        </div>

        <form className="dock" onSubmit={submit}>
          {error && <Alert>{error}</Alert>}
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) readImageFile(f);
              e.target.value = "";
            }}
          />
          <div
            className={dragOver ? "composer drag" : "composer"}
            ref={composer}
            onDragOver={(e: DragEvent<HTMLDivElement>) => {
              if (e.dataTransfer.types.includes("Files")) {
                e.preventDefault();
                setDragOver(true);
              }
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e: DragEvent<HTMLDivElement>) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) readImageFile(file);
            }}
            onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
              const item = Array.from(e.clipboardData?.items ?? []).find((x) => x.type.startsWith("image/"));
              const file = item?.getAsFile();
              if (file) {
                e.preventDefault();
                readImageFile(file);
              }
            }}
          >
            {panel === "plus" && (
              <div className="composer-pop left" role="menu" aria-label="Create options">
                <div className="plus-menu-group">
                  <button
                    type="button"
                    className="plus-item"
                    role="menuitem"
                    onClick={() => (setPanel(""), fileInput.current?.click())}
                  >
                    <Icon name="image" size={16} />
                    <span>{initImage ? "Replace starting frame" : "Upload starting frame"}</span>
                  </button>
                </div>
                <div className="plus-menu-sep" />
                <div className="plus-menu-group">
                  <span className="plus-menu-head">Mode</span>
                  {(
                    [
                      ["image", "Create image", "image"],
                      ["t2v", "Text → Video", "film"],
                      ["i2v", "Image → Video", "bolt"],
                    ] as const
                  ).map(([id, label, icon]) => (
                    <button
                      key={id}
                      type="button"
                      className={mode === id ? "plus-item on" : "plus-item"}
                      role="menuitemradio"
                      aria-checked={mode === id}
                      onClick={() => (switchMode(id), setPanel(""))}
                    >
                      <Icon name={icon} size={16} />
                      <span>{label}</span>
                      {mode === id && <Icon name="check" size={14} className="plus-check" />}
                    </button>
                  ))}
                </div>
                <div className="plus-menu-sep" />
                <div className="plus-menu-group">
                  <button type="button" className="plus-item" role="menuitem" onClick={() => setPanel("style")}>
                    <Icon name="palette" size={16} />
                    <span>Style preset…</span>
                  </button>
                  <button
                    type="button"
                    className="plus-item"
                    role="menuitem"
                    onClick={() => (setMoreTab("format"), setPanel("more"))}
                  >
                    <Icon name="sliders" size={16} />
                    <span>Options & advanced…</span>
                  </button>
                </div>
              </div>
            )}
            {panel === "model" && (
              <div className="composer-pop right" role="listbox" aria-label="Models">
                {modeModels.length > 0 ? (
                  modeModels.map((m) => {
                    const active = m.id === modelId;
                    const mark =
                      loadedModel === m.id
                        ? "In memory"
                        : m.cloud
                          ? "Cloud"
                          : fits[m.id] === "great"
                            ? "Runs great"
                            : fits[m.id] === "slow"
                              ? "Runs slow"
                              : fits[m.id] === "wont_fit"
                                ? "Won't fit"
                                : "";
                    const spec = [
                      m.defaults.steps ? `${m.defaults.steps} steps` : null,
                      m.defaults.frames ? `${m.defaults.frames}f @ ${m.defaults.fps ?? 16} fps` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={active ? "model-opt on" : "model-opt"}
                        onClick={() => pickModel(m.id)}
                      >
                        <Icon name={m.cloud ? "globe" : m.media_type === "video" ? "film" : "cpu"} size={16} />
                        <span className="model-opt-main">
                          <strong>{m.name}</strong>
                          {spec && <span className="muted small num">{spec}</span>}
                        </span>
                        {mark && <span className="tag">{mark}</span>}
                      </button>
                    );
                  })
                ) : (
                  <p className="muted small" style={{ margin: "6px 8px" }}>
                    No {mode === "i2v" ? "Image → Video" : mode === "t2v" ? "Text → Video" : "Image"} models available yet.{" "}
                    {!phone && <a href="#models">Download on Models →</a>}
                  </p>
                )}
              </div>
            )}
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
                    <div className="more-tabs-head">
                      <Tabs
                        label="Settings section"
                        value={moreTab}
                        onChange={setMoreTab}
                        options={
                          phone
                            ? [
                                ["format", "Format"],
                                ["advanced", "Advanced"],
                              ]
                            : [
                                ["format", "Format"],
                                ["advanced", "Advanced"],
                                ["profiles", "Profiles"],
                              ]
                        }
                      />
                    </div>
                    {moreTab === "profiles" && !phone ? (
                      <Profiles current={current} onApply={apply} />
                    ) : moreTab === "format" ? (
                      <div className="two">
                        <label>
                          Shape
                          <select value={shape} onChange={(e) => setShape(e.target.value)}>
                            <option value="">{style?.overrides.shape ? `Style's (${style.overrides.shape})` : "Default shape"}</option>
                            {Object.entries(model.limits.sizes).map(([name, [w, h]]) => (
                              <option key={name} value={name}>
                                {name[0].toUpperCase() + name.slice(1)} · {w}×{h}
                              </option>
                            ))}
                          </select>
                        </label>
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
                        {model.limits.frames && (() => {
                          const [lo, hi] = model.limits.frames;
                          const activeFps = Number(fps) || model.defaults.fps || 16;
                          const presets = [25, 33, 49, 73, 97].filter((f) => f >= lo && f <= hi);
                          if (!presets.includes(model.defaults.frames ?? 0) && model.defaults.frames) presets.unshift(model.defaults.frames);
                          const opts = [...new Set(presets)].sort((a, b) => a - b);
                          return (
                            <label>
                              Clip length
                              <select value={frames} onChange={(e) => setFrames(e.target.value)}>
                                <option value="">
                                  Default · {(model.defaults.frames ?? opts[0])}f ({((model.defaults.frames ?? opts[0]) / activeFps).toFixed(1)}s)
                                </option>
                                {opts.map((f) => (
                                  <option key={f} value={String(f)}>
                                    {f}f · {(f / activeFps).toFixed(1)}s
                                  </option>
                                ))}
                              </select>
                            </label>
                          );
                        })()}
                        {model.limits.fps && (
                          <label>
                            FPS ({minFps}–{maxFps})
                            <input
                              type="number"
                              min={minFps}
                              max={maxFps}
                              value={fps}
                              placeholder={`Auto (${preset?.fps ?? model.defaults.fps ?? "model's"})`}
                              onChange={(e) => setFps(e.target.value)}
                            />
                          </label>
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="two">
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
                          {model.limits.frames && (
                            <label>
                              Exact frames ({minFrames}–{maxFrames})
                              <input
                                type="number"
                                min={minFrames}
                                max={maxFrames}
                                value={frames}
                                placeholder={`Auto (${preset?.frames ?? model.defaults.frames ?? "model's"})`}
                                onChange={(e) => setFrames(e.target.value)}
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
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
            {model?.limits.supports_init_image && (
              <div className={initImage ? "frame-drop set" : "frame-drop"}>
                {initImage ? (
                  <>
                    <img className="frame-drop-thumb" src={initImage} alt="First frame preview" />
                    <div className="frame-drop-meta">
                      <strong>Starting frame attached</strong>
                      <span className="muted small">Drop or paste a new image to replace</span>
                    </div>
                    <div className="frame-drop-acts">
                      <button type="button" className="ghost small" onClick={() => fileInput.current?.click()}>
                        Replace
                      </button>
                      <button type="button" className="ghost small" onClick={() => setInitImage("")}>
                        Clear
                      </button>
                    </div>
                  </>
                ) : (
                  <button type="button" className="frame-drop-empty" onClick={() => fileInput.current?.click()}>
                    <Icon name="image" size={16} />
                    <span>Upload, drop, or paste a starting image</span>
                  </button>
                )}
              </div>
            )}
            <textarea
              ref={box}
              className="prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={onKey}
              rows={1}
              maxLength={4000}
              aria-label={model?.media_type === "video" ? "Describe the video" : "Describe the image"}
              placeholder={
                model?.media_type === "video"
                  ? mode === "i2v"
                    ? "Describe the motion from this image"
                    : style
                      ? `Describe the video · ${style.name}`
                      : "Describe the video"
                  : style
                    ? `Describe the image · ${style.name}`
                    : "Describe the image"
              }
            />
            <div className="composer-row">
              <button
                type="button"
                className={panel === "plus" ? "plus-trigger on" : "plus-trigger"}
                aria-expanded={panel === "plus"}
                aria-label="Mode and upload menu"
                title="Mode & upload"
                onClick={() => setPanel(panel === "plus" ? "" : "plus")}
              >
                <Icon name={panel === "plus" ? "x" : "plus"} size={18} />
              </button>
              <button
                type="button"
                className={panel === "more" ? "pill on" : "pill"}
                aria-expanded={panel === "more"}
                aria-label="Format and advanced options"
                onClick={() => setPanel(panel === "more" ? "" : "more")}
              >
                <Icon name="sliders" size={15} />
                <span className="pill-name">
                  {[shape ? shape[0].toUpperCase() + shape.slice(1) : "", frames ? `${frames}f` : "", quality ? QUALITY[quality] : ""]
                    .filter(Boolean)
                    .join(" · ") || "Options"}
                </span>
              </button>
              <button
                type="button"
                className={panel === "style" || style ? "pill on" : "pill"}
                aria-expanded={panel === "style"}
                aria-label={`Style: ${style?.name ?? "None"}`}
                onClick={() => setPanel(panel === "style" ? "" : "style")}
              >
                {style && thumbOf(style) ? <img className="pill-art" src={thumbOf(style)} alt="" /> : <Icon name={style ? iconOr(style.icon) : "palette"} size={15} />}
                <span className="pill-name">{style?.name ?? "Style"}</span>
              </button>
              {mode !== "image" && (
                <button
                  type="button"
                  className="pill on"
                  title="Switch mode"
                  onClick={() => setPanel(panel === "plus" ? "" : "plus")}
                >
                  <Icon name={mode === "i2v" ? "bolt" : "film"} size={14} />
                  <span className="pill-name">{mode === "i2v" ? "Image → Video" : "Text → Video"}</span>
                </button>
              )}
              <div className="composer-right">
                {modeModels.length > 0 ? (
                  <button
                    type="button"
                    className={panel === "model" ? "model-trigger on" : "model-trigger"}
                    aria-expanded={panel === "model"}
                    aria-label={`Model: ${model?.name ?? "Select model"}`}
                    onClick={() => setPanel(panel === "model" ? "" : "model")}
                  >
                    <span className="model-trigger-name">{model?.name ?? "Select model"}</span>
                    <Icon name="chevron" size={14} className="chev" />
                  </button>
                ) : (
                  !phone && (
                    <a className="model-trigger" href="#models">
                      {mode === "i2v" ? "Get I2V model" : mode === "t2v" ? "Get Video model" : "Install model"}
                    </a>
                  )
                )}
                <button type="submit" className="send" aria-label="Generate" disabled={!model || !prompt.trim() || (!!model.limits.requires_init_image && !initImage)}>
                  <Icon name="up" size={20} />
                </button>
              </div>
            </div>
            {model?.limits.requires_init_image && !initImage && (
              <span className="composer-note">Attach a starting image with First frame to animate it.</span>
            )}
            {!phone && model && !model.cloud && loadedModel !== model.id && !(model.limits.requires_init_image && !initImage) && (
              <span className="composer-note">
                {loadedModel
                  ? `Will load ${model.name} into memory first.`
                  : "Will load into memory on your next generation."}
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

/** One prompt (right) and its image or video forming in place (left). */
function TurnView({
  t,
  now,
  onCancel,
  onAgain,
  onEdit,
  onFull,
  onAnimate,
}: {
  t: Turn;
  now: number;
  onCancel: (id: string) => void;
  onAgain: (t: Turn) => void;
  onEdit: (t: Turn) => void;
  onFull: (t: Turn) => void;
  onAnimate?: (t: Turn) => void;
}) {
  const tags = [t.body.has_init_image ? "Image → Video" : "", t.styleName, t.shape].filter(Boolean);
  const aurora = auroraFor(t.body.style);
  const frame = {
    aspectRatio: `${t.w} / ${t.h}`,
    "--ratio": t.w / t.h,
    "--p": t.progress,
    ...(aurora ? { "--aurora-a": aurora[0], "--aurora-b": aurora[1], "--aurora-c": aurora[2] } : {}),
  } as CSSProperties;
  const elapsed = t.elapsed_ms ?? Math.max(0, now - t.created);
  const label =
    t.status === "queued"
      ? t.queue_position
        ? `Waiting · ${t.queue_position} ahead`
        : "Waiting"
      : t.progress > 0
        ? [t.current_node || "Generating", `${Math.round(t.progress * 100)}%`, formatElapsed(elapsed)].join(" · ")
        : `Starting the engine… · ${formatElapsed(elapsed)}`;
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
          (() => {
            const { mime, isVideo, ext } = mediaOf(t);
            const src = `data:${mime};base64,${t.image}`;
            return (
              <>
                {isVideo ? (
                  <div className="shot done" style={frame}>
                    <video src={src} controls playsInline loop muted autoPlay />
                  </div>
                ) : (
                  <button type="button" className="shot done" style={frame} onClick={() => onFull(t)} aria-label="Open full screen">
                    <img src={src} alt={t.body.prompt} />
                  </button>
                )}
                <div className="reply-bar">
                  <a className="button icon" href={src} download={`glint-${t.seed ?? t.id}-1.${ext}`} aria-label="Download" title="Download">
                    <Icon name="download" />
                  </a>
                  {!isVideo && onAnimate && (
                    <button type="button" className="icon" aria-label="Animate this image into a video" title="Animate (Image → Video)" onClick={() => onAnimate(t)}>
                      <Icon name="film" />
                    </button>
                  )}
              <button type="button" className="icon" aria-label="Try again with a new variation" title="Try again" onClick={() => onAgain(t)}>
                <Icon name="refresh" />
              </button>
              <button type="button" className="icon" aria-label="Edit this prompt" title="Edit prompt" onClick={() => onEdit(t)}>
                <Icon name="pencil" />
              </button>
              <button type="button" className="icon" aria-label="Full screen" title="Full screen" onClick={() => onFull(t)}>
                <Icon name="maximize" />
              </button>
              <span className="muted small num" title="Run time, resolution, and seed">
                {[
                  t.modelName,
                  `${t.w}×${t.h}`,
                  isVideo && t.body.frames ? `${t.body.frames}f${t.body.fps ? ` @ ${t.body.fps}fps` : ""}` : null,
                  secs(t.elapsed_ms),
                  t.elapsed_ms != null && t.steps ? `${(t.elapsed_ms / 1000 / t.steps).toFixed(2)} s/step` : null,
                  t.seed != null && `variation ${t.seed}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
          </>
            );
          })()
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

/** The image or video on its own, as large as the screen allows. Esc or a click closes it. */
function Lightbox({ t, onClose }: { t: Turn; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const { mime, isVideo } = mediaOf(t);
  const src = `data:${mime};base64,${t.image}`;
  return (
    <dialog ref={ref} className="lightbox" aria-label={t.body.prompt} onClose={onClose} onClick={() => ref.current?.close()}>
      {isVideo ? (
        <video src={src} controls playsInline loop autoPlay onClick={(e) => e.stopPropagation()} />
      ) : (
        <img src={src} alt={t.body.prompt} />
      )}
      <button type="button" className="icon" aria-label="Close" autoFocus>
        <Icon name="x" />
      </button>
    </dialog>
  );
}

type ChatThumbData = { b64_json: string; mime_type?: string; media_type?: "image" | "video" };
const chatThumbs = new Map<string, Promise<ChatThumbData>>();
function chatThumbOf(turnId: string): Promise<ChatThumbData> {
  let p = chatThumbs.get(turnId);
  if (!p) {
    p = api<ChatThumbData>(`/api/v1/chats/image/${turnId}`);
    p.catch(() => chatThumbs.delete(turnId));
    chatThumbs.set(turnId, p);
    if (chatThumbs.size > 60) chatThumbs.delete(chatThumbs.keys().next().value!);
  }
  return p;
}

function ChatThumb({ id }: { id: string }) {
  const [data, setData] = useState<ChatThumbData>();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting) return;
        io.disconnect();
        chatThumbOf(id).then((r) => live && setData(r), () => {});
      },
      { rootMargin: "160px" },
    );
    io.observe(el);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [id]);
  const mime = data?.mime_type || (data?.media_type === "video" ? "video/mp4" : "image/png");
  const isVid = mime.startsWith("video/");
  return (
    <span ref={ref} className="thumb">
      {data?.b64_json &&
        (isVid ? (
          <video src={`data:${mime};base64,${data.b64_json}`} muted playsInline preload="metadata" />
        ) : (
          <img src={`data:${mime};base64,${data.b64_json}`} alt="" />
        ))}
    </span>
  );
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
                          {c.count === 1 ? "1 item" : `${c.count} items`} · {new Date(c.updated).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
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
