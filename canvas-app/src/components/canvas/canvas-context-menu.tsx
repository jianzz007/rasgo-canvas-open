import { useEffect } from "react";
import type { ReactNode } from "react";
import { Bot, Boxes, FileStack, Film, Plus, Trash2, Ungroup, Unlink } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ContextMenuState } from "@/types/canvas";

export function CanvasNodeContextMenu({ menu, onClose, onDuplicate, onDelete, onDisconnect, canDisconnect = false, onGroup, canGroup = false, onUngroup, canUngroup = false, onSaveTemplate, canSaveTemplate = false, onShortFilm, canShortFilm = false, onSendToAgent }: { menu: ContextMenuState; onClose: () => void; onDuplicate: () => void; onDelete: () => void; onDisconnect?: () => void; canDisconnect?: boolean; onGroup?: () => void; canGroup?: boolean; onUngroup?: () => void; canUngroup?: boolean; onSaveTemplate?: () => void; canSaveTemplate?: boolean; onShortFilm?: () => void; canShortFilm?: boolean; onSendToAgent?: () => void }) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    useEffect(() => {
        const close = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest(".ant-popover")) return;
            onClose();
        };
        window.addEventListener("pointerdown", close);
        return () => window.removeEventListener("pointerdown", close);
    }, [onClose]);

    return (
        <div
            className="fixed z-[80] min-w-44 overflow-hidden rounded-[10px] bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
            style={{ left: menu.x, top: menu.y }}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {menu.type === "node" && onSendToAgent ? <MenuButton icon={<Bot className="size-4" />} label={t("agent.composer.mentions.selectResource")} onClick={onSendToAgent} /> : null}
            {menu.type === "node" ? <MenuButton icon={<Plus className="size-4" />} label={t("canvas.controls.duplicate")} onClick={onDuplicate} /> : null}
            {/* 多选（≥2 个节点）时提供「编组」；选中空组时提供「取消编组」；无连线时隐藏「断开节点」（用户约定） */}
            {menu.type === "node" && onGroup && canGroup ? <MenuButton icon={<Boxes className="size-4" />} label={`${t("canvas.controls.group")}（${t("canvas.controls.groupShortcut")}）`} onClick={onGroup} /> : null}
            {menu.type === "node" && onUngroup && canUngroup ? <MenuButton icon={<Ungroup className="size-4" />} label={t("canvas.controls.ungroup")} onClick={onUngroup} /> : null}
            {menu.type === "node" && onDisconnect && canDisconnect ? <MenuButton icon={<Unlink className="size-4" />} label={t("canvas.controls.disconnect")} onClick={onDisconnect} /> : null}
            {menu.type === "node" && onSaveTemplate && canSaveTemplate ? <MenuButton icon={<FileStack className="size-4" />} label={t("canvas.workflowTemplates.saveFromSelection")} onClick={onSaveTemplate} /> : null}
            {/* 多选 ≥2 张图片时：合成短片（最小视频闭环入口；与底部多选工具栏同一动作） */}
            {menu.type === "node" && onShortFilm && canShortFilm ? <MenuButton icon={<Film className="size-4" />} label="合成短片" onClick={onShortFilm} /> : null}
            <MenuButton icon={<Trash2 className="size-4" />} label={t("canvas.controls.delete")} onClick={onDelete} danger />
        </div>
    );
}

function MenuButton({ icon, label, onClick, danger = false, disabled = false }: { icon: ReactNode; label: string; onClick?: () => void; danger?: boolean; disabled?: boolean }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <button
            type="button"
            className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: danger ? "#f87171" : theme.node.text, opacity: disabled ? 0.4 : 1, cursor: disabled ? "default" : "pointer" }}
            disabled={disabled}
            onClick={disabled ? undefined : onClick}
        >
            {icon}
            <span>{label}</span>
        </button>
    );
}
