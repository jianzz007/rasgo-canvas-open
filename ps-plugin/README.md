# Rasgo Canvas Photoshop Plugin (UXP · v0.3.22)

在 **Adobe Photoshop（23.0+）** 内直接调用 Rasgo Canvas 能力：支持 **文生图、图生图、扩图、超分、抠图**，自动识别当前图层尺寸，**按模型动态匹配可选分辨率（含 `nano-banana-3` / `nano3` 8K 输出，最高 7680×4320）**，支持 16 倍数对齐、常用宽高比与批量生成。

## 目录内容

- `manifest.json` / `manifest.prod.json`：UXP manifest v4（默认放行 `localhost:3230/3240/3250`、`127.0.0.1:3230`、`https://rasgoai.top`）
- `index.html` / `main.js`：插件面板 UI 与调用逻辑
- `install-plugin.cmd` / `install-plugin.ps1`：Windows 一键安装脚本
- `install-plugin.command` / `install-plugin.sh`：macOS 一键安装脚本

## 安装方式

### 方式一：一键安装脚本
- **Windows**：双击 `install-plugin.cmd`
- **macOS**：终端赋予执行权限后运行 `./install-plugin.command`

### 方式二：Adobe UXP Developer Tool
1. 安装并打开 **Adobe UXP Developer Tools**；
2. 点击 **Add Plugin**，选择本目录的 `manifest.json`；
3. 点击 **Load**，在 Photoshop 菜单 **插件 → Rasgo 生图** 打开面板。

## 连接配置

1. 打开面板右上角 **设置**；
2. 填入服务地址（本地运行填 `http://localhost:3230` 或实际端口；使用官方云端填 `https://rasgoai.top`）；
3. 填入你的 **API Token**（在主应用左下角账号菜单 → **PS插件** 中生成）；
4. 点击 **测试连接**，看到可用模型数量即可直接生成。

> 说明：如使用其他自建域名，请同步将该域名加入 `manifest.json` 的 `requiredPermissions.network.domains` 后重新加载插件。
