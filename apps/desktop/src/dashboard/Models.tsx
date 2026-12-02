import { DiceFive, GitBranch, HardDrive, ShieldCheck, ShieldWarning } from "@phosphor-icons/react";
import { CSSProperties, FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, gb, Hardware, JobEvent, onJobEvents } from "./api";
import { imageOf } from "./History";
import { Alert, Fit, FitGauge, FitLabel, Icon, IconName, Modal, PageHeader, Progress, Tabs, useConfirm } from "./ui";
import WorkflowImportModal from "./WorkflowImportModal";
import { WorkflowModal } from "./WorkflowGraph";

// Each shipped model's sample preview (src/dashboard/models/<id>.jpg).
const MODEL_PREVIEWS = import.meta.glob("./models/*.jpg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const samplePreviewOf = (id: string): string | undefined => MODEL_PREVIEWS[`./models/${id}.jpg`];

const SAMPLE_INFO: Record<string, { prompt: string; spec: string }> = {
  "z-image-turbo": {
    prompt: 'Cozy rainy Tokyo coffee shop storefront at twilight with warm interior lights and a glowing neon sign reading "COFFEE 24H", 35mm lens',
    spec: "1024×1024 · 6 steps · cfg 1.0",
  },
  "dreamshaper-8-lcm": {
    prompt: "Sunlit floating island library with waterfalls, golden cumulus clouds, glowing lantern windows, detailed ink-and-paint fantasy illustration",
    spec: "512×512 · 6 steps · cfg 1.5",
  },
  "flux-schnell": {
    prompt: "Minimalist Scandinavian birch studio desk by a sunny window, ceramic coffee mug, small succulent in terracotta pot, open sketchbook",
    spec: "1024×1024 · 4 steps · cfg 1.0",
  },
  "flux-dev": {
    prompt: "Artisan watchmaker's wooden workbench illuminated by a warm brass task lamp, intricate pocket watch gears and loupe, shallow depth of field",
    spec: "1024×1024 · 20 steps · guidance 3.5",
  },
  "qwen-image": {
    prompt: 'Lantern-lit dusk alley market with a traditional wooden tea house, crisp "TEA HOUSE" wood sign and glowing "茶館" neon signage',
    spec: "1328×1328 · 30 steps · cfg 4.0",
  },
};

// Mirror recommend_one(), add_tiers(), memory_split() and Downloads.view() in host/app/local_models.py.
type Download = { status: "downloading" | "done" | "failed" | "cancelled"; done: number; total: number; verifying: boolean; error: string | null };
type Tier = "best" | "better" | "faster" | "other" | "comfyui";
type LocalModel = {
  id: string;
  name: string;
  license: { name: string; commercial_ok: boolean } | null;
  fit: Fit;
  reason: string;
  precision: string;
  min_vram_gb: number;
  bytes: number;
  installed: boolean;
  tier: Tier;
  speed_note: string | null;
  s_per_image: number | null; // measured by a benchmark run
  cost: number; // speed_cost(): only the ratio between two models means anything
  download: Download | null;
  description: string;
  categories: Category[];
  media_type?: "image" | "video";
  requires_hf_token?: boolean;
  user_added?: boolean;
  imported_workflow?: boolean;
  latest_history_id?: string | null;
  abilities: {
    steps: number | null;
    negative: boolean;
    seed: boolean;
    custom_size: boolean;
    max_pixels: number | null;
    frames?: number | null;
    fps?: number | null;
    init_image?: boolean;
    requires_init_image?: boolean;
  };
};
type Category = "photo" | "art" | "text" | "video";
type MediaFilter = "all" | "image" | "video";
const isVideoModel = (m: LocalModel) => m.media_type === "video" || m.categories.includes("video");
type Memory = { unified: boolean; total_gb: number; models_gb: number; headroom_gb: number; system_gb: number };
type PreviewState = { model: LocalModel; src: string; source: "sample" | "yours"; prompt?: string; spec?: string };

type Section = [Tier, string, string, IconName];
const TIERS: Section[] = [
  ["best", "Best for this computer", "Tested in Glint Studio. Runs well here, best quality first", "star"],
  ["better", "Better quality, slower", "Too big to run fully on the GPU, so each image takes longer", "bulb"],
  ["faster", "Faster, lighter", "Quicker images, a step down in quality", "bolt"],
  ["other", "Also runs here", "Slower than the best pick, without better quality", "layers"],
];
// Templates that come with ComfyUI (host/app/comfy_templates.py), below the app's own models.
const COMFYUI: Section = ["comfyui", "From ComfyUI's templates", "They run here, but aren't tested in Glint Studio yet", "box"];
const FILTERS = [
  ["all", "All", "Every model in this view", "grid"],
  ["photo", "Photo", "Realistic scenes", "camera"],
  ["text", "Text", "Signs & typography", "text"],
  ["fast", "Few steps", "Under 8 steps", "bolt"],
  ["t2v", "Text → Video", "Generate video from a prompt", "film"],
  ["i2v", "Image → Video", "Animate a starting image", "image"],
] as const satisfies readonly (readonly [string, string, string, IconName])[];
type Filter = (typeof FILTERS)[number][0];
const FAST_STEPS = 8;
const fast = (m: LocalModel) => m.abilities.steps !== null && m.abilities.steps <= FAST_STEPS;
const matches = (m: LocalModel, f: Filter) => {
  if (f === "all") return true;
  if (f === "fast") return fast(m);
  if (f === "t2v") return isVideoModel(m) && !m.abilities.init_image;
  if (f === "i2v") return isVideoModel(m) && !!m.abilities.init_image;
  return m.categories.includes(f);
};
const runsHere = (m: LocalModel) => m.fit !== "wont_fit" || m.installed;
const SPEED = ["Slowest", "Slower", "Medium", "Faster", "Fastest"];

/** 1 to 5 by estimated time per image, against the other models that run here. Log scale: costs span
 * orders of magnitude. A model that spills out of GPU memory is the slowest whatever its size. */
function speedLevels(models: LocalModel[]): Map<string, number> {
  const runs = models.filter((m) => runsHere(m) && m.cost > 0);
  if (!runs.length) return new Map();
  const logs = runs.map((m) => Math.log(Math.max(m.cost, 1)));
  const lo = Math.min(...logs);
  const hi = Math.max(...logs);
  return new Map(runs.map((m, i) => [m.id, m.fit === "slow" ? 1 : hi - lo < 0.1 ? 3 : 1 + Math.round((4 * (hi - logs[i])) / (hi - lo))]));
}

/** `tab` comes from the address (#models/installed), so the header menu can open either view. */
export default function Models({ tab }: { tab: "discover" | "installed" }) {
  const [models, setModels] = useState<LocalModel[] | null>(null);
  const [hw, setHw] = useState<Hardware | null>(null);
  const [memory, setMemory] = useState<Memory | null>(null);
  const [unlock, setUnlock] = useState<string[]>([]);
  const [hfTokenSet, setHfTokenSet] = useState<boolean>(false);
  const [editing, setEditing] = useState<LocalModel | null>(null);
  const [workflowModel, setWorkflowModel] = useState<LocalModel | null>(null);
  const [activeJobs, setActiveJobs] = useState<Record<string, JobEvent>>({});
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [importing, setImporting] = useState(false);
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>("all");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();

  const refresh = () =>
    api<{ hardware: Hardware; models: LocalModel[]; memory: Memory; unlock: string[]; hf_token_set?: boolean }>("/api/v1/local-models").then(
      (r) => {
        setModels(r.models);
        setHw(r.hardware);
        setMemory(r.memory);
        setUnlock(r.unlock);
        setHfTokenSet(!!r.hf_token_set);
        setError(null);
      },
      (e) => setError(e.message),
    );

  const active = models?.find((m) => m.download?.status === "downloading");
  const busy = !!active;
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh); // models found after the page opened (ComfyUI's templates, online catalog)
    return () => window.removeEventListener("focus", refresh);
  }, []);
  useEffect(() => {
    return onJobEvents((e) => {
      setActiveJobs((prev) => {
        if (e.event === "done" || e.event === "failed" || e.event === "cancelled") {
          if (!(e.model in prev)) return prev;
          const next = { ...prev };
          delete next[e.model];
          return next;
        }
        return { ...prev, [e.model]: e };
      });
    });
  }, []);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(refresh, 1000);
    return () => clearInterval(t);
  }, [busy]);

  const act = (id: string, method: "POST" | "DELETE") =>
    api(`/api/v1/local-models/${id}/download`, { method }).then(refresh, (e) => setError(e.message));

  const remove = async (m: LocalModel) => {
    const ok = await confirm.ask({
      title: `Delete ${m.name}?`,
      body: m.imported_workflow
        ? "Removes this imported workflow from Glint Studio. Model files inside ComfyUI stay untouched."
        : `Frees up to ${gb(m.bytes)}. Files another installed model uses stay. You can download it again later.`,
      action: "Delete",
    });
    if (ok) {
      api(m.imported_workflow ? `/api/v1/workflows/${m.id}` : `/api/v1/local-models/${m.id}`, { method: "DELETE" }).then(
        refresh,
        (e) => setError(e.message),
      );
    }
  };

  const removeEntry = async (m: LocalModel) => {
    await api(`/api/v1/local-models/search/${m.id}`, { method: "DELETE" }).then(refresh, (e) => setError(e.message));
  };

  const installed = models?.filter((m) => m.installed) ?? [];
  // The gauge needs a GPU budget to measure against; on CPU it would only say "everything is slow".
  const budget = hw && hw.backend !== "cpu" && hw.vram_budget_gb > 0 ? hw.vram_budget_gb : 0;
  const d = active?.download;
  const speed = speedLevels(models ?? []);
  const props = (m: LocalModel): RowProps => ({
    m,
    budget,
    busy,
    hfTokenSet,
    act,
    speed: speed.get(m.id),
    onSettings: () => setEditing(m),
    onWorkflow: () => setWorkflowModel(m),
    onDelete: () => remove(m),
    onRemoveEntry: m.user_added && !m.installed ? () => removeEntry(m) : undefined,
    onPreview: setPreview,
  });
  const card = (m: LocalModel, first = false) => <ModelCard key={m.id} first={first} {...props(m)} />;
  const matchesMedia = (m: LocalModel, mf: MediaFilter) =>
    mf === "all" || (mf === "video" ? isVideoModel(m) : !isVideoModel(m));
  const mediaPool = models?.filter((m) => matchesMedia(m, mediaFilter)) ?? [];
  const shown = mediaPool.filter((m) => matches(m, filter));
  const wontRun = shown.filter((m) => !runsHere(m));
  const imageCount = models?.filter((m) => !isVideoModel(m)).length ?? 0;
  const videoCount = models?.filter((m) => isVideoModel(m)).length ?? 0;
  const installedImages = installed.filter((m) => !isVideoModel(m) && matchesMedia(m, mediaFilter));
  const installedVideos = installed.filter((m) => isVideoModel(m) && matchesMedia(m, mediaFilter));
  const visibleFilters = FILTERS.filter(([id]) => {
    if (mediaFilter === "video") return id === "all" || id === "t2v" || id === "i2v";
    return id === "all" || id === "photo" || id === "text" || id === "fast";
  });
  const hasSubFilters = visibleFilters.some(([id]) => id !== "all" && mediaPool.some((m) => matches(m, id)));
  const filterPills = hasSubFilters ? (
    <fieldset className="good-for">
      <legend className="sr-only">Filter</legend>
      <div className="good-for-grid">
        {visibleFilters.map(([id, label, hint, icon]) => {
          const count = mediaPool.filter((m) => matches(m, id)).length;
          return (
            (count > 0 || id === filter) && (
              <label key={id} className="good-for-card" title={hint}>
                <input type="radio" name="model-filter" checked={filter === id} onChange={() => setFilter(id)} />
                <span className="good-for-icon" aria-hidden="true">
                  <Icon name={icon} size={14} />
                </span>
                <span className="good-for-text">
                  <strong>{label}</strong>
                </span>
                <span className="count num">{count}</span>
              </label>
            )
          );
        })}
      </div>
    </fieldset>
  ) : null;
  const firstTierId = TIERS.find(([tier]) => shown.some((m) => m.tier === tier && runsHere(m)))?.[0];
  const tierSection = ([tier, title, cap, icon]: Section) => {
    const rows = shown.filter((m) => m.tier === tier && runsHere(m));
    return (
      rows.length > 0 && (
        <section key={tier} className="tier" aria-labelledby={`tier-${tier}`}>
          <SectionHead id={`tier-${tier}`} icon={icon} title={title} cap={cap} right={tier === firstTierId ? filterPills : undefined} />
          <div className="model-grid">
            {rows.map((m, i) => card(m, tier === "best" && i === 0 && filter === "all" && mediaFilter === "all"))}
          </div>
        </section>
      )
    );
  };
  const unlockNames = models?.filter((m) => unlock.includes(m.id)).map((m) => m.name) ?? [];

  return (
    <>
      <PageHeader title="Models" lead="Image and video models sized for this computer">
        <div className="page-head-actions">
          <button type="button" className="small" onClick={() => setImporting(true)}>
            <Icon name="plus" size={16} />
            Import workflow
          </button>
          <Tabs
            label="Show"
            value={tab}
            onChange={(t) => (location.hash = `models/${t}`)}
            options={[
              ["discover", "Discover"],
              ["installed", <span key="i" className="num">Installed ({installed.length})</span>],
            ]}
          />
        </div>
      </PageHeader>

      {error && <Alert>{error}</Alert>}
      {tab === "discover" && hw && memory && <ThisComputer hw={hw} memory={memory} />}

      {active && d && (
        <div className="card download-bar" role="status" aria-live="polite">
          <span>
            <strong>{active.name}</strong>
            <span className="muted num">
              {" · "}
              {d.verifying ? "Checking the files…" : `${gb(d.done)} of ${gb(d.total)}`}
            </span>
          </span>
          <Progress value={d.total ? d.done / d.total : 0} label={`Downloading ${active.name}`} />
          <button className="ghost small" onClick={() => act(active.id, "DELETE")}>
            Cancel
          </button>
        </div>
      )}

      {tab === "installed" || !models?.length ? (
        <section className="tier" aria-labelledby="list-title">
          <div className="card list-card">
            <div className="card-head">
              <h2 id="list-title">{tab === "installed" ? "On this computer" : "Recommended for you"}</h2>
              <span className="cap">Downloads resume if they stop, and every file is checked</span>
            </div>
            {models === null && !error && <p className="model-row muted">Checking what fits…</p>}
            {models && (tab === "installed" ? installed : models).length === 0 && (
              <p className="model-row muted">{tab === "installed" ? "Nothing installed yet. Pick one from Discover." : "The catalog has no local models."}</p>
            )}
          </div>
          {tab === "installed" && installed.length > 0 && (
            <>
              {installedImages.length > 0 && installedVideos.length > 0 && (
                <div className="media-switch-row">
                  <Tabs
                    label="Media type"
                    value={mediaFilter}
                    onChange={(v) => setMediaFilter(v)}
                    options={[
                      ["all", `All (${installed.length})`],
                      ["image", `Image (${installed.filter((m) => !isVideoModel(m)).length})`],
                      ["video", `Video (${installed.filter((m) => isVideoModel(m)).length})`],
                    ]}
                  />
                </div>
              )}
              {installedImages.length > 0 && (
                <section className="tier" aria-labelledby="inst-img">
                  {installedVideos.length > 0 && <SectionHead id="inst-img" icon="image" title="Image models" cap="Generate still images" />}
                  <div className="model-grid">{installedImages.map((m) => card(m))}</div>
                </section>
              )}
              {installedVideos.length > 0 && (
                <section className="tier" aria-labelledby="inst-vid">
                  <SectionHead id="inst-vid" icon="film" title="Video models" cap="Generate text-to-video and image-to-video clips" />
                  <div className="model-grid">{installedVideos.map((m) => card(m))}</div>
                </section>
              )}
            </>
          )}
        </section>
      ) : (
        <>
          <div className="media-switch-row">
            <Tabs
              label="Media type"
              value={mediaFilter}
              onChange={(v) => {
                setMediaFilter(v);
                if (v === "video" && (filter === "photo" || filter === "text" || filter === "fast")) setFilter("all");
                if (v === "image" && (filter === "t2v" || filter === "i2v")) setFilter("all");
              }}
              options={[
                ["all", `All (${models.length})`],
                ["image", `Image (${imageCount})`],
                ["video", `Video (${videoCount})`],
              ]}
            />
          </div>
          {!firstTierId && filterPills}
          {TIERS.map(tierSection)}
          {unlockNames.length > 0 && (
            <section className="card unlock" aria-labelledby="unlock-title">
              <SectionHead id="unlock-title" icon="unlock" title="Unlock bigger models" cap="Advanced" />
              <p className="small">
                {unlockNames.join(", ")} would run fully on the GPU if models could use more memory. Raise the memory guard in{" "}
                <a href="#settings/engine">Settings → Engine</a>. Less memory is then left for other apps.
              </p>
            </section>
          )}
          {tierSection(COMFYUI)}
          {wontRun.length > 0 && (
            <section className="card list-card">
              <details className="wont">
                <summary className="card-head">
                  <div>
                    <h2>
                      Won't run on this computer <span className="num muted">({wontRun.length})</span>
                    </h2>
                    <span className="cap">Not enough memory or disk. Each card says what it needs</span>
                  </div>
                  <Icon name="chevron" size={16} />
                </summary>
                <div className="model-grid wont-grid">{wontRun.map((m) => card(m))}</div>
              </details>
            </section>
          )}
        </>
      )}
      {tab === "discover" && models && models.length > 0 && (
        <p className="cap">Speed compares the models on this page, estimated from their size, steps and image size. Run Bench to measure one.</p>
      )}
      {tab === "discover" && <HfSearch onAdded={refresh} onImport={() => setImporting(true)} />}
      {tab === "discover" && <CatalogLine onAdded={refresh} />}
      {tab === "installed" && <ComfyFolders onFolders={refresh} />}
      {editing && <ModelSettings model={editing} onClose={() => setEditing(null)} />}
      {workflowModel && (
        <WorkflowModal
          modelId={workflowModel.id}
          modelName={workflowModel.name}
          activeJob={activeJobs[workflowModel.id] ?? null}
          onClose={() => setWorkflowModel(null)}
        />
      )}
      {preview && <PreviewModal preview={preview} onClose={() => setPreview(null)} />}
      {importing && (
        <WorkflowImportModal
          onClose={() => setImporting(false)}
          onImported={() => {
            refresh();
            location.hash = "models/installed";
          }}
        />
      )}
      {confirm.dialog}
    </>
  );
}

