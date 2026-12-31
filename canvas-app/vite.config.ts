import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { parseChangelog } from "./src/lib/release";

const webDir = dirname(fileURLToPath(import.meta.url));
const localVersion = readFileSync(resolve(webDir, "../VERSION"), "utf8").trim() || "dev";
const localChangelog = readFileSync(resolve(webDir, "../CHANGELOG.md"), "utf8");

// Expose /plugins/index.json with local plugin files from public/plugins.
// The frontend can discover and list them when enabled; development reads the directory live, while builds emit a static registry.
function localPluginsManifest(): Plugin {
    const pluginsDir = resolve(webDir, "public/plugins");
    const listLocalPlugins = () => {
        try {
            return readdirSync(pluginsDir)
                .filter((file) => file.endsWith(".js"))
                .sort()
                .map((file) => `/plugins/${file}`);
        } catch {
            return [];
        }
    };
    return {
        name: "local-plugins-manifest",
        configureServer(server) {
            server.middlewares.use("/plugins/index.json", (_req, res) => {
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(listLocalPlugins()));
            });
        },
        generateBundle() {
            this.emitFile({ type: "asset", fileName: "plugins/index.json", source: JSON.stringify(listLocalPlugins()) });
        },
    };
}

// Pre-compress hashed static assets at build time so the server serves .br/.gz with zero runtime CPU.
function precompressStaticAssets(): Plugin {
    const exts = /\.(js|mjs|css|svg|json)$/i;
    return {
        name: "precompress-static-assets",
        apply: "build",
        writeBundle(options, bundle) {
            const outDir = options.dir || resolve(webDir, "dist");
            for (const fileName of Object.keys(bundle)) {
                if (!fileName.startsWith("assets/") || !exts.test(fileName)) continue;
                const fullPath = resolve(outDir, fileName);
                try {
                    const raw = readFileSync(fullPath);
                    if (raw.byteLength < 1024) continue;
                    const br = brotliCompressSync(raw, {
                        params: {
                            [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
                            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
                        },
                    });
                    if (br.byteLength < raw.byteLength) writeFileSync(`${fullPath}.br`, br);
                    const gz = gzipSync(raw, { level: 9 });
                    if (gz.byteLength < raw.byteLength) writeFileSync(`${fullPath}.gz`, gz);
                } catch {
                    // Best-effort: runtime falls back to uncompressed or dynamic compression.
                }
            }
        },
    };
}

export default defineConfig({
    // 单工程部署到根路径：/ 是 Dashboard（RASGO 首页），/canvas/:id 是画布。
    base: process.env.VITE_BASE || "/",
    plugins: [react(), localPluginsManifest(), precompressStaticAssets()],
    // 生产构建默认**不**带 sourcemap：产物挂在公网（cloudflared 隧道）上，
    // .map 是完整前端源码（实测 14MB，含 src/ 全路径），任何人都能下载。
    // 本地调试想定位崩溃时显式开一次：`VITE_SOURCEMAP=1 npm run build`。
    build: {
        sourcemap: process.env.VITE_SOURCEMAP === "1",
        rollupOptions: {
            output: {
                // 将稳定第三方依赖按家族拆为独立长期缓存 chunk（配合 /assets/ 1 年 immutable 缓存），
                // 避免日常改一行代码发版就让隧道用户重下整份 3.7MB 入口包。
                manualChunks(id) {
                    const normalized = id.replace(/\\/g, "/");
                    // 将 Vite 预加载 helper 与基础样式工具锁定在首屏基础包中，防止 Rollup 将其归入
                    // vendor-markdown 等懒加载 chunk，导致主入口被迫静态 import 549KB 的 markdown 全家桶。
                    if (normalized.includes("vite/preload-helper") || normalized.includes("commonjsHelpers")) {
                        return "vendor-react";
                    }
                    // lazy-streamdown 必须单独成 chunk：它是 streamdown 的按需入口，
                    // 一旦 Rollup 把任何业务共享模块（canvas-clipboard / thumbnail-url / inline-tokens）
                    // 合并进来，首屏用到那些模块的组件就会静态 import 它，连带拉 vendor-markdown 533KB
                    // （2026-12-06 连续踩两次）。这里把它钉死，让它是纯粹的按需边界。
                    if (/\/src\/components\/agent\/lazy-streamdown\.tsx?$/.test(normalized)) {
                        return "streamdown-entry";
                    }
                    if (/\/src\/components\/agent\/agent-chat-inline-tokens\.tsx?$/.test(normalized)) {
                        return "agent-shared";
                    }
                    if (/\/src\/lib\/canvas\/thumbnail-url\.ts$/.test(normalized)) {
                        return "canvas-shared";
                    }
                    if (/\/src\/lib\/canvas\/canvas-clipboard\.ts$/.test(normalized)) {
                        return "canvas-shared";
                    }
                    if (!normalized.includes("node_modules")) return;
                    if (/\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|zustand|i18next|react-i18next|tailwind-merge|clsx|class-variance-authority|nanoid|axios)\//.test(normalized)) {
                        return "vendor-react";
                    }
                    if (/\/node_modules\/(antd|@ant-design\/|rc-|@rc-component\/|@ctrl\/tinycolor|dayjs|async-validator)\//.test(normalized)) {
                        return "vendor-antd";
                    }
                    if (/\/node_modules\/(@codemirror\/|@uiw\/|@lezer\/)/.test(normalized)) {
                        return "vendor-codemirror";
                    }
                    if (/\/node_modules\/(dompurify|style-to-object|style-to-js)\//.test(normalized)) {
                        return "vendor-sanitize";
                    }
                    if (/\/node_modules\/(streamdown|shiki|@shikijs\/|mermaid|katex|rehype|remark|unified|mdast|hast|micromark)/.test(normalized)) {
                        return "vendor-markdown";
                    }
                    if (/\/node_modules\/lucide-react\//.test(normalized)) {
                        return "vendor-icons";
                    }
                    if (/\/node_modules\/three\//.test(normalized)) {
                        return "vendor-three";
                    }
                    if (/\/node_modules\/(gsap|motion|framer-motion)\//.test(normalized)) {
                        return "vendor-motion";
                    }
                },
            },
        },
    },
    // 本地开发把 /api/* 转发给本项目的 Express server（默认 3230）。
    server: {
        proxy: {
            "/api": {
                target: process.env.API_BASE_URL || "http://127.0.0.1:3230",
                changeOrigin: true,
            },
        },
    },
    resolve: {
        alias: {
            "@": resolve(webDir, "src"),
        },
    },
    define: {
        __APP_VERSION__: JSON.stringify(localVersion),
        __APP_RELEASES__: JSON.stringify(parseChangelog(localChangelog)),
        // 构建时间戳：排查「改了没生效/缓存」时在 Console 一眼确认前端版本（[无限画布] 构建 …）
        __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
});
