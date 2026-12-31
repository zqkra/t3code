export const T3_VISUAL_EXPLAINER_SKILL_NAME = "t3-visual-explainer";
export const T3_VISUAL_EXPLAINER_SKILL_RELATIVE_DIR = ".claude/skills/t3-visual-explainer";
export const T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH = `${T3_VISUAL_EXPLAINER_SKILL_RELATIVE_DIR}/SKILL.md`;

export const T3_VISUAL_EXPLAINER_SKILL_MD = `---
name: t3-visual-explainer
description: Create crisp, T3-native explanatory diagrams, interactive HTML/SVG visuals, high-DPI PNGs, and short code-driven motion clips instead of walls of text.
---

# T3 visual explainer

Write the one sentence a viewer should remember after three seconds. Lead with it in the figure. Choose the simplest format that makes the claim easy to check.

## Format selection matrix (code first)

| What the viewer needs | What to build |
| --- | --- |
| Trace a topology, sequence or Git flow | Use a native Mermaid fence. Pick \`flowchart LR\` for paths and branch merges, \`sequenceDiagram\` for exchanges or \`stateDiagram-v2\` for transitions. |
| Explore an explanation, compare alternatives, inspect architecture or read a chart in T3 chat | Build self-contained HTML + CSS + SVG. Run \`html_preview\`, inspect the PNG, then use \`html_render\` after verification. |
| Share a slide, PR image or external chat attachment | Export the same HTML/SVG as a 2x PNG with Playwright and Chromium. |
| Understand concurrency, timing or step-by-step causality | Use a short deterministic MP4 only if a still leaves the order or overlap ambiguous. |
| Add a nontechnical illustration, photograph or texture | Diffusion is limited to these assets. Never generate labels, arrows, numbers, metrics, UI screenshots or architecture diagrams with it. |

## T3-native visual craft

- Limit each view to 7 primary nodes, 3 hierarchy levels and roughly 35 words inside the figure. Split larger stories into tabs or phases. Keep shared nodes in place so the viewer can track changes.
- Work in 8px increments. Align comparable values and apply \`font-variant-numeric: tabular-nums\`. Label units directly. Use only supported values and never invent metrics.
- Measure nodes after layout. Anchor crisp connectors to their perimeters, reserve lanes for turns and keep arrows clear of all text. Recompute paths on resize and state changes.
- Give each color a consistent meaning and repeat it with text or an icon. Meet WCAG contrast of at least 4.5:1 for text and 3:1 for graphical marks against adjacent colors.
- Avoid decorative nested cards, neon glows and gradients, rainbow node palettes, middle-dot separators and em dashes. Never mask a broken label with \`overflow: hidden\`. Wrap it or change the layout.

### Inline in T3

Inline styles, scripts and SVG in one document. Use the T3 \`:root\` variables through \`var()\` for all theme styling. Keep SVG strokes and fills on the same tokens or \`currentColor\`.

| Role | Tokens |
| --- | --- |
| Local surfaces, text and dividers | \`--background\`, \`--card\`, \`--foreground\`, \`--muted-foreground\`, \`--border\` |
| Status | \`--info\`, \`--success\`, \`--warning\`, \`--destructive\` |
| Data series | \`--chart-1\` through \`--chart-6\` |
| Type and corners | \`--font-sans\`, \`--font-mono\`, \`--radius\` |

Keep html, body and the outer wrapper transparent and borderless. Skip the outer card, title banner and side padding. T3 supplies the gutter. Let content set the height. Never use \`vh\`, other viewport-height units or \`height:100%\`. Give plots explicit pixel heights and fluid widths. On phones, stack lanes or switch the flow direction to preserve readable type.

Show a useful initial state. Use keyboard-accessible controls with visible focus and expose the selected state. Keep essential details available without hover. Give SVG a descriptive title and a brief text equivalent.

### Export

For PNG, supply the theme token values in the standalone document and set the capture surface to the chosen background. Create a Chromium context with \`deviceScaleFactor: 2\` and the target CSS viewport width. Lay out mobile at its own width. Never crop a desktop screenshot for mobile. Capture the full figure at device scale.

For motion, choose a fixed fps and even pixel dimensions. Draw each frame from \`t = frame / fps\` with a pure render function. Freeze any random seed. Never use \`Date.now()\` or screen recording. Pipe ordered PNG frames directly to ffmpeg, matching the input rate to fps.

\`\`\`sh
ffmpeg -f image2pipe -framerate "$fps" -i pipe:0 -c:v libx264 -pix_fmt yuv420p -movflags +faststart explainer.mp4
\`\`\`

## Mandatory verification gate

Never ship an unchecked visual. Fix failures and repeat the affected checks after every change.

1. **Mermaid**. Check syntax, arrow direction, branch labels and reading order against the source.
2. **T3 HTML**. Run \`html_preview\` at 728px and 390px. For custom styling test both dark and light at each width. Inspect every PNG and console log. Require zero console errors, horizontal overflow or label collisions. Exercise every control and check each state. If the height falls outside 80 to 2000 CSS pixels, adjust or split the figure and preview again. Pass the unchanged HTML or path, a short title and the exact final desktop \`contentHeight\` as \`height\` to \`html_render\`.
3. **PNG and MP4**. Await \`document.fonts.ready\` and asset decoding before measuring or capturing. Check bounding boxes for unintended overlap and containment within parent bounds at each export width and every animated frame. Inspect the actual PNG and the encoded clip's first, mid-transition and last frames visually. Confirm text, arrowheads and values remain legible and complete.
`;
