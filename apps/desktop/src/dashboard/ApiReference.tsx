import { useEffect, useMemo, useState } from "react";
import { api, Connection, Model, Style } from "./api";
import { Alert, CopyButton, Icon, Tabs } from "./ui";
import "./api-reference.css";

type Method = "GET" | "POST" | "PATCH" | "DELETE" | "WS";
type CategoryId = "all" | "chat" | "models" | "history" | "system" | "video" | "errors";
type Lang = "curl" | "python" | "js";

type FieldSpec = {
  name: string;
  type: string;
  required?: boolean;
  notes: string;
};

type Ctx = {
  url: string;
  key: string;
  modelId: string;
  model: Model | undefined;
  styleId: string;
  prompt: string;
};

type EndpointSpec = {
  id: string;
  category: Exclude<CategoryId, "all" | "errors">;
  method: Method;
  path: string;
  title: string;
  summary: string;
  auth: string;
  chatUsed?: boolean;
  planned?: boolean;
  responseStatus: string;
  headers?: string[];
  queryOrPath?: FieldSpec[];
  requestFields?: FieldSpec[];
  requestExample?: (ctx: Ctx) => Record<string, unknown> | null;
  responseExample: (ctx: Ctx) => Record<string, unknown> | string;
  notes?: string[];
  testPath?: (ctx: Ctx) => string;
  supportsPostTry?: boolean;
};

const CATEGORIES: [CategoryId, string][] = [
  ["all", "All"],
  ["chat", "Chat & Generation"],
  ["models", "Models & Workflows"],
  ["history", "Chats & History"],
  ["system", "Health & MCP"],
  ["video", "Video (Planned)"],
  ["errors", "Error Codes"],
];

const ERROR_CODES: { code: string; status: number; meaning: string }[] = [
  { code: "engine_down", status: 503, meaning: "Local or remote ComfyUI is unreachable." },
  { code: "model_missing", status: 409, meaning: "Model weights are not downloaded or not found in ComfyUI." },
  { code: "workflow_failed", status: 500, meaning: "ComfyUI rejected or failed the workflow graph." },
  { code: "bad_params", status: 422, meaning: "Request parameters violate the model's schema or catalog limits." },
  { code: "unauthorized", status: 401, meaning: "Missing or wrong Glint Studio API key." },
  { code: "forbidden", status: 403, meaning: "Valid key lacks required scope (e.g., `cloud` or main-key access)." },
  { code: "daily_cap", status: 429, meaning: "Issued key exceeded its rolling 24-hour image limit." },
  { code: "not_found", status: 404, meaning: "Requested model, job, workflow, chat, or history item does not exist." },
  { code: "timeout", status: 504, meaning: "Queue wait timeout or generation run timeout exceeded." },
  { code: "provider_auth", status: 502, meaning: "Upstream cloud provider or Hugging Face rejected your configured token/key." },
  { code: "provider_quota", status: 429, meaning: "Upstream cloud provider returned rate-limit, quota, or billing failure." },
  { code: "provider_rejected", status: 422, meaning: "Upstream cloud provider refused the prompt (content policy)." },
  { code: "provider_down", status: 503, meaning: "Upstream cloud provider or Hugging Face API unreachable." },
];

const sampleSizeOf = (m?: Model): string => {
  if (!m) return "1024x1024";
  const first = Object.values(m.limits.sizes)[0];
  return first ? `${first[0]}x${first[1]}` : "1024x1024";
};

