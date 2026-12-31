export type AnnouncementItem = { id: string; title: string; body: string; createdBy: string; createdAt: string };
export type AnnouncementsPayload = { items: AnnouncementItem[]; unreadIds: string[] };
export async function fetchAnnouncements(): Promise<AnnouncementsPayload> { return { items: [], unreadIds: [] }; }
export async function markAnnouncementsRead(_ids?: string[]) { return { unreadIds: [] as string[] }; }
export async function publishAnnouncement(input: { title: string; body: string }) { return { announcement: { id: "", title: input.title, body: input.body, createdBy: "", createdAt: "" } }; }
export async function deleteAnnouncement(_id: string) { return { deleted: false }; }
