<p align="center">
  <img src="assets/rasgo-logo-dark-rounded.png" width="84" alt="Rasgo Canvas logo" />
</p>

<h1 align="center">Rasgo Canvas</h1>

<p align="center"><strong>From generation and editing to final cut — create freely with AI agents.</strong></p>

<p align="center">
  An all-in-one, local-first AI visual workspace for both beginners and pros.<br />
  Beginners get <strong>ready-to-use Image &amp; Video Workbenches</strong>; power users get an <strong>Infinite Canvas</strong> for node workflows, batch creation, native AI agents, and film production.
</p>

<p align="center">
  <a href="https://github.com/jianzz007/rasgo-canvas-open/stargazers"><img src="https://img.shields.io/github/stars/jianzz007/rasgo-canvas-open?style=flat-square&amp;logo=github&amp;label=Stars&amp;labelColor=1f1f22&amp;color=3b3b40" alt="GitHub Stars" /></a>
  <a href="https://github.com/jianzz007/rasgo-canvas-open/releases/latest"><img src="https://img.shields.io/github/v/release/jianzz007/rasgo-canvas-open?style=flat-square&amp;label=Release&amp;labelColor=1f1f22&amp;color=52525b" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.5-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/Workspace-Local--first%20%7C%20BYOK-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Local-first BYOK" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-ELv2-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Elastic License 2.0" /></a>
</p>

<p align="center">
  <a href="README.md">中文</a> ·
  <strong>English</strong> ·
  <a href="https://rasgoai.top/create"><strong>Try Online</strong></a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#community--support">Community</a> ·
  <a href="LOCAL_MODELS.md">Local Models</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="LICENSE">ELv2</a>
</p>