// Mirrors CatalogRefresh.view() in host/app/catalog_refresh.py.
type CatalogStatus = {
  available: boolean;
  enabled: boolean;
  checked_at: number | null;
  added: string[];
  needs_update: string[];
  error: string | null;
};

/** The online catalog: models added since this release, checked once at each start. */
function CatalogLine({ onAdded }: { onAdded: () => void }) {
  const [status, setStatus] = useState<CatalogStatus | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    api<CatalogStatus>("/api/v1/catalog").then(setStatus, () => setStatus(null));
  }, []);
  if (!status?.available) return null;

  const check = () => {
    setChecking(true);
    api<CatalogStatus>("/api/v1/catalog/refresh", { method: "POST" })
      .then((s) => (setStatus(s), onAdded()), (e) => setStatus({ ...status, error: e.message }))
      .finally(() => setChecking(false));
  };
  const at = status.checked_at && new Date(status.checked_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const n = status.added.length;
  const later = status.needs_update.length;
  return (
    <p className="cap catalog-line" role="status">
      <span>
        {checking
          ? "Checking for new models…"
          : status.error
            ? `Couldn't check for new models: ${status.error}`
            : at
              ? `Checked for new models at ${at}.` + (n ? ` ${n} added since this version.` : "")
              : status.enabled
                ? "Not checked for new models yet."
                : "Checking for new models at start is off."}
        {!checking && later > 0 && ` ${later} more need an app update.`}
      </span>
      <button type="button" className="ghost small" onClick={check} disabled={checking}>
        Check now
      </button>
    </p>
  );
}

