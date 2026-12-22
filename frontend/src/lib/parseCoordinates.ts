/**
 * Reads a position pasted as "latitude, longitude" — what Google Maps and
 * most map apps copy when you right-click or long-press a spot. Null when
 * the text isn't two numbers in range.
 */
export function parseCoordinates(
  text: string,
): { latitude: number; longitude: number } | null {
  const parts = text
    .trim()
    .replace(/[()]/g, "")
    .split(/[\s,;]+/)
    .filter((part) => part !== "");
  if (parts.length !== 2) return null;
  const [latitude, longitude] = parts.map(Number);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90) return null;
  if (longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}
