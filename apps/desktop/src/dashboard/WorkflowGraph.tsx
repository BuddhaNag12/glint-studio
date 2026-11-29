import {
  CircleNotch,
  CornersOut,
  GitBranch,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  Play,
  X,
} from "@phosphor-icons/react";
import { PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, JobEvent, onJobEvents } from "./api";
import { Alert } from "./ui";
import "./workflow-graph.css";

type WorkflowNodeRaw = {
  class_type: string;
  inputs?: Record<string, unknown>;
  _meta?: { title?: string; [key: string]: unknown };
};

type NodeInputTarget = {
  node_id: string;
  input_key: string;
};

type WorkflowMapping = {
  positive_prompt?: NodeInputTarget;
  negative_prompt?: NodeInputTarget;
  seed?: NodeInputTarget;
  steps?: NodeInputTarget;
  cfg?: NodeInputTarget;
  width?: NodeInputTarget;
  height?: NodeInputTarget;
  output_node_id?: string;
};

type WorkflowPayload = {
  model_id: string;
  name: string;
  workflow_name: string;
  workflow: Record<string, WorkflowNodeRaw>;
  mapping: WorkflowMapping;
};

type Edge = {
  id: string;
  fromNode: string;
  fromSlot: number;
  toNode: string;
  toInput: string;
};

type NodeBadge = {
  label: string;
  kind: "input" | "output";
};

type ScalarEntry = {
  key: string;
  display: string;
  full: string;
  mappedLabel: string | null;
};

type LayoutNode = {
  id: string;
  title: string;
  classType: string;
  x: number;
  y: number;
  width: number;
  height: number;
  col: number;
  inEdges: Edge[];
  outSlots: number[];
  badges: NodeBadge[];
  isOutput: boolean;
  isMapped: boolean;
  scalars: ScalarEntry[];
  hiddenScalars: number;
};

type GraphLayout = {
  nodes: LayoutNode[];
  nodeMap: Map<string, LayoutNode>;
  edges: Edge[];
  width: number;
  height: number;
};

const NODE_W = 268;
const HEAD_H = 52;
const PORTS_PAD_Y = 6;
const PORT_ROW_H = 22;
const COL_GAP = 88;
const ROW_GAP = 26;
const STAGE_PAD = 44;
const MAX_SCALARS = 6;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.0;

function compareNodeIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isInteger(na) && Number.isInteger(nb) && String(na) === a && String(nb) === b) {
    return na - nb;
  }
  return a.localeCompare(b);
}

function isLinkValue(value: unknown): value is [string | number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === "string" || typeof value[0] === "number") &&
    typeof value[1] === "number"
  );
}

function formatScalar(value: unknown): { display: string; full: string } {
  if (value === null || value === undefined) return { display: "–", full: "–" };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { display: '""', full: "(empty — filled by host)" };
    const clipped = trimmed.length > 28 ? `${trimmed.slice(0, 26)}…` : trimmed;
    return { display: clipped, full: trimmed };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    const s = String(value);
    return { display: s, full: s };
  }
  const json = JSON.stringify(value);
  return {
    display: json.length > 28 ? `${json.slice(0, 26)}…` : json,
    full: json,
  };
}

