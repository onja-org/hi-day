/** "-18.91000, 47.52500" — five decimals is about a metre, as precise as a
 * phone's fix ever is. */
export function formatCoordinates(position: {
  latitude: number;
  longitude: number;
}): string {
  return `${position.latitude.toFixed(5)}, ${position.longitude.toFixed(5)}`;
}
