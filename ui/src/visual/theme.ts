import type { FontScale, ThemePreference } from "../contracts/monitor.ts";

export function resolveEffectiveTheme(pref: ThemePreference, hostTheme: "light" | "dark"): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  return hostTheme;
}

export function applyBridgeThemeToDom(
  pref: ThemePreference,
  hostTheme: "light" | "dark",
  fontScale: FontScale,
  reduceMotion: boolean
): "light" | "dark" {
  const effective = resolveEffectiveTheme(pref, hostTheme);
  const root = document.documentElement;
  if (pref === "auto") {
    root.removeAttribute("data-bridge-theme");
  } else {
    root.setAttribute("data-bridge-theme", pref);
  }
  root.setAttribute("data-bridge-effective", effective);
  root.setAttribute("data-bridge-font", fontScale);
  if (reduceMotion) root.setAttribute("data-bridge-reduced-motion", "1");
  else root.removeAttribute("data-bridge-reduced-motion");
  return effective;
}

export function nextThemePreference(cur: ThemePreference): ThemePreference {
  if (cur === "auto") return "light";
  if (cur === "light") return "dark";
  return "auto";
}

export function themeLabel(pref: ThemePreference): string {
  if (pref === "light") return "浅色";
  if (pref === "dark") return "深色";
  return "自动";
}

export function nextFontScale(cur: FontScale): FontScale {
  if (cur === "compact") return "normal";
  if (cur === "normal") return "large";
  return "compact";
}

export function fontScaleLabel(scale: FontScale): string {
  if (scale === "compact") return "紧凑";
  if (scale === "large") return "大字";
  return "标准";
}
