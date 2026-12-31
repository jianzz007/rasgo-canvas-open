import { create } from "zustand";

type PluginManagerStore = {
    open: boolean;
    setOpen: (open: boolean) => void;
};

/** 插件管理器弹窗的全局开关：顶栏与画布项目页共用。 */
export const usePluginManagerStore = create<PluginManagerStore>((set) => ({
    open: false,
    setOpen: (open) => set({ open }),
}));