function buildMappingInfo(mapping: WorkflowMapping): {
  nodeBadges: Map<string, NodeBadge[]>;
  inputLabels: Map<string, string>;
} {
  const nodeBadges = new Map<string, NodeBadge[]>();
  const inputLabels = new Map<string, string>();

  const pushBadge = (nodeId: string, label: string, kind: "input" | "output") => {
    const list = nodeBadges.get(nodeId) ?? [];
    if (!list.some((b) => b.label === label && b.kind === kind)) {
      list.push({ label, kind });
      nodeBadges.set(nodeId, list);
    }
  };

  if (mapping.positive_prompt) {
    pushBadge(mapping.positive_prompt.node_id, "Prompt", "input");
    inputLabels.set(`${mapping.positive_prompt.node_id}:${mapping.positive_prompt.input_key}`, "Prompt");
  }
  if (mapping.negative_prompt) {
    pushBadge(mapping.negative_prompt.node_id, "Negative", "input");
    inputLabels.set(`${mapping.negative_prompt.node_id}:${mapping.negative_prompt.input_key}`, "Negative");
  }

  const w = mapping.width;
  const h = mapping.height;
  if (w && h && w.node_id === h.node_id) {
    pushBadge(w.node_id, "Size (Width × Height)", "input");
    inputLabels.set(`${w.node_id}:${w.input_key}`, "Width");
    inputLabels.set(`${h.node_id}:${h.input_key}`, "Height");
  } else {
    if (w) {
      pushBadge(w.node_id, "Width", "input");
      inputLabels.set(`${w.node_id}:${w.input_key}`, "Width");
    }
    if (h) {
      pushBadge(h.node_id, "Height", "input");
      inputLabels.set(`${h.node_id}:${h.input_key}`, "Height");
    }
  }

  if (mapping.steps) {
    pushBadge(mapping.steps.node_id, "Steps", "input");
    inputLabels.set(`${mapping.steps.node_id}:${mapping.steps.input_key}`, "Steps");
  }
  if (mapping.cfg) {
    pushBadge(mapping.cfg.node_id, "CFG", "input");
    inputLabels.set(`${mapping.cfg.node_id}:${mapping.cfg.input_key}`, "CFG");
  }
  if (mapping.seed) {
    pushBadge(mapping.seed.node_id, "Seed", "input");
    inputLabels.set(`${mapping.seed.node_id}:${mapping.seed.input_key}`, "Seed");
  }
  if (mapping.output_node_id) {
    pushBadge(mapping.output_node_id, "Output", "output");
  }

  return { nodeBadges, inputLabels };
}

function estimateNodeHeight(portsCount: number, badgesCount: number, scalarsCount: number, hasOverflow: boolean): number {
  const portsH = portsCount > 0 ? PORTS_PAD_Y * 2 + portsCount * PORT_ROW_H : 0;
  // Badges wrap at ~220px; allow generous height per badge pair so nodes never overlap vertically.
  const badgeRows = badgesCount > 0 ? Math.max(1, Math.ceil(badgesCount / 2)) : 0;
  const badgesH = badgeRows > 0 ? 14 + badgeRows * 22 : 0;
  const scalarsH = scalarsCount > 0 ? 15 + scalarsCount * 19 + (hasOverflow ? 18 : 0) : 0;
  return HEAD_H + portsH + badgesH + scalarsH + 4;
}

