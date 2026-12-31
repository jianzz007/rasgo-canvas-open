/**
 * 浏览器本地存储的「用户作用域」状态。
 *
 * 单独放一个不依赖任何 store 的小模块，避免 `user-scoped-storage` 与
 * `web-agent-runtime` / stores 之间形成循环 import。
 */

/** 未登录时用的命名空间。 */
export const ANONYMOUS_SCOPE = "anon";

let currentScope = ANONYMOUS_SCOPE;

export function currentStorageScope() {
    return currentScope;
}

export function setStorageScope(scope: string | null | undefined) {
    currentScope = scope ? String(scope) : ANONYMOUS_SCOPE;
    return currentScope;
}

/**
 * 当前用户作用域下的存储键。匿名态不加后缀 ——
 * 登录页与未登录状态读不到任何用户数据。
 */
export function scopedKey(base: string, scope: string = currentScope) {
    return scope === ANONYMOUS_SCOPE ? base : `${base}::${scope}`;
}
