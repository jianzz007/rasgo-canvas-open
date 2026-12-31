import { CONFIG_STORE_KEY, useConfigStore } from "@/stores/use-config-store";
import { ASSET_STORE_KEY, useAssetStore } from "@/stores/use-asset-store";
import { ANONYMOUS_SCOPE, scopedKey, setStorageScope } from "@/lib/storage-scope";
import { notifyQuickToolsChange } from "@/components/canvas/canvas-image-toolbar-tools";

/**
 * 按用户隔离浏览器本地存储。
 *
 * `ai_config_store` / `asset_store` / `agent-web-threads` 原本都是**浏览器级**的，
 * 同一台机器换账号登录会看到上一个人的内容 —— 其中配置里存着**明文 API Key**，
 * 串号既让人困惑也是泄漏。这里给键名加用户后缀，并在登录/登出时切换命名空间 + 重新水合。
 *
 * 不隔离的：主题、面板宽度、语言、Agent 桥地址 —— 那些本来就该跟着这台机器走。
 */

/** 记录「旧的无后缀数据已认领给谁」，保证只迁移一次。 */
const SCOPE_MARKER_KEY = "infinite-canvas:storage_scope_owner";

/**
 * 一次性认领：升级前存的无后缀数据属于「升级后第一个登录的人」。
 * 只在目标作用域还没有数据时复制过去，并用 marker 记录 —— 不做的话换账号会把数据搬来搬去。
 */
function adoptLegacyData(scope: string) {
    if (typeof window === "undefined" || scope === ANONYMOUS_SCOPE) return;
    try {
        if (window.localStorage.getItem(SCOPE_MARKER_KEY)) return;
        for (const base of [CONFIG_STORE_KEY, ASSET_STORE_KEY]) {
            const legacy = window.localStorage.getItem(base);
            if (legacy && !window.localStorage.getItem(scopedKey(base, scope))) {
                window.localStorage.setItem(scopedKey(base, scope), legacy);
            }
        }
        window.localStorage.setItem(SCOPE_MARKER_KEY, scope);
    } catch {
        /* localStorage 不可用（隐私模式）时忽略；本次照常使用内存态 */
    }
}

/**
 * 切换用户作用域并重新水合各 store。传 null/undefined 表示登出。
 * 旧作用域的数据保留在原 key 下（不删），换回该用户还能看到。
 */
export async function applyUserStorageScope(userId: string | null | undefined) {
    const next = userId ? String(userId) : ANONYMOUS_SCOPE;
    setStorageScope(next);
    adoptLegacyData(next);
    notifyQuickToolsChange("sync");

    // zustand persist 换 key 后必须手动 rehydrate，否则内存里还是上一个用户的数据。
    useConfigStore.persist.setOptions({ name: scopedKey(CONFIG_STORE_KEY) });
    await useConfigStore.persist.rehydrate();

    useAssetStore.persist.setOptions({ name: scopedKey(ASSET_STORE_KEY) });
    await useAssetStore.persist.rehydrate();
}