/** Deterministic left-to-right topological DAG layout with longest-upstream-depth columns. */
function layoutWorkflow(workflow: Record<string, WorkflowNodeRaw>, mapping: WorkflowMapping): GraphLayout {
  const nodeIds = Object.keys(workflow).sort(compareNodeIds);
  const nodeSet = new Set(nodeIds);
  const { nodeBadges, inputLabels } = buildMappingInfo(mapping);

  const edges: Edge[] = [];
  const inEdgesByNode = new Map<string, Edge[]>();
  const outSlotsByNode = new Map<string, Set<number>>();
  const scalarsByNode = new Map<string, ScalarEntry[]>();
  const predsByNode = new Map<string, Set<string>>();
  const succsByNode = new Map<string, Set<string>>();

  for (const id of nodeIds) {
    inEdgesByNode.set(id, []);
    outSlotsByNode.set(id, new Set());
    scalarsByNode.set(id, []);
    predsByNode.set(id, new Set());
    succsByNode.set(id, new Set());
  }

  for (const toNode of nodeIds) {
    const rawInputs = workflow[toNode]?.inputs ?? {};
    for (const [inputKey, rawVal] of Object.entries(rawInputs)) {
      if (isLinkValue(rawVal)) {
        const fromNode = String(rawVal[0]);
        const fromSlot = rawVal[1];
        if (nodeSet.has(fromNode)) {
          const edge: Edge = {
            id: `${fromNode}:${fromSlot}->${toNode}:${inputKey}`,
            fromNode,
            fromSlot,
            toNode,
            toInput: inputKey,
          };
          edges.push(edge);
          inEdgesByNode.get(toNode)!.push(edge);
          outSlotsByNode.get(fromNode)!.add(fromSlot);
          predsByNode.get(toNode)!.add(fromNode);
          succsByNode.get(fromNode)!.add(toNode);
          continue;
        }
      }
      const formatted = formatScalar(rawVal);
      const mappedLabel = inputLabels.get(`${toNode}:${inputKey}`) ?? null;
      scalarsByNode.get(toNode)!.push({
        key: inputKey,
        display: formatted.display,
        full: formatted.full,
        mappedLabel,
      });
    }
  }

  // Kahn's topological sort for longest-upstream-depth column assignment
  const inDegree = new Map<string, number>();
  const col = new Map<string, number>();
  for (const id of nodeIds) {
    inDegree.set(id, predsByNode.get(id)!.size);
    col.set(id, 0);
  }

  const queue = nodeIds.filter((id) => inDegree.get(id) === 0);
  const visited = new Set<string>();

  while (queue.length > 0) {
    const u = queue.shift()!;
    visited.add(u);
    const nextCol = (col.get(u) ?? 0) + 1;
    const succs = [...succsByNode.get(u)!].sort(compareNodeIds);
    for (const v of succs) {
      if (nextCol > (col.get(v) ?? 0)) {
        col.set(v, nextCol);
      }
      const rem = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, rem);
      if (rem === 0) {
        queue.push(v);
        queue.sort(compareNodeIds);
      }
    }
  }

  // Defensive fallback if an unexpected cycle exists
  for (const id of nodeIds) {
    if (!visited.has(id)) {
      col.set(id, 0);
    }
  }

  const maxCol = nodeIds.reduce((m, id) => Math.max(m, col.get(id) ?? 0), 0);
  const columns: string[][] = Array.from({ length: maxCol + 1 }, () => []);
  for (const id of nodeIds) {
    columns[col.get(id) ?? 0].push(id);
  }

  // Clean row ordering within each column via upstream barycenter
  const rowOrder = new Map<string, number>();
  for (let c = 0; c < columns.length; c++) {
    if (c === 0) {
      columns[c].sort(compareNodeIds);
    } else {
      columns[c].sort((a, b) => {
        const predsA = [...predsByNode.get(a)!];
        const predsB = [...predsByNode.get(b)!];
        const baryA =
          predsA.length > 0
            ? predsA.reduce((s, p) => s + (rowOrder.get(p) ?? 0), 0) / predsA.length
            : Number.MAX_SAFE_INTEGER;
        const baryB =
          predsB.length > 0
            ? predsB.reduce((s, p) => s + (rowOrder.get(p) ?? 0), 0) / predsB.length
            : Number.MAX_SAFE_INTEGER;
        if (Math.abs(baryA - baryB) > 1e-6) return baryA - baryB;
        return compareNodeIds(a, b);
      });
    }
    columns[c].forEach((id, idx) => rowOrder.set(id, idx));
  }

  // Build node metadata and heights
  const draftNodes = new Map<string, LayoutNode>();
  for (const id of nodeIds) {
    const raw = workflow[id];
    const inEdges = inEdgesByNode.get(id)!;
    const outSlots = [...outSlotsByNode.get(id)!].sort((a, b) => a - b);
    const badges = nodeBadges.get(id) ?? [];
    const allScalars = scalarsByNode.get(id)!;
    // Prioritize mapped scalars first so host-injected fields are always visible
    const sortedScalars = [...allScalars].sort(
      (a, b) => Number(Boolean(b.mappedLabel)) - Number(Boolean(a.mappedLabel)),
    );
    const visibleScalars = sortedScalars.slice(0, MAX_SCALARS);
    const hiddenScalars = Math.max(0, sortedScalars.length - visibleScalars.length);
    const portsCount = Math.max(inEdges.length, outSlots.length);
    const height = estimateNodeHeight(portsCount, badges.length, visibleScalars.length, hiddenScalars > 0);
    const isOutput = mapping.output_node_id === id;
    const isMapped = badges.some((b) => b.kind === "input");

    draftNodes.set(id, {
      id,
      title: raw._meta?.title?.trim() || raw.class_type,
      classType: raw.class_type,
      x: STAGE_PAD + (col.get(id) ?? 0) * (NODE_W + COL_GAP),
      y: 0,
      width: NODE_W,
      height,
      col: col.get(id) ?? 0,
      inEdges,
      outSlots,
      badges,
      isOutput,
      isMapped,
      scalars: visibleScalars,
      hiddenScalars,
    });
  }

  const colHeights = columns.map((ids) => {
    if (ids.length === 0) return 0;
    const sum = ids.reduce((acc, id) => acc + draftNodes.get(id)!.height, 0);
    return sum + (ids.length - 1) * ROW_GAP;
  });
  const maxColHeight = Math.max(0, ...colHeights);

  columns.forEach((ids, c) => {
    let cursorY = STAGE_PAD + (maxColHeight - colHeights[c]) / 2;
    for (const id of ids) {
      const node = draftNodes.get(id)!;
      node.y = cursorY;
      cursorY += node.height + ROW_GAP;
    }
  });

  const nodes = nodeIds.map((id) => draftNodes.get(id)!);
  const width = STAGE_PAD * 2 + (columns.length > 0 ? columns.length * NODE_W + (columns.length - 1) * COL_GAP : 320);
  const height = STAGE_PAD * 2 + Math.max(240, maxColHeight);

  return { nodes, nodeMap: draftNodes, edges, width, height };
}

