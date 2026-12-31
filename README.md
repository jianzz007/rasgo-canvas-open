<p align="center">
  <img src="assets/rasgo-logo-dark-rounded.png" width="84" alt="Rasgo Canvas logo" />
</p>

<h1 align="center">Rasgo Canvas</h1>

<p align="center"><strong>从生图、精修到成片，和 Agent 一起自由创作</strong></p>

<p align="center">
  面向新手与专业创作者的全能 AI 视觉工作台。<br />
  小白用<strong>开箱即用的工作台</strong>一分钟出图出视频，<br />
  资深创作者在<strong>无限画布</strong>里自由编排节点、连接 Agent 与成片工坊。
</p>

<p align="center">
  <a href="https://github.com/jianzz007/rasgo-canvas-open/stargazers"><img src="https://img.shields.io/github/stars/jianzz007/rasgo-canvas-open?style=flat-square&amp;logo=github&amp;label=Stars&amp;labelColor=1f1f22&amp;color=3b3b40" alt="GitHub Stars" /></a>
  <a href="https://github.com/jianzz007/rasgo-canvas-open/releases/latest"><img src="https://img.shields.io/github/v/release/jianzz007/rasgo-canvas-open?style=flat-square&amp;label=Release&amp;labelColor=1f1f22&amp;color=52525b" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.5-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/Workspace-Local--first%20%7C%20BYOK-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Local-first BYOK" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-ELv2-52525b?style=flat-square&amp;labelColor=1f1f22" alt="Elastic License 2.0" /></a>
</p>

<p align="center">
  <strong>中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="https://rasgoai.top/create"><strong>在线体验</strong></a> ·
  <a href="#快速开始">本地一键启动</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#交流与支持">QQ 交流群</a> ·
  <a href="LOCAL_MODELS.md">本地模型</a> ·
  <a href="SECURITY.md">安全策略</a> ·
  <a href="LICENSE">ELv2</a>
</p>

