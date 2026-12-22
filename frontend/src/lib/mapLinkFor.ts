/** A link that opens a position on OpenStreetMap, which needs no account
 * or API key. */
export function mapLinkFor(position: {
  latitude: number;
  longitude: number;
}): string {
  const { latitude, longitude } = position;
  return `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=17/${latitude}/${longitude}`;
}
