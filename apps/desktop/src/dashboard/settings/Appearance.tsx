import { Moon, Sun } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { SettingRow, SettingsSection } from "../ui";

// Per viewer, in this browser only. Storage can throw (private mode, blocked site data), so every access is guarded.
export type Theme = "auto" | "light" | "dark";
const THEME = "glint.theme";
const READABLE = "glint.readable";
const APPEARANCE_EVENT = "glint-appearance";
const THEMES: [Theme, string][] = [
  ["auto", "Auto"],
  ["light", "Light"],
  ["dark", "Dark"],
];

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* the choice still applies until the page reloads */
  }
};
export const storedTheme = (): Theme => {
  const t = read(THEME);
  return t === "light" || t === "dark" ? t : "auto";
};
const systemDark = () => typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
export const effectiveTheme = (theme = storedTheme()): "light" | "dark" =>
  theme === "auto" ? (systemDark() ? "dark" : "light") : theme;

/** Puts the stored choices on <html>. main.tsx calls it before the first render so the page never flashes. */
export function applyAppearance(theme = storedTheme(), readable = read(READABLE) === "1") {
  const html = document.documentElement;
  if (theme === "auto") html.removeAttribute("data-theme");
  else html.dataset.theme = theme;
  html.classList.toggle("readable", readable);
}

let themeSwitchTimer: number | undefined;

function saveAppearance(t: Theme, r: boolean, origin?: { x: number; y: number }) {
  const prevEffective = effectiveTheme(storedTheme());
  const nextEffective = effectiveTheme(t);
  const toDark = prevEffective === "light" && nextEffective === "dark";

  const commit = () => {
    write(THEME, t === "auto" ? null : t);
    write(READABLE, r ? "1" : null);
    applyAppearance(t, r);
    window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: { theme: t, readable: r } }));
  };

  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    commit();
    return;
  }

  const startVt = (document as Document & {
    startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> };
  }).startViewTransition;

  if (origin && typeof startVt === "function" && prevEffective !== nextEffective) {
    const html = document.documentElement;
    html.dataset.vtDir = toDark ? "to-dark" : "to-light";
    html.style.setProperty("--vt-x", `${origin.x}px`);
    html.style.setProperty("--vt-y", `${origin.y}px`);
    try {
      const vt = startVt.call(document, () => {
        flushSync(commit);
      });
      const maxR = Math.hypot(
        Math.max(origin.x, window.innerWidth - origin.x),
        Math.max(origin.y, window.innerHeight - origin.y),
      );
      vt.ready
        .then(() => {
          // Symmetric ease-in-out sweep: Dark -> Light blooms outward; Light -> Dark contracts back into the toggle.
          const clipPath = toDark
            ? [`circle(${maxR}px at ${origin.x}px ${origin.y}px)`, `circle(0px at ${origin.x}px ${origin.y}px)`]
            : [`circle(0px at ${origin.x}px ${origin.y}px)`, `circle(${maxR}px at ${origin.x}px ${origin.y}px)`];
          document.documentElement.animate(
            { clipPath },
            {
              duration: 620,
              easing: "cubic-bezier(0.65, 0, 0.35, 1)",
              fill: "forwards",
              pseudoElement: toDark ? "::view-transition-old(root)" : "::view-transition-new(root)",
            },
          );
        })
        .catch(() => {});
      vt.finished.finally(() => {
        delete html.dataset.vtDir;
        html.style.removeProperty("--vt-x");
        html.style.removeProperty("--vt-y");
      });
      return;
    } catch {
      delete html.dataset.vtDir;
      html.style.removeProperty("--vt-x");
      html.style.removeProperty("--vt-y");
      /* fall back to CSS cross-fade */
    }
  }

  const html = document.documentElement;
  html.classList.add("theme-switching");
  window.clearTimeout(themeSwitchTimer);
  requestAnimationFrame(() => {
    commit();
    themeSwitchTimer = window.setTimeout(() => html.classList.remove("theme-switching"), 520);
  });
}

function useSyncedTheme(): [Theme, (next: Theme, origin?: { x: number; y: number }) => void] {
  const [theme, setTheme] = useState(storedTheme);
  useEffect(() => {
    const sync = () => setTheme(storedTheme());
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    window.addEventListener(APPEARANCE_EVENT, sync);
    window.addEventListener("storage", sync);
    mq?.addEventListener?.("change", sync);
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, sync);
      window.removeEventListener("storage", sync);
      mq?.removeEventListener?.("change", sync);
    };
  }, []);
  return [
    theme,
    (next: Theme, origin?: { x: number; y: number }) => {
      saveAppearance(next, read(READABLE) === "1", origin);
    },
  ];
}

/** Quick light/dark toggle for the dashboard and phone top bars; syncs with Settings -> Appearance. */
export function ThemeToggle({ compact }: { compact?: boolean }) {
  const [theme, setTheme] = useSyncedTheme();
  const [, setSystemTick] = useState(0);
  useEffect(() => {
    if (theme !== "auto" || typeof matchMedia !== "function") return;
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemTick((v) => v + 1);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [theme]);

  const active = effectiveTheme(theme);
  const isDark = active === "dark";
  const next: Theme = isDark ? "light" : "dark";
  const label = next === "light" ? "Switch to Light mode" : "Switch to Dark mode";

  return (
    <button
      type="button"
      className={compact ? "theme-toggle compact" : "theme-toggle"}
      aria-label={label}
      aria-pressed={isDark}
      data-mode={active}
      title={label}
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setTheme(next, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      }}
    >
      <span className="theme-toggle-ico" aria-hidden="true">
        <Sun size={16} weight="duotone" className="icon-svg theme-ico-sun" />
        <Moon size={16} weight="duotone" className="icon-svg theme-ico-moon" />
      </span>
      {!compact && <span className="theme-toggle-label">{isDark ? "Dark" : "Light"}</span>}
    </button>
  );
}

export default function Appearance() {
  const [theme, setTheme] = useSyncedTheme();
  const [readable, setReadable] = useState(() => read(READABLE) === "1");
  const update = (t: Theme, r: boolean) => {
    setTheme(t);
    setReadable(r);
    saveAppearance(t, r);
  };

  return (
    <SettingsSection id="appearance" title="Appearance" badge="live" onReset={theme !== "auto" || readable ? () => update("auto", false) : undefined}>
      <SettingRow label="Theme" hint="Auto follows your system.">
        <div className="chip-row">
          {THEMES.map(([id, label]) => (
            <label key={id} className="chip">
              <input type="radio" name="theme" value={id} checked={theme === id} onChange={() => update(id, readable)} />
              {label}
            </label>
          ))}
        </div>
      </SettingRow>
      <SettingRow id="readable" label="Enhanced readability" hint="Stronger secondary text, and no text under 12px.">
        <input id="readable" type="checkbox" className="switch" role="switch" checked={readable} onChange={(e) => update(theme, e.target.checked)} />
      </SettingRow>
    </SettingsSection>
  );
}