function portY(node: LayoutNode, index: number): number {
  return node.y + HEAD_H + PORTS_PAD_Y + index * PORT_ROW_H + PORT_ROW_H / 2;
}

export function WorkflowModal({
  modelId,
  modelName,
  activeJob,
  onClose,
}: {
  modelId: string;
  modelName: string;
  activeJob?: JobEvent | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  const [data, setData] = useState<WorkflowPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [liveJob, setLiveJob] = useState<JobEvent | null>(activeJob ?? null);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; panX: number; panY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const fittedForModelRef = useRef<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (activeJob !== undefined) {
      setLiveJob(activeJob);
    }
  }, [activeJob]);

  useEffect(() => {
    return onJobEvents((event) => {
      if (event.model !== modelId) return;
      if (event.event === "done" || event.event === "failed" || event.event === "cancelled") {
        setLiveJob({ ...event, current_node: null });
      } else {
        setLiveJob(event);
      }
    });
  }, [modelId]);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    setSelectedId(null);
    fittedForModelRef.current = null;
    api<WorkflowPayload>(`/api/v1/local-models/${encodeURIComponent(modelId)}/workflow`).then(
      (payload) => {
        if (alive) setData(payload);
      },
      (err) => {
        if (alive) setError(err?.message ?? "Could not load workflow.");
      },
    );
    return () => {
      alive = false;
    };
  }, [modelId]);

  const layout = useMemo(() => (data ? layoutWorkflow(data.workflow, data.mapping) : null), [data]);

  const fitToView = useCallback(() => {
    const box = viewportRef.current;
    if (!box || !layout) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const pad = 28;
    const scaleX = (rect.width - pad * 2) / layout.width;
    const scaleY = (rect.height - pad * 2) / layout.height;
    const nextZoom = Math.min(1, Math.max(MIN_ZOOM, Math.min(scaleX, scaleY)));
    const nextX = (rect.width - layout.width * nextZoom) / 2;
    const nextY = (rect.height - layout.height * nextZoom) / 2;
    setZoom(nextZoom);
    setPan({ x: nextX, y: nextY });
  }, [layout]);

  useEffect(() => {
    if (!layout || fittedForModelRef.current === modelId) return;
    const raf = requestAnimationFrame(() => {
      fitToView();
      fittedForModelRef.current = modelId;
    });
    return () => cancelAnimationFrame(raf);
  }, [layout, modelId, fitToView]);

  const zoomAroundCenter = (factor: number) => {
    const box = viewportRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor));
    const ratio = nextZoom / zoom;
    setZoom(nextZoom);
    setPan((p) => ({
      x: cx - (cx - p.x) * ratio,
      y: cy - (cy - p.y) * ratio,
    }));
  };

  const resetZoom100 = () => {
    const box = viewportRef.current;
    if (!box || !layout) return;
    const rect = box.getBoundingClientRect();
    setZoom(1);
    setPan({
      x: (rect.width - layout.width) / 2,
      y: (rect.height - layout.height) / 2,
    });
  };

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !layout) return;
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      const box = viewportRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      setZoom((prevZoom) => {
        const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prevZoom * factor));
        const ratio = nextZoom / prevZoom;
        setPan((p) => ({
          x: mx - (mx - p.x) * ratio,
          y: my - (my - p.y) * ratio,
        }));
        return nextZoom;
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [layout]);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    suppressClickRef.current = false;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: pan.x,
      panY: pan.y,
      moved: false,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      d.moved = true;
      suppressClickRef.current = true;
    }
    setPan({ x: d.panX + dx, y: d.panY + dy });
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (!d.moved && !(e.target as HTMLElement).closest(".wf-node")) {
      setSelectedId(null);
    }
  };

  const isRunning = liveJob?.status === "running";
  const runningNodeId = isRunning ? liveJob?.current_node ?? null : null;
  const runningNode = runningNodeId ? layout?.nodeMap.get(runningNodeId) : undefined;
  const focusNodeId = runningNodeId ?? selectedId;

  return (
    <dialog
      ref={dialogRef}
      className="modal wf-modal"
      aria-labelledby="wf-modal-title"
      onClose={onClose}
      onClick={(e) => e.target === dialogRef.current && dialogRef.current?.close()}
    >
      <header className="wf-head">
        <div className="wf-title-wrap">
          <div className="wf-title-row">
            <h2 id="wf-modal-title">{data?.name ?? modelName} · Workflow</h2>
            {data && <span className="wf-file-chip">{data.workflow_name}.json</span>}
          </div>
          <span className="cap">Read-only ComfyUI execution graph and host-injected parameters</span>
        </div>
        <div className="wf-head-right">
          {isRunning && (
            <span className="wf-live-pill" role="status" aria-live="polite">
              <span className="wf-live-dot" aria-hidden="true" />
              {runningNode
                ? `Running #${runningNode.id} (${runningNode.title})`
                : `Running · ${Math.round((liveJob?.progress ?? 0) * 100)}%`}
            </span>
          )}
          <button
            type="button"
            className="icon"
            aria-label="Close workflow view"
            onClick={() => dialogRef.current?.close()}
          >
            <X size={18} weight="bold" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="wf-toolbar">
        <div className="wf-legend" aria-label="Workflow legend">
          <span className="wf-legend-item">
            <span className="wf-swatch mapped" aria-hidden="true" />
            Host-mapped input
          </span>
          <span className="wf-legend-item">
            <span className="wf-swatch output" aria-hidden="true" />
            Output node
          </span>
          <span className="wf-legend-item">
            <span className="wf-swatch running" aria-hidden="true" />
            Running node
          </span>
        </div>

        <div className="wf-controls" role="group" aria-label="Zoom controls">
          <button
            type="button"
            className="ghost wf-zoom-icon"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={!layout}
            onClick={() => zoomAroundCenter(1 / 1.2)}
          >
            <MagnifyingGlassMinus size={15} weight="duotone" aria-hidden="true" />
          </button>
          <span className="wf-zoom-readout">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="ghost wf-zoom-icon"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={!layout}
            onClick={() => zoomAroundCenter(1.2)}
          >
            <MagnifyingGlassPlus size={15} weight="duotone" aria-hidden="true" />
          </button>
          <button type="button" className="ghost" disabled={!layout} onClick={resetZoom100}>
            100%
          </button>
          <button type="button" disabled={!layout} onClick={fitToView} title="Fit workflow to window">
            <CornersOut size={14} weight="duotone" aria-hidden="true" />
            Fit
          </button>
        </div>
      </div>

      <div className="wf-body" ref={viewportRef}>
        {!data && !error && (
          <div className="wf-state" role="status">
            <div className="wf-state-card">
              <CircleNotch size={24} className="icon-svg spin" aria-hidden="true" />
              <span className="muted small">Loading workflow graph…</span>
            </div>
          </div>
        )}

        {error && (
          <div className="wf-state">
            <div className="wf-state-card">
              <Alert>{error}</Alert>
            </div>
          </div>
        )}

        {layout && (
          <>
            <div
              ref={canvasRef}
              className={`wf-canvas${dragging ? " dragging" : ""}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              <div
                className="wf-stage"
                style={{
                  width: layout.width,
                  height: layout.height,
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                }}
              >
                <svg className="wf-edges" width={layout.width} height={layout.height} aria-hidden="true">
                  {layout.edges.map((edge) => {
                    const from = layout.nodeMap.get(edge.fromNode);
                    const to = layout.nodeMap.get(edge.toNode);
                    if (!from || !to) return null;
                    const outIdx = Math.max(0, from.outSlots.indexOf(edge.fromSlot));
                    const inIdx = Math.max(0, to.inEdges.indexOf(edge));
                    const x1 = from.x + from.width;
                    const y1 = portY(from, outIdx);
                    const x2 = to.x;
                    const y2 = portY(to, inIdx);
                    const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
                    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                    const touchesFocus =
                      focusNodeId !== null && (edge.fromNode === focusNodeId || edge.toNode === focusNodeId);
                    const cls = focusNodeId
                      ? touchesFocus
                        ? "wf-edge active"
                        : "wf-edge dim"
                      : "wf-edge";
                    return <path key={edge.id} className={cls} d={d} />;
                  })}
                </svg>

                {layout.nodes.map((node) => {
                  const isNodeRunning = runningNodeId === node.id;
                  const isSelected = selectedId === node.id;
                  const portsCount = Math.max(node.inEdges.length, node.outSlots.length);
                  const cls = [
                    "wf-node",
                    node.isMapped && "mapped",
                    node.isOutput && "output",
                    isSelected && "selected",
                    isNodeRunning && "running",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  return (
                    <article
                      key={node.id}
                      className={cls}
                      style={{ left: node.x, top: node.y, width: node.width }}
                      aria-label={`${node.title} (${node.classType}) #${node.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false;
                          return;
                        }
                        setSelectedId((prev) => (prev === node.id ? null : node.id));
                      }}
                    >
                      <div className="wf-node-head">
                        <div className="wf-node-title-row">
                          <span className="wf-node-title" title={node.title}>
                            {node.title}
                          </span>
                          <span className="wf-node-id">#{node.id}</span>
                        </div>
                        <span className="wf-node-type" title={node.classType}>
                          {node.classType}
                        </span>
                      </div>

                      {portsCount > 0 && (
                        <div className="wf-node-ports">
                          {Array.from({ length: portsCount }, (_, i) => {
                            const inEdge = node.inEdges[i];
                            const outSlot = node.outSlots[i];
                            return (
                              <div key={i} className="wf-port-row">
                                {inEdge && (
                                  <>
                                    <span className="wf-pin in" aria-hidden="true" />
                                    <span className="wf-port-in" title={`${inEdge.toInput} ← #${inEdge.fromNode}:${inEdge.fromSlot}`}>
                                      <span className="wf-port-label">{inEdge.toInput}</span>
                                    </span>
                                  </>
                                )}
                                {outSlot !== undefined && (
                                  <>
                                    <span className="wf-port-out" title={`Output slot ${outSlot}`}>
                                      out:{outSlot}
                                    </span>
                                    <span className="wf-pin out" aria-hidden="true" />
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {(isNodeRunning || node.badges.length > 0) && (
                        <div className="wf-node-badges">
                          {isNodeRunning && (
                            <span className="wf-badge running">
                              <Play size={10} weight="fill" aria-hidden="true" />
                              Running
                            </span>
                          )}
                          {node.badges.map((b) => (
                            <span
                              key={`${b.kind}-${b.label}`}
                              className={`wf-badge ${b.kind}`}
                              title={
                                b.kind === "output"
                                  ? "Host reads generated image(s) from this node"
                                  : `Host fills in ${b.label}`
                              }
                            >
                              {b.kind === "input" && <GitBranch size={10} weight="bold" aria-hidden="true" />}
                              {b.label}
                            </span>
                          ))}
                        </div>
                      )}

                      {node.scalars.length > 0 && (
                        <div className="wf-node-scalars">
                          {node.scalars.map((s) => (
                            <div key={s.key} className="wf-scalar-row">
                              <span className={`wf-scalar-key${s.mappedLabel ? " mapped" : ""}`}>{s.key}</span>
                              <span
                                className={`wf-scalar-val${s.mappedLabel ? " overridden" : ""}`}
                                title={s.mappedLabel ? `${s.mappedLabel} (set by host): ${s.full}` : s.full}
                              >
                                {s.display}
                              </span>
                            </div>
                          ))}
                          {node.hiddenScalars > 0 && (
                            <span className="cap">+{node.hiddenScalars} more</span>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
            <div className="wf-hint">Drag to pan · Scroll to zoom · Click a node to highlight links</div>
          </>
        )}
      </div>
    </dialog>
  );
}
