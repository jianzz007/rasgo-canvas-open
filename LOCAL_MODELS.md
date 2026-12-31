# 本地增强工具与离线模型指南

Rasgo Canvas（Open Edition）的核心画布、成片工坊与 BYOK 生图/生视频只需 **Node.js ≥ 22.5** 即可运行。  
以下 **离线增强工具均为可选**——不装不影响云端与 BYOK 创作，按需安装即可在画布和「智能工具」中启用本地免费推理。

---

## 目录约定

默认探测项目上一级目录的 `tools/`（或通过 `.env` 环境变量指定任意路径）：

```text
<父目录>/tools/
├── realesrgan-ncnn-vulkan/   # 便携超分（免 Python / 免 CUDA）
├── matting/                  # AI 抠图（BiRefNet / FeyNoBg）
├── hat/                      # 进阶保真超分（可选）
├── osediff/                  # 生成式扩散超分（可选）
└── adcsr/                    # 蒸馏超分（可选）

<仓库根>/tools/
└── ffmpeg/                   # 视频合成 / 裁剪 / 抽帧（可用脚本自动安装）
```

---

## 1. FFmpeg（成片合成 / 裁剪 / 音视频处理）

在仓库根目录执行一键脚本（或将系统 `ffmpeg` 加入 `PATH` / 设置 `FFMPEG_PATH`）：

```bash
node scripts/ensure-ffmpeg.cjs
```

---

## 2. AI 超分（推荐先装便携版）

### Real-ESRGAN（最简单，免 Python / 免 CUDA）
1. 下载官方 `realesrgan-ncnn-vulkan` 便携包（支持 Windows / macOS / Linux，Vulkan GPU 加速）。
2. 解压至 `<父目录>/tools/realesrgan-ncnn-vulkan/`（确保目录内包含可执行文件 `realesrgan-ncnn-vulkan(.exe)` 与 `models/`），或在 `.env` 指定：
   ```env
   REALESRGAN_DIR=/your/path/to/realesrgan-ncnn-vulkan
   ```
3. 重启服务后，在画布「超分」或「智能工具」中选择 **`x4plus` / `anime`** 即可使用。

### 进阶超分（可选，需要独立 GPU 与 Python venv）
- **HAT**：放入 `<父目录>/tools/hat/`（含 `hat_server.py` 与 `venv/`），或设 `HAT_SERVICE_URL=http://127.0.0.1:3232`
- **OSEDiff**：放入 `<父目录>/tools/osediff/`，或设 `OSEDIFF_SERVICE_URL=http://127.0.0.1:3233`
- **AdcSR**：放入 `<父目录>/tools/adcsr/`，或设 `ADCSR_SERVICE_URL=http://127.0.0.1:3234`
- **ComfyUI SR-V3**：启动本地 ComfyUI 工作流服务并确保可用

---

## 3. AI 抠图 / 去背景（可选，需要独立 GPU 与 Python venv）

1. 将抠图服务目录放入 `<父目录>/tools/matting/`（或通过 `MATTING_DIR` 指定路径）。
2. 目录内需包含推理入口（`matting_server.py` + `venv/`）及模型权重（`models/`）：
   - **`lucida`**：`models/BiRefNet-lucida.safetensors`
   - **`rmbg2`**：`models/BiRefNet-rmbg2.safetensors`
   - **`feynobg`**：`models/FeyNoBg/model.safetensors`（独立 `eval-2026-10/venv/` 或通过 `FEYNOBG_PYTHON` 指定）
3. 也可直接连接已运行的服务：
   ```env
   MATTING_DIR=/your/path/to/matting
   # 或指定已启动服务地址
   MATTING_SERVICE_URL=http://127.0.0.1:3235
   FEYNOBG_SERVICE_URL=http://127.0.0.1:3236
   ```

---

## 环境变量速查

| 变量名 | 用途 |
| :--- | :--- |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 自定义 `ffmpeg` / `ffprobe` 可执行路径 |
| `REALESRGAN_DIR` | 指定 `realesrgan-ncnn-vulkan` 便携目录 |
| `MATTING_DIR` | 指定抠图服务与 `models/` 根目录 |
| `MATTING_SERVICE_URL` / `FEYNOBG_SERVICE_URL` | 连接已手动启动的抠图推理服务 |
| `HAT_SERVICE_URL` / `OSEDIFF_SERVICE_URL` / `ADCSR_SERVICE_URL` | 连接已手动启动的进阶超分服务 |

> 注：以上模型权重与 `ffmpeg` 均未打包在本仓库中，使用时请遵循各自上游开源许可。
