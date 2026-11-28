/**
 * Shared CommunityDragon version helpers for augment data.
 *
 * CDragon versions look like "15.23.1". Compare every numeric component so
 * hotfixes and mid-patch data changes are detected, not just the major.minor
 * patch label.
 */

function numericParts(version) {
  return (String(version || '').match(/\d+/g) || []).map(Number);
}

function versionKey(version) {
  return numericParts(version);
}

function patchLabel(version) {
  const parts = numericParts(version).slice(0, 2);
  return parts.length ? parts.join('.') : 'latest';
}

function isNewerVersion(candidate, current) {
  const live = versionKey(candidate);
  const cached = versionKey(current);
  if (!live.length) return false;
  // A cache with no parseable version (for example "latest") cannot be
  // compared; treat the live version as an update so it gets replaced.
  if (!cached.length) return true;

  const length = Math.max(live.length, cached.length);
  for (let index = 0; index < length; index += 1) {
    const a = live[index] || 0;
    const b = cached[index] || 0;
    if (a !== b) return a > b;
  }
  return false;
}

module.exports = {
  numericParts,
  versionKey,
  patchLabel,
  isNewerVersion,
};