const ENDPOINTS: EndpointSpec[] = [
  {
    id: "jobs-create",
    category: "chat",
    method: "POST",
    path: "/api/v1/jobs",
    title: "Create generation job (Chat primary)",
    summary: "What the Chat UI calls when you send a prompt. Queues a local GPU or cloud generation job and returns immediately.",
    auth: "API key (`Authorization: Bearer <key>` or `X-API-Key`)",
    chatUsed: true,
    responseStatus: "202 Accepted",
    requestFields: [
      { name: "prompt", type: "string", required: true, notes: "1–4000 chars, non-blank." },
      { name: "model", type: "string | null", notes: "Catalog or imported model id; defaults to z-image-turbo." },
      { name: "style", type: "string | null", notes: "Style id from GET /api/v1/styles." },
      { name: "size", type: "string | null", notes: '"auto" or "<W>x<H>" inside model limits.' },
      { name: "quality", type: '"fast" | "standard" | "best" | "auto"', notes: "Applies the model's quality preset." },
      { name: "n", type: "integer", notes: "1–10 images (clamped to model limits.n_max)." },
      { name: "response_format", type: '"b64_json" | "url"', notes: 'Default "b64_json".' },
      { name: "negative_prompt", type: "string | null", notes: "Max 4000 chars; added after style + model negatives if supported." },
      { name: "seed", type: "integer | null", notes: "-1 to 2^63-1 (-1 = random seed)." },
      { name: "steps", type: "integer | null", notes: "1–150, checked against model limits.steps." },
      { name: "cfg", type: "number | null", notes: "0.0–30.0, checked against model limits.cfg." },
    ],
    requestExample: ({ prompt, modelId, styleId, model }) => ({
      prompt,
      model: modelId,
      style: styleId || undefined,
      size: sampleSizeOf(model),
      quality: "standard",
      response_format: "b64_json",
    }),
    responseExample: () => ({
      id: "8b9c1f20b1ab4e89a4d2c7f34e9b6c10",
      status: "queued",
      queue_position: 1,
    }),
    notes: [
      "Track live progress, previews, and executing ComfyUI node IDs over WS /api/v1/events, or poll GET /api/v1/jobs/{job_id}.",
      "A key without `cloud` scope receives 403 `forbidden` when requesting a cloud model.",
    ],
    supportsPostTry: true,
  },
  {
    id: "jobs-get",
    category: "chat",
    method: "GET",
    path: "/api/v1/jobs/{job_id}",
    title: "Get job status & output",
    summary: "Fetch current job status, progress, active ComfyUI node, and base64/URL results once finished.",
    auth: "API key (scoped to key owner unless main key)",
    chatUsed: true,
    responseStatus: "200 OK",
    queryOrPath: [{ name: "job_id", type: "path string", required: true, notes: "Job id returned by POST /api/v1/jobs." }],
    responseExample: ({ modelId }) => ({
      id: "8b9c1f20b1ab4e89a4d2c7f34e9b6c10",
      status: "done",
      model: modelId,
      queue_position: 0,
      progress: 1.0,
      current_node: null,
      created: 1795992000,
      elapsed_ms: 4210,
      steps: 6,
      error: null,
      seed: 918273645,
      data: [{ b64_json: "<base64-encoded image>" }],
    }),
  },
  {
    id: "jobs-delete",
    category: "chat",
    method: "DELETE",
    path: "/api/v1/jobs/{job_id}",
    title: "Cancel job",
    summary: "Interrupts a running ComfyUI prompt or removes a queued job, then waits for cancellation to settle.",
    auth: "API key (scoped to key owner unless main key)",
    chatUsed: true,
    responseStatus: "200 OK",
    queryOrPath: [{ name: "job_id", type: "path string", required: true, notes: "Job id to cancel." }],
    responseExample: ({ modelId }) => ({
      id: "8b9c1f20b1ab4e89a4d2c7f34e9b6c10",
      status: "cancelled",
      model: modelId,
      queue_position: 0,
      progress: 0.33,
      current_node: null,
      created: 1795992000,
      elapsed_ms: 1410,
      steps: 6,
      error: null,
    }),
  },
  {
    id: "events-ws",
    category: "chat",
    method: "WS",
    path: "/api/v1/events",
    title: "Live job events stream",
    summary: "Real-time WebSocket stream driving Chat progress bars, live latent previews, and active node lighting in Workflow View.",
    auth: "Subprotocol `glint.v1, glint.key.<api_key>` (or query `?api_key=<key>`)",
    chatUsed: true,
    responseStatus: "101 Switching Protocols",
    notes: [
      "Sending the key in WebSocket subprotocols keeps secrets out of server URL logs.",
      "Emits JSON messages with `event`: `queued`, `started`, `node`, `progress`, `preview` (base64 JPEG), `done`, `failed`, or `cancelled`.",
    ],
    responseExample: ({ modelId }) => ({
      event: "node",
      id: "8b9c1f20b1ab4e89a4d2c7f34e9b6c10",
      status: "running",
      model: modelId,
      queue_position: 0,
      progress: 0.5,
      current_node: "70",
      created: 1795992000,
      elapsed_ms: 2150,
      steps: 6,
      error: null,
    }),
  },
  {
    id: "openai-images",
    category: "chat",
    method: "POST",
    path: "/v1/images/generations",
    title: "OpenAI-compatible image generation",
    summary: "Synchronous endpoint compatible with OpenAI SDKs and external apps, plus Glint Studio style, seed, steps, cfg, and negative_prompt extensions.",
    auth: "API key (`Authorization: Bearer <key>` or `X-API-Key`)",
    responseStatus: "200 OK",
    requestFields: [
      { name: "prompt", type: "string", required: true, notes: "1–4000 chars, non-blank." },
      { name: "model", type: "string | null", notes: "Catalog, HF-added, imported workflow, or cloud model id." },
      { name: "style", type: "string | null", notes: "Optional style id extension." },
      { name: "size", type: "string | null", notes: '"auto" or "<W>x<H>".' },
      { name: "quality", type: '"fast" | "standard" | "best" | "auto"', notes: "Maps to model quality presets." },
      { name: "n", type: "integer", notes: "Default 1, max 10." },
      { name: "response_format", type: '"b64_json" | "url"', notes: 'Default "b64_json".' },
      { name: "negative_prompt", type: "string | null", notes: "Extension; ignored/flagged when model doesn't support negatives." },
      { name: "seed / steps / cfg", type: "number | null", notes: "Extensions clamped against model catalog limits." },
    ],
    requestExample: ({ prompt, modelId, styleId, model }) => ({
      prompt,
      model: modelId,
      style: styleId || undefined,
      size: sampleSizeOf(model),
      n: 1,
      response_format: "b64_json",
    }),
    responseExample: ({ modelId }) => ({
      created: 1795992005,
      model: modelId,
      seed: 918273645,
      data: [{ b64_json: "<base64-encoded image>" }],
    }),
    supportsPostTry: true,
  },
  {
    id: "openai-videos",
    category: "chat",
    method: "POST",
    path: "/v1/videos/generations",
    title: "Local video generation",
    summary: "Generate MP4/WebM videos through local ComfyUI video models (Wan 2.1, LTX-Video) using frames, duration, fps, and optional init_image.",
    auth: "API key (`Authorization: Bearer <key>` or `X-API-Key`)",
    responseStatus: "200 OK",
    requestFields: [
      { name: "prompt", type: "string", required: true, notes: "1–4000 chars, non-blank." },
      { name: "model", type: "string | null", notes: "Video model id (defaults to the first catalog video model, e.g. wan21-t2v)." },
      { name: "frames / duration", type: "number | null", notes: "Frame count (1–512) or duration in seconds (converted via fps)." },
      { name: "fps", type: "integer | null", notes: "Frames per second (1–120), clamped to model limits." },
      { name: "init_image", type: "string | null", notes: "Base64 or data URL first-frame image for image-to-video models." },
      { name: "response_format", type: '"b64_json" | "url"', notes: 'Default "b64_json"; "url" serves signed .mp4/.webm links.' },
    ],
    requestExample: ({ prompt }) => ({
      prompt,
      model: "wan21-t2v",
      frames: 33,
      fps: 16,
      response_format: "url",
    }),
    responseExample: ({ url }) => ({
      created: 1795992005,
      model: "wan21-t2v",
      media_type: "video",
      seed: 918273645,
      data: [{ url: `${url}/api/v1/images/clip-1.mp4`, mime_type: "video/mp4", media_type: "video" }],
    }),
    supportsPostTry: false,
  },
  {
    id: "legacy-generate",
    category: "chat",
    method: "POST",
    path: "/api/v1/generate",
    title: "Synchronous workflow generate (legacy bridge)",
    summary: "Direct ComfyUI workflow execution returning raw image bytes by default or signed URLs/base64 JSON.",
    auth: "API key",
    responseStatus: "200 OK (image/png or JSON)",
    headers: ["Response headers on `image`: `X-Image-Title`, `X-Seed`, `X-Prompt-Id`, `Content-Disposition`"],
    requestFields: [
      { name: "prompt", type: "string", required: true, notes: "1–4000 chars." },
      { name: "workflow", type: "string", notes: 'Workflow name (default "default").' },
      { name: "response_format", type: '"image" | "url" | "base64" | "both"', notes: 'Default "image" returns raw PNG bytes.' },
      { name: "width / height", type: "integer | null", notes: "64–4096 pixels." },
      { name: "steps / cfg / seed", type: "number | null", notes: "Optional sampler overrides." },
      { name: "negative_prompt", type: "string | null", notes: "Max 4000 chars." },
    ],
    requestExample: ({ prompt }) => ({
      prompt,
      workflow: "default",
      response_format: "url",
      width: 1024,
      height: 1024,
    }),
    responseExample: ({ url }) => ({
      id: "3f2504e04f8911d39a0c0305e82c3301",
      prompt_id: "c1b2a3d4-5678-90ef-1234-567890abcdef",
      status: "completed",
      workflow: "default",
      seed: 42,
      images: [
        {
          filename: "3f2504e04f8911d39a0c0305e82c3301_1_a-red-fox.png",
          mime_type: "image/png",
          url: `${url}/api/v1/images/3f2504e04f8911d39a0c0305e82c3301_1_a-red-fox.png?exp=...&sig=...`,
        },
      ],
      image_url: `${url}/api/v1/images/3f2504e04f8911d39a0c0305e82c3301_1_a-red-fox.png?exp=...&sig=...`,
      elapsed_ms: 4120,
    }),
  },
  {
    id: "images-get",
    category: "chat",
    method: "GET",
    path: "/api/v1/images/{filename}",
    title: "Download generated image file",
    summary: "Serves saved output images when `response_format` is `url`.",
    auth: "HMAC query signature (`?exp=<unix>&sig=<hex>`) or API key",
    responseStatus: "200 OK (image/png|jpeg|webp)",
    queryOrPath: [{ name: "filename", type: "path string", required: true, notes: "Output filename from response `url`." }],
    responseExample: () => "<binary image bytes with Content-Type: image/png>",
  },
  {
    id: "models-list",
    category: "models",
    method: "GET",
    path: "/api/v1/models",
    title: "List available & catalog models",
    summary: "Returns catalog, Hugging Face-added, imported workflow, and cloud models with `available` status and exact parameter limits.",
    auth: "API key (cloud models require `cloud` scope)",
    chatUsed: true,
    responseStatus: "200 OK",
    testPath: () => "/api/v1/models",
    responseExample: ({ modelId }) => ({
      models: [
        {
          id: modelId,
          name: "Model Name",
          provider: "comfyui",
          cloud: false,
          available: true,
          defaults: { shape: "square", steps: 6, cfg: 1.0 },
          limits: {
            sizes: { square: [1024, 1024] },
            steps: [1, 20],
            cfg: [1.0, 2.0],
            supports_negative: false,
            supports_seed: true,
          },
        },
      ],
    }),
  },
  {
    id: "styles-list",
    category: "models",
    method: "GET",
    path: "/api/v1/styles",
    title: "List prompt styles",
    summary: "Lists built-in and user-customized styles (`prefix`, `suffix`, `negative`, and per-style parameter `overrides`).",
    auth: "API key",
    chatUsed: true,
    responseStatus: "200 OK",
    testPath: () => "/api/v1/styles",
    responseExample: () => ({
      styles: [
        {
          id: "cartoon",
          name: "Cartoon",
          icon: "smile",
          prefix: "vibrant cartoon illustration",
          suffix: "clean bold linework",
          negative: "photorealistic, blurry",
          overrides: {},
          models: null,
          builtin: true,
          edited: false,
        },
      ],
    }),
  },
  {
    id: "workflow-graph-get",
    category: "models",
    method: "GET",
    path: "/api/v1/local-models/{model_id}/workflow",
    title: "Get model ComfyUI workflow graph",
    summary: "Returns the ComfyUI API-format node graph and host input mapping backing a local model.",
    auth: "Main key only",
    responseStatus: "200 OK",
    queryOrPath: [{ name: "model_id", type: "path string", required: true, notes: "Local catalog or imported workflow model id." }],
    testPath: ({ modelId }) => `/api/v1/local-models/${encodeURIComponent(modelId)}/workflow`,
    responseExample: ({ modelId }) => ({
      model_id: modelId,
      name: "Model Name",
      workflow_name: modelId,
      mapping: {
        positive_prompt: { node_id: "6", input_key: "text" },
        width: { node_id: "5", input_key: "width" },
        height: { node_id: "5", input_key: "height" },
        seed: { node_id: "3", input_key: "seed" },
        steps: { node_id: "3", input_key: "steps" },
        output_node_id: "9",
      },
      workflow: { "3": { class_type: "KSampler", inputs: { steps: 6 } } },
    }),
  },
  {
    id: "workflow-inspect",
    category: "models",
    method: "POST",
    path: "/api/v1/workflows/inspect",
    title: "Inspect ComfyUI API workflow JSON",
    summary: "Validates a ComfyUI API-format graph (rejecting UI workspace exports) and returns editable node inputs, loaders, and suggested mappings.",
    auth: "Main key + local-only",
    responseStatus: "200 OK",
    requestFields: [{ name: "workflow", type: "object | string", required: true, notes: "Exported ComfyUI API-format JSON object or string." }],
    requestExample: () => ({
      workflow: {
        "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "model.safetensors" } },
        "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
        "6": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["4", 1] } },
        "3": { class_type: "KSampler", inputs: { seed: 42, steps: 6, cfg: 1.5, model: ["4", 0], positive: ["6", 0], latent_image: ["5", 0] } },
        "9": { class_type: "PreviewImage", inputs: { images: ["3", 0] } },
      },
    }),
    responseExample: () => ({
      nodes: [{ id: "6", class_type: "CLIPTextEncode", title: "CLIPTextEncode", editable_inputs: [{ key: "text", value: "", type: "string" }] }],
      suggested_mapping: { positive_prompt: { node_id: "6", input_key: "text" }, output_node_id: "9" },
      suggested_defaults: { steps: 6, cfg: 1.5, width: 512, height: 512 },
      loaders: [{ node_id: "4", class_type: "CheckpointLoaderSimple", folder: "checkpoints", file: "model.safetensors" }],
    }),
    supportsPostTry: true,
  },
  {
    id: "workflow-save",
    category: "models",
    method: "POST",
    path: "/api/v1/workflows",
    title: "Save imported workflow as a model",
    summary: "Validates mapped node inputs and saves a custom ComfyUI workflow as a runnable catalog model.",
    auth: "Main key + local-only",
    responseStatus: "201 Created",
    requestFields: [
      { name: "id", type: "string", required: true, notes: "Slug ^[a-z0-9][a-z0-9_-]*$; cannot overwrite shipped models." },
      { name: "name", type: "string", required: true, notes: "Display name in Models & Generate." },
      { name: "workflow", type: "object | string", required: true, notes: "Validated ComfyUI API-format workflow." },
      { name: "mapping", type: "object", required: true, notes: "Confirmed node_id + input_key mapping (`positive_prompt` required)." },
      { name: "categories", type: '("photo" | "art" | "text")[]', notes: "Optional filter tags." },
      { name: "steps / cfg / width / height", type: "number", notes: "Optional default parameters." },
    ],
    requestExample: () => ({
      id: "my-custom-workflow",
      name: "My Custom Workflow",
      description: "Imported ComfyUI pipeline",
      categories: ["photo"],
      workflow: { "6": { class_type: "CLIPTextEncode", inputs: { text: "" } }, "9": { class_type: "PreviewImage", inputs: {} } },
      mapping: { positive_prompt: { node_id: "6", input_key: "text" }, output_node_id: "9" },
      steps: 20,
      cfg: 7.0,
      width: 1024,
      height: 1024,
    }),
    responseExample: () => ({
      id: "my-custom-workflow",
      name: "My Custom Workflow",
      workflow: "my-custom-workflow",
      model: { id: "my-custom-workflow", name: "My Custom Workflow", provider: "comfyui", workflow: "my-custom-workflow" },
    }),
  },
  {
    id: "chats-list",
    category: "history",
    method: "GET",
    path: "/api/v1/chats",
    title: "List stored chats",
    summary: "Returns SQLite-backed chat summaries shared across desktop and /m, with optional full-text search.",
    auth: "API key",
    chatUsed: true,
    responseStatus: "200 OK",
    queryOrPath: [{ name: "q", type: "query string", notes: "Search chat titles and prompts (max 200 chars)." }],
    testPath: () => "/api/v1/chats",
    responseExample: ({ modelId }) => ({
      chats: [{ id: "c-1795992000", title: "A red fox in snow", model: modelId, updated: 1795992005, count: 2 }],
    }),
  },
  {
    id: "chats-get",
    category: "history",
    method: "GET",
    path: "/api/v1/chats/{chat_id}",
    title: "Get chat turns",
    summary: "Loads a chat's model selection and all recorded turns, merging live queue state for running jobs.",
    auth: "API key",
    chatUsed: true,
    responseStatus: "200 OK",
    queryOrPath: [{ name: "chat_id", type: "path string", required: true, notes: "Chat id." }],
    responseExample: ({ modelId, prompt }) => ({
      id: "c-1795992000",
      title: "A red fox in snow",
      model: modelId,
      turns: [{ id: "8b9c1f...", status: "done", body: { prompt, model: modelId }, w: 1024, h: 1024, seed: 42 }],
    }),
  },
  {
    id: "chats-turn-add",
    category: "history",
    method: "POST",
    path: "/api/v1/chats/{chat_id}/turns",
    title: "Record a turn in chat",
    summary: "Persists a submitted job turn into the chat thread in host SQLite.",
    auth: "API key",
    chatUsed: true,
    responseStatus: "201 Created",
    requestFields: [
      { name: "id", type: "string", required: true, notes: "Job id." },
      { name: "body", type: "object", required: true, notes: "Request parameters submitted for the turn." },
      { name: "w / h", type: "integer", required: true, notes: "Target image width and height." },
      { name: "created", type: "number", required: true, notes: "Unix timestamp (ms)." },
    ],
    requestExample: ({ modelId, prompt }) => ({
      id: "8b9c1f20b1ab4e89a4d2c7f34e9b6c10",
      status: "queued",
      body: { prompt, model: modelId },
      modelName: "Model Name",
      styleName: "Cartoon",
      shape: "square",
      w: 1024,
      h: 1024,
      created: 1795992000000,
    }),
    responseExample: ({ modelId }) => ({ id: "c-1795992000", model: modelId, turns: [] }),
  },
  {
    id: "chats-patch",
    category: "history",
    method: "PATCH",
    path: "/api/v1/chats/{chat_id}",
    title: "Rename chat or change model",
    summary: "Updates the stored title or preferred model on a chat.",
    auth: "API key",
    chatUsed: true,
    responseStatus: "200 OK",
    requestFields: [
      { name: "title", type: "string | null", notes: "Max 120 chars." },
      { name: "model", type: "string | null", notes: "Max 200 chars." },
    ],
    requestExample: ({ modelId }) => ({ title: "Landscape Concepts", model: modelId }),
    responseExample: ({ modelId }) => ({ id: "c-1795992000", title: "Landscape Concepts", model: modelId }),
  },
  {
    id: "history-list",
    category: "history",
    method: "GET",
    path: "/api/v1/history",
    title: "List generated image history",
    summary: "Returns newest generated image metadata (up to 500 stored items) with cursor pagination.",
    auth: "API key (scoped to key owner unless main key)",
    chatUsed: true,
    responseStatus: "200 OK",
    queryOrPath: [
      { name: "q", type: "query string", notes: "Filter by prompt text." },
      { name: "limit", type: "integer", notes: "1–100 (default 30)." },
      { name: "before", type: "string | null", notes: "Pagination cursor (`next` id)." },
    ],
    testPath: () => "/api/v1/history?limit=10",
    responseExample: ({ modelId, prompt }) => ({
      items: [{ id: "h-1", model: modelId, style: "cartoon", prompt, width: 1024, height: 1024, seed: 42, created: 1795992005 }],
      next: null,
    }),
  },
  {
    id: "health",
    category: "system",
    method: "GET",
    path: "/health",
    title: "Engine & host health check",
    summary: "Checks host readiness and whether the local/remote ComfyUI backend is connected.",
    auth: "Public (no key)",
    responseStatus: "200 OK or 503 Degraded",
    testPath: () => "/health",
    responseExample: () => ({
      status: "ok",
      comfyui_connected: true,
      comfyui_url: "http://127.0.0.1:8188",
      default_workflow_present: true,
      detail: null,
    }),
  },
  {
    id: "mcp",
    category: "system",
    method: "POST",
    path: "/mcp",
    title: "Streamable HTTP MCP server",
    summary: "JSON-RPC 2.0 MCP endpoint exposing `generate_image`, `list_models`, and `list_styles` to AI coding/chat clients.",
    auth: "API key (`Authorization: Bearer <key>` or `X-API-Key`)",
    responseStatus: "200 OK (JSON-RPC 2.0)",
    requestExample: ({ prompt, modelId, styleId }) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "generate_image",
        arguments: { prompt, model: modelId, style: styleId || undefined },
      },
    }),
    responseExample: () => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "Generated image URL: http://127.0.0.1:7788/api/v1/images/..." }],
      },
    }),
    supportsPostTry: true,
  },
  {
    id: "video-jobs-planned",
    category: "video",
    method: "POST",
    path: "/api/v1/jobs (video mode)",
    title: "Async local video generation (Phase 8 target)",
    summary: "Planned unified payload extension for local ComfyUI text-to-video & image-to-video models (LTX-Video, Wan, HunyuanVideo).",
    auth: "API key (`Authorization: Bearer <key>`)",
    planned: true,
    responseStatus: "202 Accepted (Planned)",
    requestFields: [
      { name: "media_type", type: '"image" | "video"', required: true, notes: 'Planned discriminator; defaults to "image".' },
      { name: "prompt", type: "string", required: true, notes: "1–4000 chars." },
      { name: "model", type: "string", required: true, notes: "Local video model id recommended for system VRAM." },
      { name: "duration_seconds", type: "number | null", notes: "Target clip duration clamped to model limits." },
      { name: "fps", type: "integer | null", notes: "Frames per second (e.g., 16 or 24)." },
      { name: "frames", type: "integer | null", notes: "Explicit frame count override (mutually reconciled with duration_seconds × fps)." },
      { name: "size", type: "string | null", notes: '"<W>x<H>" inside video model max_pixels.' },
      { name: "init_image", type: "string | null", notes: "Base64 or local asset reference for image-to-video." },
      { name: "seed / steps / cfg / negative_prompt", type: "number | string", notes: "Same clamping rules as image jobs." },
    ],
    requestExample: ({ prompt }) => ({
      media_type: "video",
      prompt,
      model: "ltx-video-2b",
      size: "768x512",
      duration_seconds: 4,
      fps: 24,
      steps: 20,
      cfg: 3.0,
      response_format: "url",
    }),
    responseExample: ({ url }) => ({
      id: "v-7e91d4109f3448a1b5c0a1b2c3d4e5f6",
      status: "done",
      media_type: "video",
      model: "ltx-video-2b",
      elapsed_ms: 48200,
      seed: 104958,
      data: [
        {
          url: `${url}/api/v1/videos/v-7e91d410_a-red-fox.mp4?exp=...&sig=...`,
          mime_type: "video/mp4",
          width: 768,
          height: 512,
          fps: 24,
          duration_seconds: 4.0,
        },
      ],
    }),
    notes: [
      "Not yet active in host backend — tracked in docs/ROADMAP.md Phase 8.",
      "WS /api/v1/events will stream step/frame progress and preview frames identically to image jobs.",
    ],
  },
  {
    id: "video-openai-planned",
    category: "video",
    method: "POST",
    path: "/v1/videos/generations",
    title: "Synchronous video generation endpoint (Phase 8 target)",
    summary: "Planned REST endpoint mirroring `/v1/images/generations` for scripts that want a blocking video MP4/WebM response.",
    auth: "API key",
    planned: true,
    responseStatus: "200 OK (Planned)",
    requestFields: [
      { name: "prompt", type: "string", required: true, notes: "Text description of motion and scene." },
      { name: "model", type: "string", notes: "Video model id." },
      { name: "size / fps / duration_seconds", type: "string | number", notes: "Output resolution, frame rate, and clip length." },
      { name: "init_image", type: "string | null", notes: "Optional starting keyframe for image-to-video." },
      { name: "response_format", type: '"url" | "b64_json"', notes: 'Default "url" recommended for video payloads.' },
    ],
    requestExample: ({ prompt }) => ({
      prompt,
      model: "wan-2.1-t2v-1.3b",
      size: "832x480",
      fps: 16,
      duration_seconds: 5,
      response_format: "url",
    }),
    responseExample: ({ url }) => ({
      created: 1795992100,
      model: "wan-2.1-t2v-1.3b",
      seed: 7331,
      data: [
        {
          url: `${url}/api/v1/videos/clip_7331.mp4?exp=...&sig=...`,
          mime_type: "video/mp4",
          duration_seconds: 5.0,
          fps: 16,
        },
      ],
    }),
  },
];