type RowProps = {
  m: LocalModel;
  budget: number;
  busy: boolean;
  hfTokenSet: boolean;
  act: (id: string, method: "POST" | "DELETE") => void;
  speed: number | undefined; // speedLevels(); none for a model that won't run
  onSettings: () => void;
  onWorkflow: () => void;
  onDelete: () => void;
  onRemoveEntry?: () => void;
  onPreview: (p: PreviewState) => void;
};

function SectionHead({ id, icon, title, cap, right }: { id: string; icon: IconName; title: string; cap: string; right?: React.ReactNode }) {
  return (
    <div className="section-head">
      <span className="section-icon" aria-hidden="true">
        <Icon name={icon} size={16} />
      </span>
      <div>
        <h2 id={id}>{title}</h2>
        <span className="cap">{cap}</span>
      </div>
      {right && <div className="section-head-right">{right}</div>}
    </div>
  );
}

const FIT_BADGE: Record<Fit, string> = {
  great: "Runs great",
  slow: "Runs slow",
  wont_fit: "Won't fit",
};

const CAT_ICON: Record<Category, IconName> = {
  photo: "camera",
  art: "palette",
  text: "text",
  video: "film",
};

function ModelPreview({ m, first, onPreview }: { m: LocalModel; first: boolean; onPreview: (p: PreviewState) => void }) {
  const sample = samplePreviewOf(m.id);
  const info = SAMPLE_INFO[m.id];
  const [yours, setYours] = useState<string | null>(null);
  const [mode, setMode] = useState<"yours" | "sample">(m.latest_history_id ? "yours" : "sample");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = m.latest_history_id;
    const el = ref.current;
    if (!id || !el) return void setYours(null);
    let live = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting) return;
        io.disconnect();
        imageOf(id).then((b64) => live && setYours(`data:image/png;base64,${b64}`), () => {});
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [m.latest_history_id]);

  const showYours = Boolean(yours && (mode === "yours" || !sample));
  const activeSrc = showYours ? yours! : sample;
  const activeMode: "yours" | "sample" = showYours ? "yours" : "sample";
  const isVideo = isVideoModel(m);
  const badgeText = first ? "Best match" : m.installed ? "Installed" : FIT_BADGE[m.fit];
  const iconName: IconName = isVideo ? "film" : m.categories[0] ? CAT_ICON[m.categories[0]] : "image";
  const mediaLabel = isVideo ? (m.abilities.init_image ? "Image → Video" : "Video") : "Image";

  return (
    <div ref={ref} className="model-preview">
      {activeSrc ? (
        <button
          type="button"
          className="model-preview-hit"
          aria-label={`Preview output from ${m.name}`}
          onClick={() =>
            onPreview({
              model: m,
              src: activeSrc,
              source: activeMode,
              prompt: activeMode === "sample" ? info?.prompt : undefined,
              spec: activeMode === "sample" ? info?.spec : undefined,
            })
          }
        >
          <img src={activeSrc} alt={`${m.name} preview`} loading="lazy" />
          <span className="model-preview-caption">
            <span>{activeMode === "yours" ? "Your latest output" : info?.spec ?? "Sample output"}</span>
            <span>Preview</span>
          </span>
        </button>
      ) : (
        <div className={`model-preview-fallback ${isVideo ? "video" : m.categories[0] ?? (m.imported_workflow ? "text" : "default")}`}>
          <div className="model-preview-emblem" aria-hidden="true">
            {m.imported_workflow ? <GitBranch size={24} weight="duotone" /> : <Icon name={iconName} size={24} />}
          </div>
          <div className="model-preview-fallback-meta">
            <div className="model-preview-fallback-chips">
              <span className="model-preview-chip">{m.imported_workflow ? "Custom workflow" : m.precision}</span>
              {m.abilities.steps !== null && <span className="model-preview-chip">{m.abilities.steps} steps</span>}
            </div>
            <span className="cap">{isVideo ? "Preview generates on first video" : "Preview generates on first image"}</span>
          </div>
        </div>
      )}
      <span className={first ? "model-preview-badge best" : "model-preview-badge"}>
        {first && <Icon name="star" size={12} />}
        {badgeText}
      </span>
      <span className={isVideo ? "model-media-pill video" : "model-media-pill"}>
        <Icon name={isVideo ? "film" : "image"} size={12} />
        {mediaLabel}
      </span>
      {yours && sample && (
        <div className="model-preview-toggle" role="group" aria-label="Preview source">
          <button type="button" aria-pressed={activeMode === "yours"} onClick={() => setMode("yours")}>
            Yours
          </button>
          <button type="button" aria-pressed={activeMode === "sample"} onClick={() => setMode("sample")}>
            Sample
          </button>
        </div>
      )}
    </div>
  );
}

