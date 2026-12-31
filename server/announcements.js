'use strict'
// Open Edition shim: no commercial broadcast announcements locally.
const SEED_ANNOUNCEMENTS = []
function listAnnouncements() { return [] }
function listUnreadIds() { return [] }
function markRead() { return { ok: true } }
function addAnnouncement() { throw Object.assign(new Error('Not available in open edition'), { status: 404 }) }
function deleteAnnouncement() { throw Object.assign(new Error('Not available in open edition'), { status: 404 }) }

module.exports = {
  SEED_ANNOUNCEMENTS,
  listAnnouncements,
  listUnreadIds,
  markRead,
  addAnnouncement,
  deleteAnnouncement,
}
