/**
 * Original 16x16 pixel-art sprite engine with offscreen canvas cache.
 * Distinct silhouettes + palettes for Antigravity, Codex, DSH, LLM, Claude, and dynamic plugins.
 */

export interface SpritePalette {
  bg: string;
  hi: string;
  mid: string;
  dark: string;
  accent: string;
  eye: string;
}

const PALETTES: Record<string, SpritePalette> = {
  // Antigravity: Amber star-wing
  antigravity: {
    bg: "#2b2112",
    hi: "#fde68a",
    mid: "#f59e0b",
    dark: "#92400e",
    accent: "#fffbeb",
    eye: "#1c1917",
  },
  // Codex: Teal terminal bot
  codex: {
    bg: "#0f2928",
    hi: "#99f6e4",
    mid: "#14b8a6",
    dark: "#115e59",
    accent: "#5eead4",
    eye: "#042f2e",
  },
  // DSH: Deep-sea whale
  dsh: {
    bg: "#102138",
    hi: "#bae6fd",
    mid: "#3b82f6",
    dark: "#1d4ed8",
    accent: "#93c5fd",
    eye: "#0f172a",
  },
  // LLM: Violet neural chip
  llm: {
    bg: "#241638",
    hi: "#ddd6fe",
    mid: "#8b5cf6",
    dark: "#5b21b6",
    accent: "#c4b5fd",
    eye: "#1e1b4b",
  },
  // Claude: Coral starburst
  claude: {
    bg: "#331914",
    hi: "#fed7aa",
    mid: "#f97316",
    dark: "#9a3412",
    accent: "#ffedd5",
    eye: "#1c1917",
  },
};

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getAgentPalette(agentId: string): SpritePalette {
  const key = String(agentId || "").toLowerCase();
  if (PALETTES[key]) return PALETTES[key];
  const hues = [195, 145, 325, 42, 275, 10, 170];
  const h = hues[hashStr(key) % hues.length];
  return {
    bg: `hsl(${h} 38% 18%)`,
    hi: `hsl(${h} 85% 78%)`,
    mid: `hsl(${h} 72% 54%)`,
    dark: `hsl(${h} 58% 32%)`,
    accent: `hsl(${h} 95% 88%)`,
    eye: "#111827",
  };
}