- **Dual-track UX for everyone**: Generate immediately in the **Image / Video Workbenches** without learning node graphs — or switch to the **Infinite Canvas** for deep visual control and batch pipelines.
- **Strong image generation → precision editing**: Inpainting / box-select edit, outpainting, background removal (BiRefNet / RMBG-2.0), super-resolution (Real-ESRGAN / HAT / OSEDiff), multi-angle, relighting/material editing, and layered SVG editing.
- **Native Agent + MCP collaboration**: Built-in canvas Agent plans steps, builds nodes and links, invokes reusable skills, and runs generation. Includes `mcp-bridge/` to connect Claude Code, Codex, Cursor, and Trae.
- **No login wall, BYOK local-first**: Bring your own **OpenAI / Google Gemini / Volcengine Ark** API keys with built-in model health monitoring — or use [rasgoai.top](https://rasgoai.top) with zero setup.

<p align="center">
  <img src="assets/screenshots/create.jpg" alt="Rasgo Canvas Home" width="100%" />
</p>

## What's New

- **[v0.1.0](CHANGELOG.md)** — Initial Open Edition release (ELv2) with no-login local startup, multi-protocol BYOK channels, and live model health monitoring.
- One-click **Copy prompt for AI Agent setup** for both the app and optional local matting / upscaling tools.
- Full suite ready out of the box: **Image & Video Workbenches, Infinite Canvas, Smart Tools, Skills, Prompts, and Film Studio**.

## Core Capabilities

### 1. Image Generation to Precision Editing
From prompt inspiration and text/image-to-image to **box-select inpainting, outpainting, AI matting (BiRefNet / RMBG-2.0), super-resolution (Real-ESRGAN / HAT / OSEDiff), multi-angle, lighting/material restyling, and layered SVG editing** — every edit spawns a new non-destructive canvas node for easy comparison.

### 2. Native Agent + External MCP
- **Built-in Canvas Agent**: Describe what you want in natural language; the Agent lays out nodes, wires references, applies reusable Skills, and triggers generation.
- **External Agent (MCP)**: Connect Claude Code, Codex, Cursor, or Trae directly to the same canvas via `mcp-bridge/`.

### 3. Beginner-Friendly & Pro-Grade
- **For Beginners**: One-prompt home creation, clean **Image / Video Workbenches**, and a curated **Prompt Library**.
- **For Power Users & Teams**: **Infinite Canvas** with character cards, batch tables, storyboard tables, version comparisons, and workflow templates.

### 4. Native Adobe Photoshop Plugin (UXP · v0.3.22)
Stay inside Photoshop: run **Text-to-Image, Image-to-Image, Outpaint, Super-Resolution, and Background Removal** directly against your active layer, with automatic layer dimensions, **dynamic per-model resolutions (including 8K for `nano-banana-3` / `nano3`)**, 16-multiple alignment, aspect presets, and batch generation. Source and install scripts are included in [ps-plugin/README.md](ps-plugin/README.md).

### 5. Optional Film Studio Pipeline
Need a full short film or episodic sequence? Switch to **Film Studio (`/studio`)** for an end-to-end **Script → Characters & Scenes → Storyboard & Video → 4-track Timeline Export** workflow.

### More Standout Features
- **3D Multi-Angle & Lighting Stage**: Three.js-powered camera and lighting controls for precise composition
- **Sketch-to-Image Draw Dialog**: Built-in lightweight canvas (7 shapes, resize/recolor, undo/redo) dropping straight into an image node
- **Agent Memory & Brand Kits**: Keep visual rules and preferences consistent across canvases
- **Local Usage Stats & Model Health**: Activity heatmap, model usage trends, per-tool call counts & latency, plus 10-call / 24h / 7d availability monitoring
- **Large Canvas Performance & Themes**: Smooth pan/zoom at 1,000+ nodes, light/dark themes, and Chinese/English UI

## Product Tour

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/canvas.jpg" alt="Infinite Canvas with Agent" /></td>
    <td width="50%"><img src="assets/screenshots/tools.jpg" alt="Smart Tools" /></td>
  </tr>
  <tr>
    <td><b>Infinite Canvas + Agent in Action</b>: Character sheets → 8 wired storyboard frames → generated videos with live Agent reasoning.</td>
    <td><b>Editing &amp; Smart Tools</b>: Inpaint, outpaint, matting, super-resolution, multi-angle, lighting/material, layered SVG.</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/image.jpg" alt="Image Workbench" /></td>
    <td width="50%"><img src="assets/screenshots/video.jpg" alt="Video Workbench" /></td>
  </tr>
  <tr>
    <td><b>Image Workbench (Easy)</b>: Clean resolution, ratio, and reference controls with organized output history.</td>
    <td><b>Video Workbench (Easy)</b>: First/last frame, image-to-video, ratio/duration presets, and task tracking.</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/prompts.jpg" alt="Prompt Library" /></td>
    <td width="50%"><img src="assets/screenshots/skills.jpg" alt="Skills Center" /></td>
  </tr>
  <tr>
    <td><b>Prompt Library</b>: Curated visual prompts with one-click reuse.</td>
    <td><b>Skills Center</b>: Reusable creative workflows and methods callable by your Agent.</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/studio.jpg" alt="Film Studio" /></td>
    <td width="50%"><img src="assets/screenshots/assets.jpg" alt="My Assets" /></td>
  </tr>
  <tr>
    <td><b>Film Studio</b>: Script → assets → storyboard &amp; video → 4-track timeline export.</td>
    <td><b>My Assets</b>: Unified local library shared across all canvases and workbenches.</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/ps-plugin-card.jpg" alt="Rasgo Photoshop Plugin" /></td>
    <td width="50%"><img src="assets/screenshots/config.jpg" alt="Multi-protocol channel settings" /></td>
  </tr>
  <tr>
    <td><b>Photoshop Plugin (UXP · v0.3.22)</b>: Layer-level gen/edit/outpaint/upscale/matting with dynamic per-model resolutions up to <b>8K</b> (nano3).</td>
    <td><b>Multi-Protocol Channels &amp; Health</b>: OpenAI / Google Gemini / Volcengine Ark presets, keys stay strictly local.</td>
  </tr>
</table>

## Quick Start

Requires **Node.js ≥ 22.5** (`ffmpeg`, matting, and upscaling engines are optional — see [LOCAL_MODELS.md](LOCAL_MODELS.md)).

### Install with an AI Agent

Paste this prompt into Claude Code / Codex / Cursor / Trae:

```text
Please clone and start Rasgo Canvas (https://github.com/jianzz007/rasgo-canvas-open): verify Node.js >= 22.5, install dependencies in both the root directory and canvas-app (canvas-app already includes .npmrc with legacy-peer-deps), build the frontend, start it in local no-login mode (HOST=127.0.0.1 RASGO_LOCAL_OPEN=1), and open the local URL.
```

### Windows

```bash
git clone https://github.com/jianzz007/rasgo-canvas-open.git
cd rasgo-canvas-open
# Double-click start.bat to install, build, and launch automatically
```

### macOS / Linux

```bash
git clone https://github.com/jianzz007/rasgo-canvas-open.git
cd rasgo-canvas-open
chmod +x start.sh && ./start.sh
```

The app binds to `127.0.0.1:3230` by default (automatically switches to `3240` / `3250` if `3230` is busy).

### Model Configuration

- **BYOK (Local)**: Open **Config → Channels → Add Channel**. Presets for **OpenAI / Google Gemini / Volcengine Ark** are built in. Keys stay strictly local.
- **Optional Rasgo Cloud**: Don't want to manage API keys yourself? Use the hosted version directly at [rasgoai.top/create](https://rasgoai.top/create) (register and join our QQ Group `1138474699` to request free trial credits).
- **Optional Local Models**: Setup instructions for matting (BiRefNet / RMBG-2.0), upscaling (Real-ESRGAN / HAT / OSEDiff), and FFmpeg are in [LOCAL_MODELS.md](LOCAL_MODELS.md).

## Community & Support

Join the **rasgoai QQ Group** (Group ID: `1138474699`) to share works, discuss workflows, and get help. **New users of the hosted version can request free trial credits in the group after signing up:**

<p align="center">
  <img src="assets/qq-group.png" alt="rasgoai QQ Group QR Code (ID: 1138474699)" width="240" />
</p>

Bug reports and feature requests are welcome via [GitHub Issues](https://github.com/jianzz007/rasgo-canvas-open/issues) (never paste API keys or private data).

### Commercial Licensing & Partnerships

Free for personal and internal enterprise self-hosting. For **commercial hosted licensing, custom development, or compute/API sponsorship partnerships**, contact: **jianzz0508@gmail.com**.

## Security

- Intended for **local, single-user, or trusted-network** environments by default. Do not expose directly to the public internet without HTTPS, reverse-proxy authentication, and strict CORS limits.
- Report vulnerabilities privately to **jianzz0508@gmail.com** (see [SECURITY.md](SECURITY.md)).

## License & Notices

Licensed under the [Elastic License 2.0 (ELv2)](LICENSE) (**Source-Available**): free to use, copy, modify, and self-host internally; **prohibited to provide as a hosted or managed SaaS service to third parties**.

Third-party and upstream copyright notices are preserved in [NOTICE](NOTICE).

## Star History

<a href="https://www.star-history.com/#jianzz007/rasgo-canvas-open&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=jianzz007/rasgo-canvas-open&amp;type=Date&amp;theme=dark" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=jianzz007/rasgo-canvas-open&amp;type=Date" width="100%" />
  </picture>
</a>