- **双轨体验，人人顺手**：不需要懂节点也能在「生图 / 视频工作台」快速出片；需要深度控图与批量流转，切到「无限画布」即可自由搭建工作流。
- **生图 → 改图全链路**：不只是文生图，更内置局部重绘/框选直改、扩图、抠图去背、超清放大、多角度、灯光/材质重塑与 SVG 分层编辑。
- **强悍的 Agent 与 MCP 协作**：原生画布 Agent 能理解上下文、自动搭节点/连线、调用技能并执行生成；内置 `mcp-bridge/`，可一键连接 Claude Code / Codex / Cursor / Trae。
- **本地免登录、自带 Key 免费用**：支持 **OpenAI / Google Gemini / 火山方舟（Ark）** 等协议及模型可用率监控；不想折腾渠道，也可前往 [rasgoai.top](https://rasgoai.top) 免配置体验。

<p align="center">
  <img src="assets/screenshots/create.jpg" alt="Rasgo Canvas 创作首页" width="100%" />
</p>

## 最近更新

- **[v0.1.0](CHANGELOG.md)** — 首个 Open Edition 源码开放版本（ELv2），支持本地免登录启动、多协议 BYOK 渠道配置与模型可用率监控。
- 内置 **一键复制给 AI Agent 部署** 指引（支持主程序及本地抠图 / 超分引擎）。
- 完整上线 **生图 / 视频工作台、无限画布、智能工具、技能中心、提示词库与成片工坊**。

## 核心能力

### 1. 生图到精修，一步到位
从灵感探索、文生图/图生图，到**框选局部修改、智能扩图、AI 抠图（BiRefNet / RMBG-2.0）、超清放大（Real-ESRGAN / HAT / OSEDiff）、多角度视角、灯光/材质重塑、SVG 分层编辑**——改图直接在原图上出新节点，不破坏原始素材、方便版本对比。

### 2. 原生 Agent + 外部 MCP 协作
- **画布内 Agent**：用自然语言说想法，Agent 会规划步骤、搭节点、建连线、挂载角色/场景参考并调用模型生成，配合「技能中心」把好方法沉淀成可复用技能。
- **外部 Agent 接入（MCP）**：通过内置 `mcp-bridge/`，在 Claude Code、Codex、Cursor、Trae 等工具里直接读写和操作同一张画布。

### 3. 小白友好 + 专业可控，双轨并行
- **给新手（开箱即用）**：创作首页一句话直出、**生图工作台 / 视频工作台**（参数直观、历史清晰）、**提示词库**（浏览灵感一键复用）。
- **给资深创作者与团队（极致自由）**：**无限画布**（自由节点编排、角色卡、批量创作表、分镜脚本表、多版本对比、工作流模板复用）。

### 4. Adobe Photoshop 原生插件（UXP · v0.3.22）
设计师不用切出 Photoshop，在图层面板里就能直接调用 **文生图 / 图生图 / 扩图 / 超分 / 抠图**，自动识别当前图层尺寸，**按模型动态匹配可选分辨率（含 `nano-banana-3` / `nano3` 8K 超清输出）**，支持 16 倍数对齐、常用宽高比与批量出图。插件源码与一键安装脚本已随仓库提供，详见 [ps-plugin/README.md](ps-plugin/README.md)。

### 5. 从创意到视频成片（可选闭环）
需要做完整短剧或系列视频时，可直接切换到 **成片工坊（`/studio`）**，按 **剧本解析 → 角色与场景 → 分镜首帧与视频 → 四轨轻量时间轴裁剪导出** 一站式跑通。

### 更多亮点细节
- **3D 多角度与灯光舞台**：基于 Three.js 直观调节机位视角与打光方向，精准控图
- **手绘草图一键成图**：内置轻量画板（7 种形状、缩放换色、撤销重做），草图直落图片节点
- **Agent 长期记忆 & 品牌套件**：沉淀风格规范与偏好，跨画布保持一致调性
- **本地使用统计 & 模型可用率监控**：内置活跃热力图、模型趋势、各工具调用次数/耗时统计，以及最近 10 次 / 24h / 7d 可用率监控
- **大画布流畅优化 & 双语双主题**：千级节点流畅缩放拖动，支持深浅色切换与中英双语界面

## 产品一览

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/canvas.jpg" alt="无限画布与 Agent 协同" /></td>
    <td width="50%"><img src="assets/screenshots/tools.jpg" alt="智能工具与改图链路" /></td>
  </tr>
  <tr>
    <td><b>无限画布 + Agent 实战</b>：角色三视图 → 8 镜参考连线 → 成片视频，右侧 Agent 全程规划与执行。</td>
    <td><b>生图改图与智能工具</b>：局部修改、扩图、抠图、超分、多角度、灯光/材质、SVG 分层编辑。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/image.jpg" alt="生图工作台" /></td>
    <td width="50%"><img src="assets/screenshots/video.jpg" alt="视频工作台" /></td>
  </tr>
  <tr>
    <td><b>生图工作台（新手友好）</b>：直观的分辨率/比例/参考图参数面板，结果自动归档。</td>
    <td><b>视频工作台（新手友好）</b>：支持首尾帧、图生视频、画幅/时长与任务状态跟踪。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/prompts.jpg" alt="提示词库" /></td>
    <td width="50%"><img src="assets/screenshots/skills.jpg" alt="技能中心" /></td>
  </tr>
  <tr>
    <td><b>提示词库</b>：高质量多模态灵感卡片，一键复用提示词与构图思路。</td>
    <td><b>技能中心</b>：沉淀导演、分镜、设计、修图等方法论，配合 Agent 精准调用。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/studio.jpg" alt="成片工坊" /></td>
    <td width="50%"><img src="assets/screenshots/assets.jpg" alt="我的资产" /></td>
  </tr>
  <tr>
    <td><b>成片工坊</b>：剧本 → 角色场景 → 分镜视频 → 四轨轻量时间轴导出成片。</td>
    <td><b>我的资产</b>：生成结果与上传素材集中归档，跨画布、跨工作台复用。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/ps-plugin-card.jpg" alt="Rasgo Photoshop 插件界面" /></td>
    <td width="50%"><img src="assets/screenshots/config.jpg" alt="多协议模型渠道配置" /></td>
  </tr>
  <tr>
    <td><b>Photoshop 原生插件（UXP · v0.3.22）</b>：图层直连生图/改图/扩图/超分/抠图，按模型动态支持最高 <b>8K</b>（nano3）与 16 倍数对齐。</td>
    <td><b>多协议渠道与可用率监控</b>：内置 OpenAI / Google Gemini / 火山方舟 Ark 预设，密钥仅存本机。</td>
  </tr>
</table>

## 快速开始

环境要求：**Node.js ≥ 22.5**（`ffmpeg`、抠图、超分等本地增强工具为可选，详见 [LOCAL_MODELS.md](LOCAL_MODELS.md)）。

### 用 AI Agent 一键安装

把下面这段话直接发给 Claude Code / Codex / Cursor / Trae：

```text
请帮我克隆并启动 Rasgo Canvas（https://github.com/jianzz007/rasgo-canvas-open）：检查 Node.js >= 22.5，分别安装根目录和 canvas-app 依赖（canvas-app 已含 .npmrc legacy-peer-deps），构建前端并按本地免登录模式启动（HOST=127.0.0.1 RASGO_LOCAL_OPEN=1），最后帮我打开本地访问地址。
```

### Windows

```bash
git clone https://github.com/jianzz007/rasgo-canvas-open.git
cd rasgo-canvas-open
# 双击 start.bat，自动安装依赖、构建并打开浏览器
```

### macOS / Linux

```bash
git clone https://github.com/jianzz007/rasgo-canvas-open.git
cd rasgo-canvas-open
chmod +x start.sh && ./start.sh
```

启动后默认仅监听 `127.0.0.1:3230`（若 `3230` 被占用会自动避让至 `3240` / `3250`）。

### 配置模型

- **自带 API Key（BYOK）**：进入 **配置 → 渠道 → 新增渠道**，内置 **OpenAI / Google Gemini / 火山方舟 Ark** 预设，密钥仅保存在本机。
- **可选 Rasgo 云端**：不想自己配置 API Key？可直接打开 [rasgoai.top/create](https://rasgoai.top/create) 使用官方在线版（注册后加入 QQ 交流群 `1138474699` 联系群主领取体验积分）。
- **本地离线增强（可选）**：抠图（BiRefNet / RMBG-2.0）、超分（Real-ESRGAN / HAT / OSEDiff）与 FFmpeg 安装步骤见 [LOCAL_MODELS.md](LOCAL_MODELS.md)。

## 交流与支持

欢迎加入 **rasgoai 交流群**（群号：`1138474699`）交流玩法、反馈问题与分享作品；**在线版注册用户入群联系群主可领取体验积分**：

<p align="center">
  <img src="assets/qq-group.png" alt="rasgoai QQ 交流群二维码（群号：1138474699）" width="240" />
</p>

问题反馈与功能建议欢迎提交 [GitHub Issues](https://github.com/jianzz007/rasgo-canvas-open/issues)（提交前请勿粘贴任何 API Key 或个人隐私信息）。

### 商业授权与合作

本项目欢迎个人与企业内部免费自部署使用。如需**商业化托管授权、定制开发、算力 / API 渠道赞助合作**，请联系：**jianzz0508@gmail.com**。

<!-- 算力合作 / 赞助商位（后续按需启用） -->

## 安全提示

- 本项目默认面向**个人、本地或可信内网环境**。未经 HTTPS、反代鉴权与 CORS 限制前，请勿直接暴露到公网。
- 漏洞反馈请勿发公开 Issue，请联系 **jianzz0508@gmail.com**（见 [SECURITY.md](SECURITY.md)）。

## 许可证与声明

本项目源码采用 [Elastic License 2.0 (ELv2)](LICENSE)（**Source-Available / 源码可用**）：允许个人与企业内部免费使用、修改与自部署，**禁止作为托管 SaaS 服务提供给第三方**。

第三方与上游基础代码版权声明详见 [NOTICE](NOTICE)。

## Star History

<a href="https://www.star-history.com/#jianzz007/rasgo-canvas-open&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=jianzz007/rasgo-canvas-open&amp;type=Date&amp;theme=dark" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=jianzz007/rasgo-canvas-open&amp;type=Date" width="100%" />
  </picture>
</a>