/** A lively, compact model card: visual preview, icon-first specs, pinned fit/footer, and download fill animation. */
function ModelCard({ m, first, budget, busy, hfTokenSet, act, speed, onSettings, onWorkflow, onDelete, onRemoveEntry, onPreview }: RowProps & { first: boolean }) {
  const dl = m.download;
  const off = m.fit === "wont_fit" && !m.installed;
  const downloading = dl?.status === "downloading";
  const dlRatio = downloading && dl.total ? Math.min(1, Math.max(0, dl.done / dl.total)) : 0;
  const dlPct = Math.round(dlRatio * 100);
  const dlStyle = downloading ? ({ "--dl-pct": `${dlPct}%`, "--dl-ratio": String(dlRatio) } as CSSProperties) : undefined;
  const sizeLabel = m.imported_workflow ? "ComfyUI files" : gb(m.bytes);
  const sizeTitle = m.installed ? (m.imported_workflow ? "Uses ComfyUI files" : `${gb(m.bytes)} on disk`) : `${gb(m.bytes)} download`;
  return (
    <article
      className={`card model-card${first ? " first" : ""}${off ? " off" : ""}${downloading ? " downloading" : ""}`}
      style={dlStyle}
      aria-labelledby={`model-${m.id}`}
    >
      {downloading && <div className="card-dl-fill" aria-hidden="true" />}
      <ModelPreview m={m} first={first} onPreview={onPreview} />
      <div className="model-card-body">
        <div className="model-card-title">
          <h3 id={`model-${m.id}`}>{m.name}</h3>
          <div className="meta-badges">
            <Tags m={m} hfTokenSet={hfTokenSet} />
          </div>
        </div>
        {m.description && (
          <p className="model-desc" title={m.description}>
            {m.description}
          </p>
        )}
        <Abilities m={m} />
        {dl?.status === "failed" && dl.error && <span className="error small">{dl.error}</span>}
        <div className="model-card-bottom">
          <FitBlock m={m} budget={budget} speed={speed} />
          <div className="model-card-foot">
            <span className="card-size num" title={sizeTitle}>
              <HardDrive size={14} weight="duotone" className="icon-svg" aria-hidden="true" />
              {sizeLabel}
            </span>
            <div className="model-actions">
              <ModelActions m={m} busy={busy} act={act} onSettings={onSettings} onWorkflow={onWorkflow} onDelete={onDelete} onRemoveEntry={onRemoveEntry} />
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

function PreviewModal({ preview, onClose }: { preview: PreviewState; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const tryInGenerate = () => {
    try {
      sessionStorage.setItem("glint-try", JSON.stringify({ model: preview.model.id, prompt: preview.prompt }));
    } catch {}
    onClose();
    location.hash = "generate";
  };
  return (
    <dialog ref={ref} className="modal preview-modal" aria-labelledby="preview-title" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <div className="preview-modal-head">
        <div>
          <h2 id="preview-title">{preview.model.name}</h2>
          <span className="cap">{preview.source === "yours" ? "Generated on this computer" : preview.spec ?? "Sample output"}</span>
        </div>
        <button type="button" className="icon" aria-label="Close preview" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      <img className="preview-modal-img" src={preview.src} alt={`${preview.model.name} sample`} />
      {preview.prompt && <p className="preview-modal-prompt">{preview.prompt}</p>}
      <div className="actions">
        <button type="button" onClick={() => ref.current?.close()}>
          Close
        </button>
        {preview.model.installed && (
          <button type="button" className="primary" onClick={tryInGenerate}>
            <Icon name="sparkles" size={16} />
            Try in Generate
          </button>
        )}
      </div>
    </dialog>
  );
}

function Tags({ m, hfTokenSet }: { m: LocalModel; hfTokenSet: boolean }) {
  return (
    <>
      {m.tier === "comfyui" && (
        <span className="meta-badge" title="ComfyUI template">
          Template
        </span>
      )}
      {m.imported_workflow ? (
        <span className="meta-badge" title="Imported ComfyUI workflow">
          <GitBranch size={11} className="icon-svg" aria-hidden="true" />
          Custom
        </span>
      ) : (
        m.user_added && <span className="meta-badge">HF</span>
      )}
      {!m.imported_workflow && <span className="meta-badge">{m.precision}</span>}
      {m.requires_hf_token && !m.installed && !hfTokenSet && (
        <span className="meta-badge" title="Add a Hugging Face token in Glint Studio → Settings → Downloads">
          <Icon name="key" size={11} />
          Token
        </span>
      )}
      {m.license && (
        <span className="meta-badge" title={m.license.name}>
          {m.license.commercial_ok ? (
            <ShieldCheck size={11} className="icon-svg" aria-hidden="true" />
          ) : (
            <ShieldWarning size={11} className="icon-svg" aria-hidden="true" />
          )}
          {m.license.commercial_ok ? "Commercial" : "Non-comm"}
        </span>
      )}
    </>
  );
}

function Abilities({ m }: { m: LocalModel }) {
  const a = m.abilities;
  const mp = a.max_pixels && Math.round((a.max_pixels / 1e6) * 10) / 10;
  return (
    <ul className="spec-list num" aria-label={`What ${m.name} supports`}>
      {a.frames != null && (
        <li title="Default frames and frame rate">
          <Icon name="film" size={13} />
          {a.frames}f · {a.fps ?? 16} fps
        </li>
      )}
      {a.steps !== null && (
        <li title={fast(m) ? "Fast generation (under 8 steps)" : "Default steps"}>
          <Icon name="bolt" size={13} />
          {a.steps} steps
        </li>
      )}
      <li title={a.custom_size ? "Supports custom dimensions" : "Fixed aspect sizes"}>
        <Icon name="maximize" size={13} />
        {a.custom_size ? (mp ? `${mp} MP` : "Any size") : "Preset size"}
      </li>
      {a.negative && (
        <li title="Supports negative prompt">
          <Icon name="sliders" size={13} />
          Neg
        </li>
      )}
      {a.seed && (
        <li title="Repeatable with a seed">
          <DiceFive size={13} weight="duotone" className="icon-svg" aria-hidden="true" />
          Seed
        </li>
      )}
    </ul>
  );
}

/** Compact speed + memory fit bar with tooltip explanations. */
function FitBlock({ m, budget, speed }: { m: LocalModel; budget: number; speed: number | undefined }) {
  const speedTitle = [m.speed_note, m.s_per_image && `${m.s_per_image.toFixed(1)} s per image (measured)`].filter(Boolean).join(" · ");
  return (
    <div className="fit">
      {(speed || budget > 0) && (
        <div className="fit-head">
          {speed ? (
            <span className="fit-speed" title={speedTitle || undefined}>
              <Icon name="gauge" size={13} />
              <strong>{SPEED[speed - 1]}</strong>
              <span className="dots" role="img" aria-label={`Speed ${speed} of 5`}>
                {[1, 2, 3, 4, 5].map((i) => (
                  <i key={i} className={i <= speed ? "on" : undefined} />
                ))}
              </span>
            </span>
          ) : (
            <span />
          )}
          <span title={m.reason}>
            <FitLabel fit={m.fit}>
              {budget > 0 && !m.imported_workflow && ` · ${m.min_vram_gb.toFixed(1)} / ${budget.toFixed(1)} GB`}
            </FitLabel>
          </span>
        </div>
      )}
      {budget > 0 && !m.imported_workflow && <FitGauge fit={m.fit} need={m.min_vram_gb} budget={budget} compact />}
    </div>
  );
}

function ModelActions({ m, busy, act, onSettings, onWorkflow, onDelete, onRemoveEntry }: Omit<RowProps, "budget" | "speed" | "hfTokenSet" | "onPreview">) {
  const dl = m.download;
  const resume = dl?.status === "failed" || dl?.status === "cancelled";
  const pct = dl?.total ? Math.round((dl.done / dl.total) * 100) : 0;
  const workflowBtn = (
    <button
      type="button"
      className="icon card-act card-act-wf workflow-trigger-btn"
      onClick={onWorkflow}
      aria-label={`View ${m.name} workflow`}
      data-tip="Workflow"
    >
      <GitBranch size={16} weight="duotone" className="icon-svg" aria-hidden="true" />
    </button>
  );
  return m.installed ? (
    <>
      {workflowBtn}
      <button
        type="button"
        className="icon card-act card-act-cfg"
        onClick={onSettings}
        aria-label={`${m.name} settings`}
        data-tip="Settings"
      >
        <Icon name="sliders" size={16} />
      </button>
      <button
        type="button"
        className="icon delete card-act card-act-del"
        onClick={onDelete}
        disabled={busy}
        aria-label={`Delete ${m.name}`}
        data-tip="Delete"
      >
        <Icon name="trash" size={16} />
      </button>
    </>
  ) : dl?.status === "downloading" ? (
    <>
      <span className="card-dl-pct num" aria-label={`Downloading ${pct}%`}>
        {pct}%
      </span>
      {workflowBtn}
      <button
        type="button"
        className="icon card-act card-act-cancel"
        aria-label={`Cancel ${m.name} download`}
        data-tip="Cancel"
        onClick={() => act(m.id, "DELETE")}
      >
        <Icon name="x" size={16} />
      </button>
    </>
  ) : (
    <>
      {workflowBtn}
      <button
        type="button"
        className="icon card-act card-act-dl"
        onClick={() => act(m.id, "POST")}
        disabled={busy || m.fit === "wont_fit"}
        aria-label={`${resume ? "Resume" : "Download"} ${m.name}`}
        data-tip={resume ? "Resume download" : "Download"}
      >
        <Icon name={resume ? "refresh" : "download"} size={16} />
      </button>
      {onRemoveEntry && (
        <button
          type="button"
          className="icon delete card-act card-act-del"
          onClick={onRemoveEntry}
          disabled={busy}
          aria-label={`Remove ${m.name}`}
          data-tip="Remove"
        >
          <Icon name="trash" size={16} />
        </button>
      )}
    </>
  );
}

// Mirrors ModelSettings in host/app/catalog.py and _view() in host/app/model_settings.py.
type Values = { width?: number; height?: number; steps?: number; cfg?: number; frames?: number; fps?: number; negative?: string };
type SettingsView = {
  settings: Values;
  defaults: { width: number; height: number; steps: number | null; cfg: number | null; frames?: number | null; fps?: number | null; negative: string };
  limits: {
    steps: [number, number] | null;
    cfg: [number, number] | null;
    frames?: [number, number] | null;
    fps?: [number, number] | null;
    multiple_of: number;
    min_side: number;
    supports_negative: boolean;
  };
};
const FIELDS = ["width", "height", "steps", "cfg", "frames", "fps", "negative"] as const;

/** The user's own defaults for one model; a request, style or quality choice still wins. */
function ModelSettings({ model, onClose }: { model: LocalModel; onClose: () => void }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [draft, setDraft] = useState<Record<(typeof FIELDS)[number], string>>({
    width: "",
    height: "",
    steps: "",
    cfg: "",
    frames: "",
    fps: "",
    negative: "",
  });
  const [error, setError] = useState<string | null>(null);
  const url = `/api/v1/models/${model.id}/settings`;

  const load = (v: SettingsView) => {
    setView(v);
    setDraft(Object.fromEntries(FIELDS.map((f) => [f, String(v.settings[f] ?? "")])) as typeof draft);
  };
  useEffect(() => {
    api<SettingsView>(url).then(load, (e) => setError(e.message));
  }, [url]);

  const put = (body: Values) =>
    api<SettingsView>(url, { method: "PUT", body: JSON.stringify(body) }).then(
      (v) => (load(v), setError(null), true),
      (e) => (setError(e.message), false),
    );
  const save = () => {
    const body: Values = {};
    for (const f of FIELDS) {
      const v = draft[f].trim();
      if (v) (body as Record<string, string | number>)[f] = f === "negative" ? v : Number(v);
    }
    put(body).then((ok) => ok && onClose());
  };
  // Enter would submit the dialog's form, which closes it without saving.
  const enter = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) {
      e.preventDefault();
      save();
    }
  };
  const field = (f: (typeof FIELDS)[number]) => ({
    value: draft[f],
    onChange: (e: { target: { value: string } }) => setDraft({ ...draft, [f]: e.target.value }),
  });
  const lim = view?.limits;
  const def = view?.defaults;

  return (
    <Modal title={`${model.name} settings`} onClose={onClose}>
      <p className="small">Used when a generation doesn't ask for something else. Leave a field empty for the model's default.</p>
      {view && lim && def && (
        <div className="form" onKeyDown={enter}>
          <div className="size-pair">
            <label>
              Width
              <input type="number" inputMode="numeric" min={lim.min_side} step={lim.multiple_of} placeholder={String(def.width)} {...field("width")} />
            </label>
            <label>
              Height
              <input type="number" inputMode="numeric" min={lim.min_side} step={lim.multiple_of} placeholder={String(def.height)} {...field("height")} />
            </label>
          </div>
          <span className="help">Both or neither, in multiples of {lim.multiple_of}.</span>
          {lim.steps && (
            <label>
              Steps
              <input type="number" inputMode="numeric" min={lim.steps[0]} max={lim.steps[1]} placeholder={String(def.steps ?? "")} {...field("steps")} />
              <span className="help">
                {lim.steps[0]} to {lim.steps[1]}. More steps: more detail, slower.
              </span>
            </label>
          )}
          {lim.cfg && (
            <label>
              CFG
              <input type="number" inputMode="decimal" min={lim.cfg[0]} max={lim.cfg[1]} step={0.1} placeholder={String(def.cfg ?? "")} {...field("cfg")} />
              <span className="help">
                {lim.cfg[0]} to {lim.cfg[1]}. How closely it follows the prompt.
              </span>
            </label>
          )}
          {lim.frames && (
            <label>
              Frames
              <input type="number" inputMode="numeric" min={lim.frames[0]} max={lim.frames[1]} placeholder={String(def.frames ?? "")} {...field("frames")} />
              <span className="help">
                {lim.frames[0]} to {lim.frames[1]}. Total frames per clip.
              </span>
            </label>
          )}
          {lim.fps && (
            <label>
              FPS
              <input type="number" inputMode="numeric" min={lim.fps[0]} max={lim.fps[1]} placeholder={String(def.fps ?? "")} {...field("fps")} />
              <span className="help">
                {lim.fps[0]} to {lim.fps[1]}. Playback frame rate.
              </span>
            </label>
          )}
          {lim.supports_negative && (
            <label>
              Negative prompt
              <textarea rows={2} maxLength={4000} placeholder={def.negative} {...field("negative")} />
            </label>
          )}
        </div>
      )}
      {error && <Alert>{error}</Alert>}
      <div className="actions">
        <button type="button" className="ghost" disabled={!view} onClick={() => put({})}>
          Reset to defaults
        </button>
        <button value="cancel">Cancel</button>
        <button type="button" className="primary" disabled={!view} onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}

/** What this computer can give models: the card at the top of Models. */
function ThisComputer({ hw, memory }: { hw: Hardware; memory: Memory }) {
  const gpu = hw.gpus?.[0];
  const { total_gb: total, models_gb: models, headroom_gb: headroom, system_gb: other } = memory;
  const kind = memory.unified ? (hw.backend === "mps" ? "unified memory" : "memory") : "graphics memory";
  const sub = [
    total > 0 && `${total.toFixed(0)} GB ${kind}`,
    hw.gpu_cores && `${hw.gpu_cores} GPU cores`,
    !memory.unified && `${hw.ram_gb.toFixed(0)} GB system memory`,
    hw.backend === "cpu" ? "no supported GPU, so images run on the processor" : hw.backend === "mps" ? "runs on Metal (MPS)" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const segments: [string, string, number][] = [
    ["on", "Memory for models", models],
    ["mid", "Safety headroom", headroom],
    ["", memory.unified ? "OS + other apps" : "Kept free", other],
  ];
  const shown = segments.filter(([, , gbs]) => gbs > 0.05);

  return (
    <section className="card hw" aria-labelledby="hw-title">
      <div className="hw-top">
        <span className="hw-icon" aria-hidden="true">
          <Icon name="cpu" size={22} />
        </span>
        <div className="hw-id">
          <span className="hw-label">This computer</span>
          <h2 id="hw-title">{gpu?.name ?? hw.cpu ?? "Unknown processor"}</h2>
        </div>
        <div className="hw-budget num">
          <strong>{models.toFixed(1)} GB</strong> for models
        </div>
      </div>
      {total > 0 && models > 0 && (
        <div className="stackbar" role="img" aria-label={shown.map(([, label, gbs]) => `${label} ${gbs.toFixed(1)} GB`).join(", ")}>
          {shown.map(([cls, label, gbs]) => (
            <span key={label} className={`seg ${cls}`} style={{ flexGrow: gbs }} />
          ))}
        </div>
      )}
      <div className="hw-foot num">
        <ul className="legend">
          {shown.map(([cls, label, gbs]) => (
            <li key={label}>
              <span className={`key ${cls}`} aria-hidden="true" />
              {label} <strong>{gbs.toFixed(1)} GB</strong>
            </li>
          ))}
        </ul>
        <span className="muted">
          {sub}
          {sub && " · "}
          {hw.disk_free_gb.toFixed(0)} GB free on disk
        </span>
      </div>
      {hw.warnings?.map((w) => (
        <p key={w} className="cap">
          {w}
        </p>
      ))}
    </section>
  );
}

// Mirrors engine_settings() in host/app/dashboard.py.
type Folder = { path: string; models: number; exists: boolean };
type EngineSettings = { folders: Folder[]; found: Folder[] };

/** Model folders from a ComfyUI already on this computer. The model in memory lives in Settings › Engine. */
function ComfyFolders({ onFolders }: { onFolders: () => void }) {
  const [settings, setSettings] = useState<EngineSettings | null>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<EngineSettings>("/api/v1/engine/settings").then(setSettings, (e) => setError(e.message));
  }, []);

  const save = (body: { folders: string[] }) => {
    setBusy(true);
    return api<EngineSettings>("/api/v1/engine/settings", { method: "PUT", body: JSON.stringify(body) })
      .then(
        (s) => {
          setSettings(s);
          setError(null);
          onFolders(); // linked models count as installed
          return true;
        },
        (e) => (setError(e.message), false),
      )
      .finally(() => setBusy(false));
  };
  const folders = settings?.folders.map((f) => f.path) ?? [];
  const link = (p: string) => save({ folders: [...folders, p] });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (path.trim()) link(path).then((ok) => ok && setPath(""));
  };
  return (
    <section className="card" aria-labelledby="folders-title">
      <div className="card-head">
        <h2 id="folders-title">Models from your ComfyUI</h2>
        <span className="cap">Linking restarts the engine</span>
      </div>
      <p className="muted small">Already have ComfyUI? Link its models folder and Glint Studio uses those files instead of downloading them again.</p>
      {error && <Alert>{error}</Alert>}
      {settings && (
        <ul className="folders">
          {settings.folders.map((f) => (
            <li key={f.path}>
              <code>{f.path}</code>
              <span className="muted small num">{f.exists ? `${f.models} model files` : "Not found"}</span>
              <button className="ghost small" disabled={busy} onClick={() => save({ folders: folders.filter((p) => p !== f.path) })}>
                Remove
              </button>
            </li>
          ))}
          {settings.found.map((f) => (
            <li key={f.path} className="found">
              <code>{f.path}</code>
              <span className="muted small num">Found · {f.models} model files</span>
              <button className="small" disabled={busy} onClick={() => link(f.path)}>
                Link
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="link-folder" onSubmit={submit}>
        <label className="sr-only" htmlFor="folder-path">
          ComfyUI folder
        </label>
        <input id="folder-path" value={path} onChange={(e) => setPath(e.target.value)} placeholder={"Paste a folder, e.g. C:\\ComfyUI_windows_portable\\ComfyUI"} />
        <button type="submit" className="small" disabled={busy || !path.trim()}>
          Link folder
        </button>
      </form>
    </section>
  );
}

type HfResult = {
  repo: string;
  name: string;
  author: string;
  downloads: number;
  family: string | null;
  family_label: string | null;
  supported: boolean;
  reason: string | null;
  file_name: string | null;
  bytes: number | null;
  precision: string | null;
  license: { name: string; url: string; commercial_ok: boolean };
  gated: boolean;
  model_id: string;
  added: boolean;
};

/** Featured compatible checkpoints + live search over Hugging Face (SDXL, SD 1.5, Flux.1). */
function HfSearch({ onAdded, onImport }: { onAdded: () => void; onImport: () => void }) {
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [results, setResults] = useState<HfResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = (q: string) => {
    setSearching(true);
    setError(null);
    setActiveQuery(q);
    api<{ results: HfResult[] }>(`/api/v1/local-models/search?q=${encodeURIComponent(q)}`)
      .then((r) => setResults(r.results), (err) => setError(err.message))
      .finally(() => setSearching(false));
  };

  useEffect(() => {
    load("");
  }, []);

  const search = (e: FormEvent) => {
    e.preventDefault();
    load(query.trim());
  };

  const reset = () => {
    setQuery("");
    load("");
  };

  const add = (r: HfResult) => {
    setAdding(r.repo);
    setError(null);
    api<{ id: string }>("/api/v1/local-models/search", {
      method: "POST",
      body: JSON.stringify({ repo: r.repo, file_name: r.file_name }),
    })
      .then(
        () => {
          setResults((prev) => prev?.map((item) => (item.repo === r.repo ? { ...item, added: true } : item)) ?? null);
          onAdded();
        },
        (err) => setError(err.message),
      )
      .finally(() => setAdding(null));
  };

  return (
    <section className="card list-card" aria-labelledby="hf-search-title">
      <div className="card-head">
        <div>
          <h2 id="hf-search-title">More from Hugging Face</h2>
          <span className="cap">
            {activeQuery
              ? `Search results for “${activeQuery}”`
              : "Compatible SDXL, SD 1.5, and Flux community checkpoints ready to add"}
          </span>
        </div>
      </div>
      <div style={{ padding: "0 18px 16px" }}>
        <form className="link-folder" onSubmit={search}>
          <label className="sr-only" htmlFor="hf-search-input">
            Search Hugging Face models
          </label>
          <input
            id="hf-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Hugging Face (e.g. juggernaut xl, animagine, flux)"
          />
          <button type="submit" className="small" disabled={searching || !query.trim()}>
            {searching ? "Searching…" : "Search"}
          </button>
          {activeQuery && (
            <button type="button" className="ghost small" onClick={reset} disabled={searching}>
              Clear
            </button>
          )}
        </form>
        {error && <Alert>{error}</Alert>}
      </div>
      {results === null && searching && <p className="model-row muted">Loading compatible Hugging Face models…</p>}
      {results && results.length === 0 && !searching && (
        <p className="model-row muted">{activeQuery ? "No matching safetensors models found." : "Connect to the internet to browse compatible Hugging Face models."}</p>
      )}
      {results && results.length > 0 && (
        <div className="hf-grid">
          {results.map((r) => (
            <article key={r.repo} className={r.supported ? "hf-card" : "hf-card off"}>
              <div className="hf-card-head">
                <strong>{r.name}</strong>
                <div className="meta-badges">
                  <span className="meta-badge">{r.family_label ?? "Unknown family"}</span>
                  {r.precision && <span className="meta-badge">{r.precision}</span>}
                </div>
              </div>
              <span className="muted small num">
                {r.author} · {r.downloads.toLocaleString()} downloads
                {r.bytes ? ` · ${gb(r.bytes)}` : ""}
              </span>
              {r.reason && <span className="muted small">{r.reason}</span>}
              <div className="hf-card-foot">
                <span className="meta-badge" title={r.license.name}>
                  {r.license.commercial_ok ? "Commercial ok" : r.license.name === "unknown" ? "License unknown" : "Non-commercial"}
                </span>
                {r.added ? (
                  <span className="status quiet">
                    <Icon name="check" size={14} />
                    Added
                  </span>
                ) : r.supported ? (
                  <button className="small" onClick={() => add(r)} disabled={adding !== null}>
                    <Icon name="download" size={16} />
                    {adding === r.repo ? "Adding…" : "Add"}
                  </button>
                ) : (
                  <button type="button" className="hf-import-btn" onClick={onImport}>
                    Import a ComfyUI workflow
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