function snippetFor(ep: EndpointSpec, lang: Lang, ctx: Ctx): string {
  const fullUrl = `${ctx.url}${ep.path.replace(" (video mode)", "")}`;
  const reqObj = ep.requestExample?.(ctx);
  const reqJson = reqObj ? JSON.stringify(reqObj, null, 2) : null;

  if (ep.method === "WS") {
    if (lang === "python") {
      return `import asyncio, websockets

async def watch():
    uri = "${ctx.url.replace(/^http/, "ws")}/api/v1/events"
    async with websockets.connect(uri, subprotocols=["glint.v1", "glint.key.${ctx.key}"]) as ws:
        async for msg in ws:
            print(msg)

asyncio.run(watch())`;
    }
    if (lang === "js") {
      return `const ws = new WebSocket(
  "${ctx.url.replace(/^http/, "ws")}/api/v1/events",
  ["glint.v1", "glint.key.${ctx.key}"]
);
ws.onmessage = (e) => console.log(JSON.parse(e.data));`;
    }
    return `# Connect with websocat using subprotocol auth:
websocat -H="Sec-WebSocket-Protocol: glint.v1, glint.key.${ctx.key}" \\
  "${ctx.url.replace(/^http/, "ws")}/api/v1/events"`;
  }

  if (lang === "curl") {
    const authLine = ep.auth.startsWith("Public") ? "" : ` \\\n  -H "Authorization: Bearer ${ctx.key}"`;
    if (!reqJson) return `curl -X ${ep.method} "${fullUrl}"${authLine}`;
    return `curl -X ${ep.method} "${fullUrl}"${authLine} \\\n  -H "Content-Type: application/json" \\\n  -d '${reqJson}'`;
  }

  if (lang === "js") {
    const headers: Record<string, string> = {};
    if (!ep.auth.startsWith("Public")) headers.Authorization = `Bearer ${ctx.key}`;
    if (reqJson) headers["Content-Type"] = "application/json";
    return `const res = await fetch("${fullUrl}", {
  method: "${ep.method}",
  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, "\n  ")},${reqJson ? `\n  body: JSON.stringify(${reqJson.replace(/\n/g, "\n  ")}),` : ""}
});
const data = await res.json();
console.log(res.status, data);`;
  }

  const headers: Record<string, string> = {};
  if (!ep.auth.startsWith("Public")) headers.Authorization = `Bearer ${ctx.key}`;
  return `import httpx

res = httpx.request(
    "${ep.method}",
    "${fullUrl}",
    headers=${JSON.stringify(headers)},${reqJson ? `\n    json=${reqJson.replace(/\n/g, "\n    ")},` : ""}
)
print(res.status_code, res.json())`;
}

