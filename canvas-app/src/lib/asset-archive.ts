import { saveAs } from "file-saver";

import { mapWithConcurrency } from "@/lib/async-pool";
import { createZip } from "@/lib/zip";
import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import type { Asset } from "@/stores/use-asset-store";

/**
 * 资产「打包下载」（2026-11-15，画布侧栏与资产页共用）。
 *
 * 产出的是**能直接拿走**的原文件：图片/视频按资产标题命名，文本落成 .txt。
 * 与 `pages/assets/asset-transfer.ts` 的 `exportAssets` 分工不同 —— 那个是「可再导入」的
 * 资产包（带 assets.json 清单），这里是纯交付物，不带清单。
 */

export type AssetArchiveResult = { packed: number; failed: number };

/** 取字节的并发数：与批量上传同取 3，别把同一 host 的连接池占满（画布缩略图/心跳还要用）。 */
const ARCHIVE_CONCURRENCY = 3;

export async function downloadAssetsZip(assets: Asset[], groupName: string): Promise<AssetArchiveResult> {
    if (!assets.length) return { packed: 0, failed: 0 };

    // 先并发取字节，**再按原顺序命名** —— 命名里有重名递增，必须顺序确定，
    // 否则同一分组每次导出的文件名会飘（并发完成的先后不稳定）。
    const blobs = await mapWithConcurrency(assets, ARCHIVE_CONCURRENCY, async (asset) => {
        try {
            return await readAssetBlob(asset);
        } catch (error) {
            console.error(error);
            return null;
        }
    });

    const used = new Set<string>();
    const files: { name: string; data: BlobPart }[] = [];
    let failed = 0;
    blobs.forEach((blob, index) => {
        if (!blob) {
            failed += 1;
            return;
        }
        const asset = assets[index];
        const mimeType = blob.type || (asset.kind === "text" ? "text/plain" : asset.data.mimeType);
        files.push({ name: uniqueFileName(used, assetFileName(asset, index), fileExtension(mimeType)), data: blob });
    });

    // 一个都没取到时不要产生一个空 zip（用户会以为「下了个空包」是 bug）。
    if (!files.length) return { packed: 0, failed };

    const zip = await createZip(files);
    saveAs(zip, `${safeFileName(groupName) || "assets"}.zip`);
    return { packed: files.length, failed };
}

async function readAssetBlob(asset: Asset): Promise<Blob | null> {
    if (asset.kind === "text") return new Blob([asset.data.content], { type: "text/plain;charset=utf-8" });

    if (asset.data.storageKey) {
        return asset.kind === "image" ? getImageBlob(asset.data.storageKey) : getMediaBlob(asset.data.storageKey);
    }

    // 没有 storageKey 的存量数据（纯 data URL / 远端 URL）。注意：资产同步只留 storageKey，
    // 这里的 URL 是入口处还原出来的，可能为空串 —— 空串交给 fetch 会拿回当前页面的 HTML。
    const url = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
    if (!url) return null;
    try {
        const response = await fetch(url);
        return response.ok ? await response.blob() : null;
    } catch {
        return null;
    }
}

/** 用资产标题当文件名；标题缺失时退回「类型 + 序号」，保证 zip 里每一项都能认出来源。 */
function assetFileName(asset: Asset, index: number) {
    return safeFileName(asset.title) || `asset-${asset.kind}-${index + 1}`;
}

/**
 * 重名递增（`name-1.png`）。按小写判重：Windows 文件系统不区分大小写，
 * `A.png` 与 `a.png` 落在同一目录里是同一个文件。
 */
function uniqueFileName(used: Set<string>, rawBase: string, rawExt: string) {
    const ext = rawExt.toLowerCase();
    // 上传类资产的标题自带扩展名（`IMG_001.jpg`），别拼成 `IMG_001.jpg.jpg`。
    const base = rawBase.toLowerCase().endsWith(`.${ext}`) ? rawBase.slice(0, -(ext.length + 1)) : rawBase;
    let name = `${base}.${rawExt}`;
    for (let i = 1; used.has(name.toLowerCase()); i += 1) name = `${base}-${i}.${rawExt}`;
    used.add(name.toLowerCase());
    return name;
}

function fileExtension(mimeType: string) {
    const type = mimeType.toLowerCase();
    if (type.includes("png")) return "png";
    if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
    if (type.includes("webp")) return "webp";
    if (type.includes("gif")) return "gif";
    if (type.includes("svg")) return "svg";
    if (type.includes("quicktime")) return "mov";
    if (type.includes("webm")) return "webm";
    if (type.includes("mp4")) return "mp4";
    if (type.includes("mpeg") || type.includes("mp3")) return "mp3";
    if (type.includes("wav")) return "wav";
    if (type.includes("ogg")) return "ogg";
    if (type.startsWith("text/")) return "txt";
    return "bin";
}

function safeFileName(value: string) {
    return value
        .replace(/[\\/:*?"<>|]/g, "_")
        .replace(/[. ]+$/, "")
        .trim();
}
