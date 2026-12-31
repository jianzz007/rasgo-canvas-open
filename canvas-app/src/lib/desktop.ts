export type DesktopApi = {
    isDesktop?: boolean;
    platform?: string;
    getAppInfo?: () => Promise<Record<string, unknown>>;
    openDataDir?: () => Promise<unknown>;
    chooseDataDir?: () => Promise<{ ok?: boolean; changed?: boolean; dataDir?: string; requiresRestart?: boolean }>;
    checkForUpdates?: () => Promise<{ ok?: boolean; status?: string; message?: string; version?: string | null }>;
    installUpdate?: () => Promise<{ ok?: boolean; status?: string; message?: string }>;
    setTheme?: (theme: "light" | "dark") => Promise<{ ok?: boolean; theme?: string }>;
};

export function getDesktopApi(): DesktopApi | null {
    if (typeof window === "undefined") return null;
    const api = (window as unknown as { rasgoDesktop?: DesktopApi }).rasgoDesktop;
    return api?.isDesktop ? api : null;
}

export function isDesktopMode(): boolean {
    return Boolean(getDesktopApi());
}

export type DesktopSyncConflict = {
    id: string;
    title: string;
    localUpdatedAt: number;
    remoteUpdatedAt: number;
    remoteVersion: number;
    reason: string;
};

export type DesktopSyncResult = {
    ok: boolean;
    offline?: boolean;
    error?: string;
    conflicts?: DesktopSyncConflict[];
    summary?: {
        canvasesPushed: number;
        canvasesPulled: number;
        canvasesUnchanged: number;
        conflicts: number;
        blobsPushed: number;
        blobsPulled: number;
        blobErrors: number;
    };
};

export async function runDesktopSync(): Promise<DesktopSyncResult> {
    const res = await fetch("/api/desktop/sync/run", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
    });
    const data = (await res.json().catch(() => ({}))) as DesktopSyncResult;
    return data;
}
