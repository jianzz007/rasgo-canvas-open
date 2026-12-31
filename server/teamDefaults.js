'use strict'
// Open Edition shim: team defaults publishing is not needed in single-user local mode.
const FILE = ''
const PREFERENCE_KEYS = []
function defaultTeamPreferences() { return {} }
function readTeamDefaults() { return {} }
function writeTeamDefaults() { return { ok: true } }
function sanitizePreferences(prefs) { return prefs && typeof prefs === 'object' ? prefs : {} }
function projectPreferencesForUser() { return {} }

module.exports = {
  FILE,
  PREFERENCE_KEYS,
  defaultTeamPreferences,
  readTeamDefaults,
  writeTeamDefaults,
  sanitizePreferences,
  projectPreferencesForUser,
}
