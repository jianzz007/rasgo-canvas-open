import type { AgentCanvasReference, AgentSkillReference } from "@/stores/use-agent-store";

export const agentInlineTokenClass = "mx-0.5 inline-flex h-6 max-w-full items-center gap-1.5 whitespace-nowrap rounded-[7px] border px-1.5 align-middle text-[12.5px] font-medium leading-none";
export const agentInlineTokenMediaClass = "size-4 shrink-0 rounded-[4px] object-cover";
export const agentInlineTokenIconClass = "size-3.5 shrink-0 opacity-65";

export type AgentInlineToken =
    | { type: "text"; value: string }
    | { type: "skill"; skill: AgentSkillReference }
    | { type: "reference"; reference: AgentCanvasReference };

export function agentSkillMarker(skill: Pick<AgentSkillReference, "name">) {
    return `$${skill.name}`;
}

export function agentReferenceMarker(reference: Pick<AgentCanvasReference, "label">) {
    return `@${reference.label}`;
}

export function parseAgentInlineTokens(
    text: string,
    references: AgentCanvasReference[],
    skill?: AgentSkillReference,
    extraSkills: AgentSkillReference[] = [],
): AgentInlineToken[] {
    const skillMarkers = new Map<string, AgentSkillReference>();
    if (skill) skillMarkers.set(agentSkillMarker(skill), skill);
    for (const item of extraSkills) {
        const marker = agentSkillMarker(item);
        if (!skillMarkers.has(marker)) skillMarkers.set(marker, item);
    }
    const markers = [
        ...Array.from(skillMarkers.entries()).map(([marker, item]) => ({
            marker,
            token: { type: "skill", skill: item } as AgentInlineToken,
        })),
        ...references.map((reference) => ({ marker: agentReferenceMarker(reference), token: { type: "reference", reference } as AgentInlineToken })),
    ].sort((a, b) => b.marker.length - a.marker.length);
    if (!markers.length) return [{ type: "text", value: text }];

    const tokens: AgentInlineToken[] = [];
    let cursor = 0;
    while (cursor < text.length) {
        let nextIndex = -1;
        let nextMarker: (typeof markers)[number] | undefined;
        markers.forEach((item) => {
            const index = text.indexOf(item.marker, cursor);
            if (index >= 0 && (nextIndex < 0 || index < nextIndex)) {
                nextIndex = index;
                nextMarker = item;
            }
        });
        if (!nextMarker || nextIndex < 0) {
            tokens.push({ type: "text", value: text.slice(cursor) });
            break;
        }
        if (nextIndex > cursor) tokens.push({ type: "text", value: text.slice(cursor, nextIndex) });
        tokens.push(nextMarker.token);
        cursor = nextIndex + nextMarker.marker.length;
    }
    return tokens.length ? tokens : [{ type: "text", value: "" }];
}