// 16x16 pixel grids: '.'=transparent, 'h'=hi, 'm'=mid, 'd'=dark, 'a'=accent, 'e'=eye
const SPRITE_GRIDS: Record<string, [string[], string[]]> = {
  antigravity: [
    [
      ".......aa.......",
      "......ahha......",
      ".....ahmmha.....",
      "....ahmmmmha....",
      "..a.hmmmmmmh.a..",
      ".ahhmmmmmmmmhha.",
      "ahmmmehmmhemhmha",
      "ahmmmmmmmmmmmmha",
      ".dmmmmmahammmmd.",
      "..dmmmh..hmmmd..",
      "...ddm....mdd...",
      "....dm....md....",
      "...dh......hd...",
      "..dd........dd..",
      "................",
      "................",
    ],
    [
      "................",
      ".......aa.......",
      "......ahha......",
      "..a..ahmmha..a..",
      ".ahh.hmmmmh.hha.",
      "ahmmhmmmmmmhmmha",
      "ahmmmehmmhemhmha",
      ".dmmmmmmmmmmmmd.",
      "..dmmmahhammmd..",
      "...ddmh..hmdd...",
      "....dm....md....",
      "...dh......hd...",
      "..dd........dd..",
      "................",
      "................",
      "................",
    ],
  ],
  codex: [
    [
      ".......aa.......",
      ".......mm.......",
      "...dddddddddd...",
      "..dhhhhhhhhhhd..",
      "..dhmmmmmmmmhd..",
      "..dhmddddddmhd..",
      "..dhmdaddadmhd..",
      "..dhmdmaamdmhd..",
      "..dhmddddddmhd..",
      "..dhmmmmmmmmhd..",
      "...dddddddddd...",
      "....dmm..mmd....",
      "...dmmmddmmmd...",
      "...dd......dd...",
      "................",
      "................",
    ],
    [
      ".......hh.......",
      ".......aa.......",
      "...dddddddddd...",
      "..dhhhhhhhhhhd..",
      "..dhmmmmmmmmhd..",
      "..dhmddddddmhd..",
      "..dhmdaaeadmhd..",
      "..dhmdmhhmdmhd..",
      "..dhmddddddmhd..",
      "..dhmmmmmmmmhd..",
      "...dddddddddd...",
      "...dmmmddmmmd...",
      "....dmm..mmd....",
      "....dd....dd....",
      "................",
      "................",
    ],
  ],
  dsh: [
    [
      "................",
      ".......a........",
      ".....a.a.a......",
      "......h.h.......",
      "....ddddddd.....",
      "..ddhhhhhhhdd...",
      ".dhhmmmmmmmmhd..",
      ".dhmmemmmmmmmhd.",
      "dhmmmmmmmmmmmmhd",
      "dmmmmmmmmmmmhhhd",
      ".dmmmmmmmmmhhd..",
      "..ddmmmmmmdd.dd.",
      "....dddddd....d.",
      "................",
      "................",
      "................",
    ],
    [
      "......a.a.......",
      "....a..a..a.....",
      ".......h........",
      "....ddddddd.....",
      "..ddhhhhhhhdd...",
      ".dhhmmmmmmmmhd..",
      ".dhmmemmmmmmmhd.",
      "dhmmmmmmmmmmmmhd",
      "dmmmmmmmmmmmhhhd",
      ".dmmmmmmmmmhhd..",
      "..ddmmmmmmdd..d.",
      "....dddddd...dd.",
      "................",
      "................",
      "................",
      "................",
    ],
  ],
  llm: [
    [
      "....d..dd..d....",
      "....m..mm..m....",
      "..dddddddddddd..",
      "..dhhhhhhhhhhd..",
      "dmhmmmmmmmmmmhmd",
      "..hmddaaaaaddh..",
      "dmhmdaheeheadhmd",
      "dmhmdaheehadhmd.",
      "..hmddaaaaaddh..",
      "dmhmmmmmmmmmmhmd",
      "..dhhhhhhhhhhd..",
      "..dddddddddddd..",
      "....m..mm..m....",
      "....d..dd..d....",
      "................",
      "................",
    ],
    [
      "....a..aa..a....",
      "....h..hh..h....",
      "..dddddddddddd..",
      "..dhhhhhhhhhhd..",
      "ahhmmmmmmmmmmhha",
      "..hmddhhhhdddh..",
      "ahhmdehhaahedhha",
      "ahhmdehhaahedhha",
      "..hmddhhhhdddh..",
      "ahhmmmmmmmmmmhha",
      "..dhhhhhhhhhhd..",
      "..dddddddddddd..",
      "....h..hh..h....",
      "....a..aa..a....",
      "................",
      "................",
    ],
  ],
  claude: [
    [
      ".......aa.......",
      ".......hh.......",
      "..a....mm....a..",
      "...h..dmmh..h...",
      "....hmmmmmmh....",
      "..dhmmemmemmhd..",
      "ahmmmmmmmmmmmmha",
      "ahmmmmmaammmmmha",
      "..dhmmmmmmmmhd..",
      "....hmmmmmmh....",
      "...h..dmmd..h...",
      "..a....mm....a..",
      ".......hh.......",
      ".......aa.......",
      "................",
      "................",
    ],
    [
      ".......hh.......",
      ".......aa.......",
      "...a...mm...a...",
      "....h.dmmh.h....",
      "...dhmmmmmmhd...",
      "..dhmmemmemmhd..",
      ".ahmmmmmmmmmmha.",
      ".ahmmmmaammmmha.",
      "..dhmmmmmmmmhd..",
      "...dhmmmmmmhd...",
      "....h.dmmd.h....",
      "...a...mm...a...",
      ".......aa.......",
      ".......hh.......",
      "................",
      "................",
    ],
  ],
  default: [
    [
      "................",
      "......aaaa......",
      "....ddhhhhdd....",
      "...dmmmmmmmmd...",
      "..dhmmemmemmhd..",
      "..dhmmmmmmmmhd..",
      "..dhmmhaahmmhd..",
      "..dmmmmmmmmmmd..",
      "...dddddddddd...",
      "....dmm..mmd....",
      "...dmm....mmd...",
      "....dd....dd....",
      "................",
      "................",
      "................",
      "................",
    ],
    [
      "......aaaa......",
      "....ddhhhhdd....",
      "...dmmmmmmmmd...",
      "..dhmmemmemmhd..",
      "..dhmmmmmmmmhd..",
      "..dhmmhaahmmhd..",
      "..dmmmmmmmmmmd..",
      "...dddddddddd...",
      "...dmm....mmd...",
      "....dmm..mmd....",
      "....dd....dd....",
      "................",
      "................",
      "................",
      "................",
      "................",
    ],
  ],
};

const spriteCache = new Map<string, HTMLCanvasElement>();

export function getCachedSpriteCanvas(
  agentId: string,
  theme: "light" | "dark",
  size: number,
  dpr: number,
  frame: 0 | 1
): HTMLCanvasElement {
  const norm = String(agentId || "default").toLowerCase();
  const key = `${norm}:${theme}:${size}:${dpr}:${frame}`;
  const hit = spriteCache.get(key);
  if (hit) return hit;

  if (spriteCache.size > 256) spriteCache.clear();
  const cv = document.createElement("canvas");
  const px = Math.max(16, Math.round(size * dpr));
  cv.width = px;
  cv.height = px;
  const ctx = cv.getContext("2d");
  if (ctx) {
    ctx.imageSmoothingEnabled = false;
    const pal = getAgentPalette(norm);
    const grid = (SPRITE_GRIDS[norm] || SPRITE_GRIDS.default)[frame];
    const cell = px / 16;
    const colorMap: Record<string, string> = {
      h: pal.hi,
      m: pal.mid,
      d: pal.dark,
      a: pal.accent,
      e: pal.eye,
    };
    for (let y = 0; y < 16; y++) {
      const row = grid[y] || "";
      for (let x = 0; x < 16; x++) {
        const ch = row[x];
        const col = colorMap[ch];
        if (!col) continue;
        ctx.fillStyle = col;
        ctx.fillRect(Math.floor(x * cell), Math.floor(y * cell), Math.ceil(cell), Math.ceil(cell));
      }
    }
  }
  spriteCache.set(key, cv);
  return cv;
}
