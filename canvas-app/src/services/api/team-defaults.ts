import type { AiConfig } from "@/stores/use-config-store";
export type TeamPreferences = Partial<Pick<AiConfig, "imageModel" | "videoModel" | "textModel" | "audioModel" | "systemPrompt" | "canvasImageCount" | "count" | "quality" | "resolution" | "size" | "background" | "comfyAvoidPrompt" | "reasoningEffort" | "hiddenGatewayModels" | "bridgeModeEnabled">>;
export type TeamDefaults = { preferences: TeamPreferences; updatedAt: string; updatedBy: string };
export type PublishResult = { record: TeamDefaults; skippedModels: string[]; switchedModels: string[] };
export function pickTeamPreferences(_obj: AiConfig): { preferences: TeamPreferences; skippedModels: string[]; switchedModels: string[] } { return { preferences: {}, skippedModels: [], switchedModels: [] }; }
export async function fetchTeamDefaults(): Promise<TeamDefaults | null> { return null; }
export async function saveTeamDefaults(preferences: TeamPreferences): Promise<TeamDefaults> { return { preferences, updatedAt: "", updatedBy: "" }; }
export async function clearTeamDefaults() {}
