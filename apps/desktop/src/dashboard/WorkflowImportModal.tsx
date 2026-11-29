import { ChangeEvent, DragEvent, useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { Alert, Icon } from "./ui";
import "./workflow-import.css";

type Category = "photo" | "art" | "text";

type NodeInputTarget = {
  node_id: string;
  input_key: string;
};

type InspectedInput = {
  key: string;
  value: string | number | boolean | null;
  type: string;
};

type InspectedNode = {
  id: string;
  class_type: string;
  title: string;
  editable_inputs: InspectedInput[];
};

type InspectResponse = {
  workflow: Record<string, unknown>;
  nodes: InspectedNode[];
  suggested_mapping: {
    positive_prompt?: NodeInputTarget;
    negative_prompt?: NodeInputTarget;
    seed?: NodeInputTarget;
    steps?: NodeInputTarget;
    cfg?: NodeInputTarget;
    width?: NodeInputTarget;
    height?: NodeInputTarget;
    output_node_id?: string;
  };
  suggested_defaults: {
    name: string;
    steps: number | null;
    cfg: number | null;
    width: number;
    height: number;
    supports_negative: boolean;
    supports_seed: boolean;
  };
  loaders: string[];
};

const SEP = "\u0000";

function encodeTarget(t?: NodeInputTarget | null): string {
  return t ? `${t.node_id}${SEP}${t.input_key}` : "";
}

function decodeTarget(val: string): NodeInputTarget | null {
  if (!val) return null;
  const idx = val.indexOf(SEP);
  if (idx < 0) return null;
  return { node_id: val.slice(0, idx), input_key: val.slice(idx + SEP.length) };
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function prettifyStem(stem: string): string {
  return stem.replace(/[_-]+/g, " ").trim();
}

function formatPreview(v: string | number | boolean | null): string {
  if (v === null) return "null";
  const s = String(v);
  return s.length > 28 ? `${s.slice(0, 28)}…` : s;
}

function numericInputValue(nodes: InspectedNode[], encoded: string): number | null {
  const t = decodeTarget(encoded);
  if (!t) return null;
  const node = nodes.find((n) => n.id === t.node_id);
  const inp = node?.editable_inputs.find((i) => i.key === t.input_key);
  return typeof inp?.value === "number" ? inp.value : null;
}

const CATEGORIES: [Category, string][] = [
  ["photo", "Photo"],
  ["art", "Anime & art"],
  ["text", "Text in images"],
];

export default function WorkflowImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (modelId: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  const [step, setStep] = useState<1 | 2>(1);
  const [rawJson, setRawJson] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectResponse | null>(null);

  // Step 2 form state
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);

  const [positivePrompt, setPositivePrompt] = useState("");
  const [negativePrompt, setNegativePrompt] = useState("");
  const [widthTarget, setWidthTarget] = useState("");
  const [heightTarget, setHeightTarget] = useState("");
  const [seedTarget, setSeedTarget] = useState("");
  const [stepsTarget, setStepsTarget] = useState("");
  const [cfgTarget, setCfgTarget] = useState("");
  const [outputNodeId, setOutputNodeId] = useState("");

  const [defaultWidth, setDefaultWidth] = useState("1024");
  const [defaultHeight, setDefaultHeight] = useState("1024");
  const [defaultSteps, setDefaultSteps] = useState("");
  const [defaultCfg, setDefaultCfg] = useState("");

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const inspect = async (sourceJson: string, fallbackName = "") => {
    setInspecting(true);
    setError(null);
    try {
      const res = await api<InspectResponse>("/api/v1/workflows/inspect", {
        method: "POST",
        body: JSON.stringify({ workflow: sourceJson }),
      });
      setInspected(res);
      const initialName = fallbackName || res.suggested_defaults.name || "Custom workflow";
      setName(initialName);
      setId(slugify(initialName) || "custom-workflow");
      setIdTouched(false);
      setDescription("");
      setCategories([]);

      const m = res.suggested_mapping;
      setPositivePrompt(encodeTarget(m.positive_prompt));
      setNegativePrompt(encodeTarget(m.negative_prompt));
      setWidthTarget(encodeTarget(m.width));
      setHeightTarget(encodeTarget(m.height));
      setSeedTarget(encodeTarget(m.seed));
      setStepsTarget(encodeTarget(m.steps));
      setCfgTarget(encodeTarget(m.cfg));
      setOutputNodeId(m.output_node_id ?? "");

      setDefaultWidth(String(res.suggested_defaults.width || 1024));
      setDefaultHeight(String(res.suggested_defaults.height || 1024));
      setDefaultSteps(res.suggested_defaults.steps !== null ? String(res.suggested_defaults.steps) : "");
      setDefaultCfg(res.suggested_defaults.cfg !== null ? String(res.suggested_defaults.cfg) : "");
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to inspect workflow.");
    } finally {
      setInspecting(false);
    }
  };

  const handleFile = async (file: File) => {
    try {
      const text = await file.text();
      setRawJson(text);
      const stem = prettifyStem(file.name.replace(/\.json$/i, ""));
      await inspect(text, stem);
    } catch {
      setError("Couldn't read that file.");
    }
  };

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
    e.target.value = "";
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
  };

  const onNameChange = (value: string) => {
    setName(value);
    if (!idTouched) {
      setId(slugify(value));
    }
  };

  const toggleCategory = (cat: Category) => {
    setCategories((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]));
  };

  const onStepsTargetChange = (val: string) => {
    setStepsTarget(val);
    if (inspected) {
      const v = numericInputValue(inspected.nodes, val);
      if (v !== null && v >= 1) setDefaultSteps(String(Math.round(v)));
    }
  };

  const onCfgTargetChange = (val: string) => {
    setCfgTarget(val);
    if (inspected) {
      const v = numericInputValue(inspected.nodes, val);
      if (v !== null && v >= 0) setDefaultCfg(String(Math.round(v * 100) / 100));
    }
  };

  const onWidthTargetChange = (val: string) => {
    setWidthTarget(val);
    if (inspected) {
      const v = numericInputValue(inspected.nodes, val);
      if (v !== null && v >= 64) setDefaultWidth(String(Math.round(v)));
    }
  };

  const onHeightTargetChange = (val: string) => {
    setHeightTarget(val);
    if (inspected) {
      const v = numericInputValue(inspected.nodes, val);
      if (v !== null && v >= 64) setDefaultHeight(String(Math.round(v)));
    }
  };

  const save = async () => {
    if (!inspected) return;
    const pos = decodeTarget(positivePrompt);
    if (!pos) {
      setError("Choose which node input receives the positive prompt.");
      return;
    }
    const cleanId = id.trim();
    if (!cleanId) {
      setError("Enter a workflow ID.");
      return;
    }
    const w = Number(defaultWidth);
    const h = Number(defaultHeight);
    if (!Number.isFinite(w) || !Number.isFinite(h)) {
      setError("Enter valid default width and height.");
      return;
    }
    const stepsVal = defaultSteps.trim() === "" ? null : Number(defaultSteps);
    const cfgVal = defaultCfg.trim() === "" ? null : Number(defaultCfg);

    setSaving(true);
    setError(null);
    try {
      const mapping: Record<string, unknown> = {
        positive_prompt: pos,
      };
      const neg = decodeTarget(negativePrompt);
      if (neg) mapping.negative_prompt = neg;
      const seed = decodeTarget(seedTarget);
      if (seed) mapping.seed = seed;
      const st = decodeTarget(stepsTarget);
      if (st) mapping.steps = st;
      const cg = decodeTarget(cfgTarget);
      if (cg) mapping.cfg = cg;
      const wt = decodeTarget(widthTarget);
      if (wt) mapping.width = wt;
      const ht = decodeTarget(heightTarget);
      if (ht) mapping.height = ht;
      if (outputNodeId) mapping.output_node_id = outputNodeId;

      const created = await api<{ id: string }>("/api/v1/workflows", {
        method: "POST",
        body: JSON.stringify({
          id: cleanId,
          name: name.trim(),
          description: description.trim(),
          categories,
          workflow: inspected.workflow,
          mapping,
          steps: stepsVal !== null && Number.isFinite(stepsVal) ? Math.round(stepsVal) : null,
          cfg: cfgVal !== null && Number.isFinite(cfgVal) ? cfgVal : null,
          width: Math.round(w),
          height: Math.round(h),
        }),
      });
      onImported(created.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save workflow.");
    } finally {
      setSaving(false);
    }
  };

  const renderInputOptions = () =>
    inspected?.nodes
      .filter((n) => n.editable_inputs.length > 0)
      .map((n) => (
        <optgroup key={n.id} label={`[${n.id}] ${n.title ? `${n.title} (${n.class_type})` : n.class_type}`}>
          {n.editable_inputs.map((inp) => (
            <option key={inp.key} value={encodeTarget({ node_id: n.id, input_key: inp.key })}>
              {inp.key} ({formatPreview(inp.value)})
            </option>
          ))}
        </optgroup>
      ));

  return (
    <dialog
      ref={ref}
      className="modal workflow-import-modal"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && ref.current?.close()}
    >
      <div className="wf-modal-head">
        <div>
          <h2 id={titleId}>Import ComfyUI workflow</h2>
          <span className="cap">
            {step === 1 ? "Step 1 of 2 · Load an API-format workflow JSON" : "Step 2 of 2 · Review detected inputs and defaults"}
          </span>
        </div>
        <button type="button" className="icon" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>

      <div className="wf-modal-body">
        {error && <Alert>{error}</Alert>}

        {step === 1 ? (
          <>
            <div
              className={`wf-dropzone${dragOver ? " over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
            >
              <Icon name="box" size={24} />
              <strong>Drop a ComfyUI workflow .json file here</strong>
              <span className="small muted">
                In ComfyUI, enable Dev mode Options in Settings and click <strong>Save (API Format)</strong>.
              </span>
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={onFileChange}
              />
              <button type="button" className="small" onClick={() => fileRef.current?.click()} disabled={inspecting}>
                Choose .json file
              </button>
            </div>

            <label className="field">
              Or paste workflow JSON
              <textarea
                className="wf-json-input"
                value={rawJson}
                onChange={(e) => setRawJson(e.target.value)}
                placeholder='{"3": {"class_type": "KSampler", "inputs": {...}}, ...}'
              />
            </label>
          </>
        ) : (
          inspected && (
            <>
              <div className="wf-loaders">
                <span className="small">
                  <strong>Model files referenced by this workflow</strong>
                </span>
                {inspected.loaders.length > 0 ? (
                  <>
                    <div className="wf-loader-list">
                      {inspected.loaders.map((file) => (
                        <code key={file}>{file}</code>
                      ))}
                    </div>
                    <span className="help">
                      Glint Studio runs this workflow using these files already inside your ComfyUI folders.
                    </span>
                  </>
                ) : (
                  <span className="help">No standard loader nodes detected. Make sure ComfyUI has any models this graph uses.</span>
                )}
              </div>

              <div className="wf-grid">
                <label className="field">
                  Model name
                  <input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="My Custom Workflow" />
                </label>
                <label className="field">
                  Model ID
                  <input
                    value={id}
                    onChange={(e) => {
                      setIdTouched(true);
                      setId(e.target.value);
                    }}
                    placeholder="my-custom-workflow"
                  />
                  <span className="help">Lowercase letters, digits, - and _</span>
                </label>
                <label className="field wf-grid-full">
                  Description
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Optional short note shown in Models"
                  />
                </label>
              </div>

              <fieldset className="chips">
                <legend>Good for</legend>
                <div className="chip-row">
                  {CATEGORIES.map(([cat, label]) => (
                    <label key={cat} className="chip">
                      <input type="checkbox" checked={categories.includes(cat)} onChange={() => toggleCategory(cat)} />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="wf-section">
                <h3>Node inputs</h3>
                <div className="wf-grid">
                  <label className="field">
                    Positive prompt (required)
                    <select value={positivePrompt} onChange={(e) => setPositivePrompt(e.target.value)}>
                      <option value="">Select input…</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Negative prompt
                    <select value={negativePrompt} onChange={(e) => setNegativePrompt(e.target.value)}>
                      <option value="">None (not supported)</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Width
                    <select value={widthTarget} onChange={(e) => onWidthTargetChange(e.target.value)}>
                      <option value="">None</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Height
                    <select value={heightTarget} onChange={(e) => onHeightTargetChange(e.target.value)}>
                      <option value="">None</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Seed
                    <select value={seedTarget} onChange={(e) => setSeedTarget(e.target.value)}>
                      <option value="">None</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Steps
                    <select value={stepsTarget} onChange={(e) => onStepsTargetChange(e.target.value)}>
                      <option value="">None</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    CFG
                    <select value={cfgTarget} onChange={(e) => onCfgTargetChange(e.target.value)}>
                      <option value="">None</option>
                      {renderInputOptions()}
                    </select>
                  </label>
                  <label className="field">
                    Output node
                    <select value={outputNodeId} onChange={(e) => setOutputNodeId(e.target.value)}>
                      <option value="">Auto (first output)</option>
                      {inspected.nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          [{n.id}] {n.title ? `${n.title} (${n.class_type})` : n.class_type}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <div className="wf-section">
                <h3>Default settings</h3>
                <div className="wf-grid">
                  <label className="field">
                    Default width
                    <input type="number" min={64} step={8} value={defaultWidth} onChange={(e) => setDefaultWidth(e.target.value)} />
                  </label>
                  <label className="field">
                    Default height
                    <input type="number" min={64} step={8} value={defaultHeight} onChange={(e) => setDefaultHeight(e.target.value)} />
                  </label>
                  <label className="field">
                    Default steps
                    <input
                      type="number"
                      min={1}
                      placeholder="None"
                      value={defaultSteps}
                      onChange={(e) => setDefaultSteps(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    Default CFG
                    <input
                      type="number"
                      min={0}
                      step={0.1}
                      placeholder="None"
                      value={defaultCfg}
                      onChange={(e) => setDefaultCfg(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            </>
          )
        )}
      </div>

      <div className="wf-actions">
        {step === 2 && (
          <button
            type="button"
            className="ghost"
            onClick={() => {
              setStep(1);
              setError(null);
            }}
            disabled={saving}
          >
            Back
          </button>
        )}
        <div className="wf-actions-right">
          <button type="button" onClick={() => ref.current?.close()} disabled={inspecting || saving}>
            Cancel
          </button>
          {step === 1 ? (
            <button
              type="button"
              className="primary"
              disabled={inspecting || !rawJson.trim()}
              onClick={() => inspect(rawJson)}
            >
              {inspecting ? "Inspecting…" : "Inspect workflow"}
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={saving || !name.trim() || !id.trim() || !positivePrompt}
              onClick={save}
            >
              {saving ? "Importing…" : "Import workflow"}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
