import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Alert, Icon, Tabs, useConfirm } from "./ui";

// Mirrors History.list in host/app/history.py. created is unix seconds; width to negative come from the job.
export type HistoryItem = {
  id: string;
  created: number;
  prompt: string;
  model: string;
  style: string | null;
  seed: number | null;
  elapsed_ms: number | null;
  width?: number;
  height?: number;
  steps?: number | null;
  cfg?: number | null;
  negative?: string | null;
  frames?: number | null;
  fps?: number | null;
  mime_type?: string | null;
  media_type?: "image" | "video" | null;
};

// shortcut: thumbnails are the full images (the host has no image library to shrink them), fetched as they
// scroll into view and the last 60 kept; fine on this computer, slow over the public link.
const seen = new Map<string, Promise<string>>();
export function imageOf(id: string): Promise<string> {
  let p = seen.get(id);
  if (!p) {
    p = api<{ b64_json: string }>(`/api/v1/history/${id}`).then((r) => r.b64_json);
    p.catch(() => seen.delete(id));
    seen.set(id, p);
    if (seen.size > 60) seen.delete(seen.keys().next().value!);
  }
  return p;
}

const when = (s: number) => new Date(s * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "short" });

/** Past images from every session, newest first, with search. `refresh` changes when a new image is made. */
export default function History({
  refresh,
  names,
  onOpen,
  onUse,
  onAgain,
  onAnimate,
}: {
  refresh: number;
  names: (h: HistoryItem) => { model: string; style: string };
  onOpen: (h: HistoryItem, image: string) => void;
  onUse: (h: HistoryItem) => void;
  onAgain: (h: HistoryItem) => void;
  onAnimate?: (h: HistoryItem, image: string) => void;
}) {
  const [q, setQ] = useState("");
  const [mediaFilter, setMediaFilter] = useState<"all" | "image" | "video">("all");
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const confirm = useConfirm();

  const removeOne = (h: HistoryItem) =>
    api(`/api/v1/history/${h.id}`, { method: "DELETE" }).then(
      () => {
        seen.delete(h.id);
        setItems((all) => all?.filter((x) => x.id !== h.id) ?? null);
      },
      (e) => setError(e.message),
    );

  const clearAll = () =>
    confirm.ask({ title: "Clear all images?", body: "Every saved image and video goes from History.", action: "Clear all" }).then((ok) => {
      if (!ok) return;
      api("/api/v1/history", { method: "DELETE" }).then(
        () => {
          seen.clear();
          setItems([]);
          setNext(null);
        },
        (e) => setError(e.message),
      );
    });

  const load = (before?: string) => {
    const n = ++seq.current; // a slower, older search never overwrites a newer one
    const query = `q=${encodeURIComponent(q.trim())}&limit=30${before ? `&before=${before}` : ""}`;
    api<{ items: HistoryItem[]; next: string | null }>(`/api/v1/history?${query}`).then(
      (r) => {
        if (n !== seq.current) return;
        setItems((all) => (before ? [...(all ?? []), ...r.items] : r.items));
        setNext(r.next);
        setError(null);
      },
      (e) => n === seq.current && setError(e.message),
    );
  };
  useEffect(() => {
    const timer = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(timer);
  }, [q, refresh]);

  const visible = items?.filter((h) => {
    const isVid = h.media_type === "video" || h.mime_type?.startsWith("video/");
    if (mediaFilter === "video") return isVid;
    if (mediaFilter === "image") return !isVid;
    return true;
  });

  return (
    <div className="history">
      <input type="search" aria-label="Search past generations" placeholder="Search prompts" value={q} onChange={(e) => setQ(e.target.value)} />
      {items && items.some((h) => h.media_type === "video" || h.mime_type?.startsWith("video/")) && (
        <Tabs
          label="Filter gallery"
          value={mediaFilter}
          onChange={setMediaFilter}
          options={[
            ["all", "All"],
            ["image", "Images"],
            ["video", "Videos"],
          ]}
        />
      )}
      {error && <Alert>{error}</Alert>}
      {visible?.length === 0 && (
        <p className="muted small">
          {q.trim() || mediaFilter !== "all" ? "No results match." : "Images and videos you generate show up here."}
        </p>
      )}
      <ul className="gallery-grid">
        {visible?.map((h) => {
          const { model, style } = names(h);
          const isVid = h.media_type === "video" || h.mime_type?.startsWith("video/");
          const tip = [h.prompt, model, style, h.frames && `${h.frames}f`, when(h.created)].filter(Boolean).join(" · ");
          return (
            <li key={h.id} className="gallery-tile">
              <button
                type="button"
                className="thumb"
                title={tip}
                aria-label={`Open: ${h.prompt}`}
                onClick={() => imageOf(h.id).then((b) => onOpen(h, b), (e) => setError(e.message))}
              >
                <Thumb id={h.id} mime={h.mime_type ?? undefined} mediaType={h.media_type ?? undefined} />
                {isVid && (
                  <span className="gallery-badge" aria-hidden="true">
                    <Icon name="film" size={11} />
                    {h.frames ? `${h.frames}f` : "Video"}
                  </span>
                )}
              </button>
              <div className="gallery-acts">
                {!isVid && onAnimate && (
                  <button
                    type="button"
                    className="icon"
                    aria-label="Animate image to video"
                    title="Animate"
                    onClick={() => imageOf(h.id).then((b) => onAnimate(h, b), (e) => setError(e.message))}
                  >
                    <Icon name="film" size={14} />
                  </button>
                )}
                <button type="button" className="icon" aria-label="Use these settings" title="Reuse settings" onClick={() => onUse(h)}>
                  <Icon name="pencil" size={14} />
                </button>
                <button type="button" className="icon" aria-label="Make a new variation" title="Try again" onClick={() => onAgain(h)}>
                  <Icon name="refresh" size={14} />
                </button>
                <button type="button" className="icon danger" aria-label="Delete item" title="Delete" onClick={() => removeOne(h)}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {next && (
        <button type="button" className="ghost small" onClick={() => load(next)}>
          Show more
        </button>
      )}
      {items && items.length > 0 && (
        <button type="button" className="ghost small" onClick={clearAll}>
          <Icon name="trash" size={16} />
          Clear all media
        </button>
      )}
      {confirm.dialog}
    </div>
  );
}

/** The image or video, fetched once it's near the screen. */
function Thumb({ id, mime, mediaType }: { id: string; mime?: string; mediaType?: "image" | "video" }) {
  const [src, setSrc] = useState<string>();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        imageOf(id).then((b) => live && setSrc(b), () => {});
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [id]);
  const resolvedMime = mime || (mediaType === "video" ? "video/mp4" : "image/png");
  const isVideo = resolvedMime.startsWith("video/");
  return (
    <span ref={ref}>
      {src &&
        (isVideo ? (
          <video src={`data:${resolvedMime};base64,${src}`} muted playsInline preload="metadata" />
        ) : (
          <img src={`data:${resolvedMime};base64,${src}`} alt="" />
        ))}
    </span>
  );
}
