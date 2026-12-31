<p align="center">
  <img src="assets/rasgo-logo-dark-rounded.png" width="84" alt="Rasgo Canvas logo" />
</p>

<h1 align="center">Rasgo Canvas</h1>

<p align="center"><strong>把创意和剧本，在无限画布上直出成片</strong></p>

<p align="center">
  <a href="https://rasgoai.top"><strong>在线体验</strong></a> ·
  <a href="#快速开始">本地一键启动</a> ·
  <a href="#交流与支持">QQ 交流群</a> ·
  <a href="LOCAL_MODELS.md">本地模型</a> ·
  <a href="SECURITY.md">安全策略</a> ·
  <a href="LICENSE">ELv2</a>
</p>

**Rasgo Canvas（Open Edition）** 是一个面向 AI 视频、短剧与多模态创作者的**源码开放本地工作台**：集成**无限画布、成片工坊（剧本 → 角色 → 分镜 → 时间轴导出）、生图 / 视频工作台、智能工具、技能中心与 Agent / MCP 协作**。

- **本地免登录、免费使用**：支持自带 API Key（BYOK：**OpenAI / Google Gemini / 火山方舟 Ark**）与可选本地增强模型（抠图 / 超分 / FFmpeg）。
- **可选官方云端**：不想折腾渠道和环境？可直接前往 [rasgoai.top](https://rasgoai.top) 按量使用。

<p align="center">
  <img src="assets/screenshots/create.jpg" alt="Rasgo Canvas 创作首页" width="100%" />
</p>

## 交流与支持

欢迎加入 **rasgoai 交流群**（群号：`1138474699`）交流玩法、反馈问题与分享作品：

<p align="center">
  <img src="assets/qq-group.png" alt="rasgoai QQ 交流群二维码（群号：1138474699）" width="240" />
</p>

<!-- 算力合作 / 赞助商位（后续按需启用） -->

## 产品一览

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/canvas.jpg" alt="无限画布" /></td>
    <td width="50%"><img src="assets/screenshots/studio.jpg" alt="成片工坊" /></td>
  </tr>
  <tr>
    <td><b>无限画布</b>：图片、视频、文本、角色卡、分镜脚本表、批量创作表自由编排，内置 Agent 与 MCP 桥接。</td>
    <td><b>成片工坊</b>：剧本解析 → 角色与场景 → 分镜首帧与视频 → 四轨轻量时间轴裁剪导出。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/image.jpg" alt="生图工作台" /></td>
    <td width="50%"><img src="assets/screenshots/video.jpg" alt="视频工作台" /></td>
  </tr>
  <tr>
    <td><b>生图工作台</b>：统一管理参数、多比例分辨率与历史结果，支持多种协议模型直连。</td>
    <td><b>视频工作台</b>：覆盖首尾帧、图生视频、画幅/时长与任务状态跟踪。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/tools.jpg" alt="智能工具" /></td>
    <td width="50%"><img src="assets/screenshots/prompts.jpg" alt="提示词库" /></td>
  </tr>
  <tr>
    <td><b>智能工具</b>：抠图、超分、局部修改、扩图、多角度、灯光/材质、SVG 分层编辑。</td>
    <td><b>提示词库</b>：高质量多模态提示词卡片浏览与一键复用。</td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshots/skills.jpg" alt="技能中心" /></td>
    <td width="50%"><img src="assets/screenshots/assets.jpg" alt="我的资产" /></td>
  </tr>
  <tr>
    <td><b>技能中心</b>：沉淀可复用创作工作流与专业技能，配合 Agent 协同创作。</td>
    <td><b>我的资产</b>：生成结果与上传素材集中归档管理，跨项目复用。</td>
  </tr>
</table>

### 多协议渠道配置与模型可用率监控

<p align="center">
  <img src="assets/screenshots/config.jpg" alt="多协议模型渠道配置" width="100%" />
</p>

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
- **可选 Rasgo 云端**：也可直接使用 [rasgoai.top](https://rasgoai.top)；进阶用户可通过环境变量 `RASGO_CLOUD_URL` 覆盖云端地址（默认 `https://rasgoai.top`）。
- **本地离线增强（可选）**：抠图（BiRefNet / RMBG-2.0）、超分（Real-ESRGAN / HAT / OSEDiff）与 FFmpeg 安装步骤见 [LOCAL_MODELS.md](LOCAL_MODELS.md)。

## 安全提示

- 本项目默认面向**个人、本地或可信内网环境**。未经 HTTPS、反代鉴权与 CORS 限制前，请勿直接暴露到公网。
- 漏洞反馈请勿发公开 Issue，请联系 **jianzz0508@gmail.com**（见 [SECURITY.md](SECURITY.md)）。

## 许可证与声明

本项目源码采用 [Elastic License 2.0 (ELv2)](LICENSE)（**Source-Available / 源码可用**）：允许个人与企业内部免费使用、修改与自部署，**禁止作为托管 SaaS 服务提供给第三方**。

第三方与上游基础代码版权声明详见 [NOTICE](NOTICE)。
