/**
 * 画布标题的取值口径：**列 `canvas_app_docs.title` 是唯一事实源**，`doc.title` 只是镜像。
 *
 * 为什么要在读取侧也钉一次（服务端已经会在每次落库时拉齐镜像）：
 * 2026-10-29 用户报「首页新建未命名 → 首页改名 → 进画布还是未命名画布」。根因不止一处：
 * ① 改名接口只写了列，没写 doc；② 编辑器读的是 `doc.title || row.title`（**doc 优先**），
 * 于是列上明明已经改了，画布顶栏还是旧名。生产库里因此攒下 7 行两处不一致。
 *
 * 现在反过来：列有值就用列；列是空的（老库/异常行）才退回 doc 里的名字。这样即使某条镜像
 * 还没被写回，界面显示的也是用户最后一次改的名字。
 */
export function resolveProjectTitle(columnTitle?: string | null, docTitle?: string | null): string {
    const column = typeof columnTitle === "string" ? columnTitle.trim() : "";
    if (column) return column;
    return typeof docTitle === "string" ? docTitle.trim() : "";
}
