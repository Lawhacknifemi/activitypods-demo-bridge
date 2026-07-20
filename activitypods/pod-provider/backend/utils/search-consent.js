const AS_PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const SEARCHABLE_BY_IRI = "http://fedibird.com/ns#searchableBy";

const AS_PUBLIC_ALIASES = new Set([AS_PUBLIC, "as:Public", "Public"]);
const SEARCHABLE_BY_KEYS = ["searchableBy", SEARCHABLE_BY_IRI];

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function toArray(value) {
  return Array.isArray(value) ? value : value != null ? [value] : [];
}

function normalizeIri(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return AS_PUBLIC_ALIASES.has(trimmed) ? AS_PUBLIC : trimmed;
}

function extractUriFromNode(value) {
  const direct = normalizeIri(value);
  if (direct) return direct;
  const record = asRecord(value);
  if (!record) return null;
  return normalizeIri(record["id"] ?? record["@id"] ?? record["href"]);
}

function unique(values) {
  return Array.from(new Set(values));
}

function resolveSearchableBy(rawValue) {
  if (rawValue == null || (Array.isArray(rawValue) && rawValue.length === 0)) {
    return [];
  }
  return unique(
    toArray(rawValue)
      .map((entry) => extractUriFromNode(entry))
      .filter((entry) => typeof entry === "string")
  );
}

function getSearchableBy(object) {
  const record = asRecord(object);
  if (!record) return [];
  for (const key of SEARCHABLE_BY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      return resolveSearchableBy(record[key]);
    }
  }
  return [];
}

function isPublicAddressed(object) {
  const record = asRecord(object);
  if (!record) return false;
  return ["to", "cc"].some((field) =>
    toArray(record[field])
      .map((entry) => extractUriFromNode(entry))
      .some((entry) => entry === AS_PUBLIC)
  );
}

function isSearchableBy(object, target) {
  const searchableBy = getSearchableBy(object);
  if (searchableBy.length > 0) {
    return searchableBy.includes(target);
  }
  // Fallback to audience-based check when no explicit consent is set
  if (target === AS_PUBLIC) {
    return isPublicAddressed(object);
  }
  return false;
}

module.exports = {
  AS_PUBLIC,
  getSearchableBy,
  isSearchableBy,
};