export default function ApiReference({
  conn,
  url,
  shown,
  onToggleShown,
  dots,
}: {
  conn: Connection;
  url: string;
  shown: boolean;
  onToggleShown: () => void;
  dots: string;
}) {
  const [models, setModels] = useState<Model[]>([]);
  const [styles, setStyles] = useState<Style[]>([]);
  const [modelId, setModelId] = useState("z-image-turbo");
  const [styleId, setStyleId] = useState("cartoon");
  const [prompt, setPrompt] = useState("a red fox curled up in fresh snow");
  const [cat, setCat] = useState<CategoryId>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>("jobs-create");
  const [lang, setLang] = useState<Lang>("curl");

  // Live request playground state
  const [tryOpen, setTryOpen] = useState(false);
  const [tryBody, setTryBody] = useState("");
  const [tryBusy, setTryBusy] = useState(false);
  const [tryRes, setTryRes] = useState<{ status: number; ms: number; body: string } | null>(null);
  const [tryError, setTryError] = useState<string | null>(null);

  useEffect(() => {
    api<{ models: Model[] }>("/api/v1/models").then((r) => {
      setModels(r.models);
      const firstReady = r.models.find((m) => m.available !== false) ?? r.models[0];
      if (firstReady) setModelId(firstReady.id);
    }, () => {});
    api<{ styles: Style[] }>("/api/v1/styles").then((r) => {
      setStyles(r.styles);
      if (r.styles.length && !r.styles.some((s) => s.id === "cartoon")) setStyleId(r.styles[0].id);
    }, () => {});
  }, []);

  const selectedModel = useMemo(() => models.find((m) => m.id === modelId), [models, modelId]);

  const ctxShown: Ctx = { url, key: shown ? conn.api_key : dots, modelId, model: selectedModel, styleId, prompt };
  const ctxCopy: Ctx = { url, key: conn.api_key, modelId, model: selectedModel, styleId, prompt };

  const visibleEndpoints = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ENDPOINTS.filter((ep) => {
      if (cat !== "all" && cat !== "errors" && ep.category !== cat) return false;
      if (!q) return true;
      return `${ep.method} ${ep.path} ${ep.title} ${ep.summary}`.toLowerCase().includes(q);
    });
  }, [cat, query]);

  const activeEp = useMemo(
    () => visibleEndpoints.find((e) => e.id === selectedId) ?? visibleEndpoints[0] ?? ENDPOINTS[0],
    [visibleEndpoints, selectedId],
  );

  // Sync playground draft whenever the active endpoint or model changes.
  useEffect(() => {
    const example = activeEp?.requestExample?.(ctxCopy);
    setTryBody(example ? JSON.stringify(example, null, 2) : "");
    setTryRes(null);
    setTryError(null);
    setTryOpen(false);
  }, [activeEp.id, modelId, styleId, prompt]);

  const runLiveRequest = async (method: "GET" | "POST") => {
    setTryBusy(true);
    setTryError(null);
    const start = performance.now();
    try {
      const targetPath = method === "GET" && activeEp.testPath ? activeEp.testPath(ctxCopy) : activeEp.path.replace(" (video mode)", "");
      const init: RequestInit = {
        method,
        headers: {
          ...(activeEp.auth.startsWith("Public") ? {} : { Authorization: `Bearer ${conn.api_key}` }),
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: tryBody } : {}),
      };
      const res = await fetch(targetPath, init);
      const raw = await res.text();
      let formatted = raw;
      try {
        formatted = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {}
      setTryRes({ status: res.status, ms: Math.round(performance.now() - start), body: formatted });
    } catch (err) {
      setTryError(err instanceof Error ? err.message : String(err));
    } finally {
      setTryBusy(false);
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<EndpointSpec["category"], EndpointSpec[]>();
    for (const ep of visibleEndpoints) {
      const list = map.get(ep.category) ?? [];
      list.push(ep);
      map.set(ep.category, list);
    }
    return map;
  }, [visibleEndpoints]);

  const groupLabels: Record<EndpointSpec["category"], string> = {
    chat: "Chat & Image Generation",
    models: "Models, Styles & Workflows",
    history: "Chats & History",
    system: "Health & MCP",
    video: "Video Generation (Planned · Phase 8)",
  };

  const reqExample = activeEp.requestExample?.(ctxShown);
  const resExample = activeEp.responseExample(ctxShown);
  const codeShown = snippetFor(activeEp, lang, ctxShown);
  const codeReal = snippetFor(activeEp, lang, ctxCopy);

  return (
    <div className="api-ref">
      {/* Live host / model / style customizer */}
      <section className="card" aria-labelledby="api-ctx-title">
        <div className="card-head">
          <div>
            <h2 id="api-ctx-title">REST Payload &amp; Live Context</h2>
            <p className="muted small">
              Payloads and snippets below populate from your running server, selected model limits, and styles.
            </p>
          </div>
        </div>
        <div className="api-ctx">
          <div className="api-ctx-field">
            <label htmlFor="api-ref-model">Model</label>
            <select id="api-ref-model" value={modelId} onChange={(e) => setModelId(e.target.value)}>
              {models.length ? (
                models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} {m.available === false ? "(not installed)" : m.cloud ? "(cloud)" : "(ready)"}
                  </option>
                ))
              ) : (
                <option value={modelId}>{modelId}</option>
              )}
            </select>
          </div>
          <div className="api-ctx-field">
            <label htmlFor="api-ref-style">Style</label>
            <select id="api-ref-style" value={styleId} onChange={(e) => setStyleId(e.target.value)}>
              <option value="">None</option>
              {styles.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.id})
                </option>
              ))}
            </select>
          </div>
          <div className="api-ctx-field wide">
            <label htmlFor="api-ref-prompt">Sample prompt</label>
            <input id="api-ref-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </div>
          <div className="api-ctx-field">
            <span className="api-ctx-label">API key ({url})</span>
            <div className="api-ctx-key">
              <code>{shown ? conn.api_key : `${conn.api_key.slice(0, 6)}••••••`}</code>
              <button type="button" className="ghost small" onClick={onToggleShown}>
                {shown ? "Hide" : "Show"}
              </button>
              <CopyButton text={conn.api_key} label="API key" />
            </div>
          </div>
        </div>
        {selectedModel && (
          <p className="cap num" style={{ margin: 0 }}>
            <strong>{selectedModel.name} limits:</strong>{" "}
            sizes {Object.entries(selectedModel.limits.sizes).map(([k, [w, h]]) => `${k} (${w}×${h})`).join(", ")} ·{" "}
            {selectedModel.limits.steps ? `steps ${selectedModel.limits.steps[0]}–${selectedModel.limits.steps[1]}` : "fixed steps"} ·{" "}
            {selectedModel.limits.cfg ? `cfg ${selectedModel.limits.cfg[0]}–${selectedModel.limits.cfg[1]}` : "fixed cfg"} ·{" "}
            {selectedModel.limits.supports_negative ? "supports negative_prompt" : "no negative_prompt"} ·{" "}
            {selectedModel.limits.supports_seed ? "supports seed" : "no seed"}
          </p>
        )}
      </section>

      {/* Category tabs & search */}
      <div className="api-filter-bar">
        <div className="api-filter-pills" role="group" aria-label="API category filter">
          {CATEGORIES.map(([id, label]) => (
            <button key={id} type="button" className="api-filter-pill" aria-pressed={cat === id} onClick={() => setCat(id)}>
              {label}
            </button>
          ))}
        </div>
        {cat !== "errors" && (
          <input
            type="search"
            className="api-search"
            aria-label="Filter endpoints"
            placeholder="Filter path or keyword…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
      </div>

      {cat === "errors" ? (
        <ErrorsCard />
      ) : (
        <div className="api-split">
          {/* Endpoint navigation list */}
          <aside className="card api-sidebar" aria-label="Endpoint directory">
            {visibleEndpoints.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>
                No endpoints match "{query}".
              </p>
            ) : (
              Array.from(grouped.entries()).map(([group, list]) => (
                <div key={group} className="api-group">
                  <h3 className="api-group-title">{groupLabels[group]}</h3>
                  {list.map((ep) => (
                    <button
                      key={ep.id}
                      type="button"
                      className="api-nav-btn"
                      aria-current={ep.id === activeEp.id ? "true" : undefined}
                      onClick={() => setSelectedId(ep.id)}
                      title={`${ep.method} ${ep.path} — ${ep.title}`}
                    >
                      <span className={`api-method ${ep.method.toLowerCase()}`}>{ep.method}</span>
                      <span className="api-nav-path">{ep.path}</span>
                    </button>
                  ))}
                </div>
              ))
            )}
          </aside>

          {/* Endpoint inspector */}
          <div className="api-detail">
            <section className="card" aria-labelledby="ep-title">
              <div className="api-head">
                <span className={`api-method ${activeEp.method.toLowerCase()}`}>{activeEp.method}</span>
                <code className="api-full-path">{activeEp.path}</code>
                {activeEp.chatUsed && <span className="api-badge chat">Used in Chat</span>}
                {activeEp.planned && <span className="api-badge planned">Planned · Phase 8</span>}
                <span className="api-badge num">{activeEp.responseStatus}</span>
              </div>
              <div>
                <h2 id="ep-title" style={{ margin: "0 0 4px" }}>
                  {activeEp.title}
                </h2>
                <p className="muted" style={{ margin: 0 }}>
                  {activeEp.summary}
                </p>
              </div>
              <p className="small" style={{ margin: 0 }}>
                <strong>Auth:</strong> <code>{activeEp.auth}</code>
              </p>

              {activeEp.headers && (
                <div>
                  <h3 className="api-subhead">Headers</h3>
                  <ul className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
                    {activeEp.headers.map((h) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                </div>
              )}

              {activeEp.queryOrPath && (
                <div>
                  <h3 className="api-subhead">Path &amp; Query Parameters</h3>
                  <SchemaTable rows={activeEp.queryOrPath} />
                </div>
              )}

              {activeEp.requestFields && (
                <div>
                  <h3 className="api-subhead">Request Body Fields</h3>
                  <SchemaTable rows={activeEp.requestFields} />
                </div>
              )}

              <div className="api-two-col">
                {reqExample && (
                  <div>
                    <div className="api-code-head">
                      <h3 className="api-subhead" style={{ margin: 0 }}>
                        Request Payload
                      </h3>
                      <CopyButton text={JSON.stringify(activeEp.requestExample?.(ctxCopy), null, 2)} label="request payload" />
                    </div>
                    <pre className="api-json">{JSON.stringify(reqExample, null, 2)}</pre>
                  </div>
                )}
                <div style={reqExample ? undefined : { gridColumn: "1 / -1" }}>
                  <div className="api-code-head">
                    <h3 className="api-subhead" style={{ margin: 0 }}>
                      Response Structure ({activeEp.responseStatus})
                    </h3>
                    <CopyButton
                      text={typeof resExample === "string" ? resExample : JSON.stringify(activeEp.responseExample(ctxCopy), null, 2)}
                      label="response example"
                    />
                  </div>
                  <pre className="api-json">{typeof resExample === "string" ? resExample : JSON.stringify(resExample, null, 2)}</pre>
                </div>
              </div>

              {activeEp.notes && (
                <ul className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
                  {activeEp.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}

              {/* Code snippets */}
              <div>
                <div className="api-code-head">
                  <h3 className="api-subhead" style={{ margin: 0 }}>
                    REST Client Snippet
                  </h3>
                  <CopyButton text={codeReal} label="snippet" />
                </div>
                <Tabs
                  variant="underline"
                  label="Client language"
                  value={lang}
                  onChange={setLang}
                  options={[
                    ["curl", "curl"],
                    ["js", "JavaScript"],
                    ["python", "Python"],
                  ]}
                />
                <pre className="api-json" style={{ marginTop: 10 }}>
                  {codeShown}
                </pre>
              </div>

              {/* Safe interactive live tester */}
              {(activeEp.testPath || (activeEp.supportsPostTry && !activeEp.planned)) && (
                <div className="api-try-card">
                  <div className="api-code-head">
                    <span className="api-live-status">
                      <Icon name="terminal" size={16} />
                      Test against this running server
                    </span>
                    <div className="actions">
                      {activeEp.testPath && (
                        <button type="button" className="small primary" disabled={tryBusy} onClick={() => runLiveRequest("GET")}>
                          {tryBusy ? "Sending…" : `Send GET ${activeEp.testPath(ctxCopy)}`}
                        </button>
                      )}
                      {activeEp.supportsPostTry && !activeEp.planned && (
                        <button type="button" className="small" onClick={() => setTryOpen((v) => !v)}>
                          {tryOpen ? "Hide POST playground" : "Edit & Send POST"}
                        </button>
                      )}
                    </div>
                  </div>

                  {tryOpen && activeEp.supportsPostTry && (
                    <>
                      <textarea
                        className="api-try-editor"
                        aria-label="Editable POST JSON payload"
                        value={tryBody}
                        onChange={(e) => setTryBody(e.target.value)}
                      />
                      <div className="actions" style={{ justifyContent: "space-between", alignItems: "center" }}>
                        <span className="cap">Runs live against {url}{activeEp.path}. Generation endpoints use your local GPU or cloud credits.</span>
                        <button type="button" className="small primary" disabled={tryBusy} onClick={() => runLiveRequest("POST")}>
                          {tryBusy ? "Sending…" : `Send POST`}
                        </button>
                      </div>
                    </>
                  )}

                  {tryError && <Alert>{tryError}</Alert>}
                  {tryRes && (
                    <div>
                      <div className="api-code-head">
                        <span className="small num">
                          <strong>HTTP {tryRes.status}</strong> · {tryRes.ms} ms
                        </span>
                        <CopyButton text={tryRes.body} label="live response" />
                      </div>
                      <pre className="api-json">{tryRes.body}</pre>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Always link unified errors right below when browsing */}
            <ErrorsCard compact />
          </div>
        </div>
      )}
    </div>
  );
}

function SchemaTable({ rows }: { rows: FieldSpec[] }) {
  return (
    <div className="table-scroll">
      <table className="api-schema-table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Type</th>
            <th scope="col">Notes &amp; Constraints</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name}>
              <td>
                <code>{r.name}</code>
                {r.required && <span className="api-req"> *</span>}
              </td>
              <td>
                <code>{r.type}</code>
              </td>
              <td className="muted">{r.notes}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ErrorsCard({ compact }: { compact?: boolean }) {
  return (
    <section className="card" aria-labelledby="api-errors-title">
      <div className="card-head">
        <div>
          <h2 id="api-errors-title">Error Codes &amp; Format</h2>
          <p className="muted small">
            Every API error returns JSON <code>{`{"error": {"code": "...", "message": "..."}}`}</code>. Clients should switch on{" "}
            <code>error.code</code>.
          </p>
        </div>
      </div>
      {!compact && (
        <pre className="api-json">
          {JSON.stringify({ error: { code: "bad_params", message: "steps must be between 1 and 20." } }, null, 2)}
        </pre>
      )}
      <div className="table-scroll">
        <table className="api-schema-table">
          <thead>
            <tr>
              <th scope="col">Code</th>
              <th scope="col">HTTP</th>
              <th scope="col">Meaning</th>
            </tr>
          </thead>
          <tbody>
            {ERROR_CODES.map((e) => (
              <tr key={e.code}>
                <td>
                  <code>{e.code}</code>
                </td>
                <td className="num">{e.status}</td>
                <td className="muted">{e.meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
