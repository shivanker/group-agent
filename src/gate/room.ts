/** Where to cut a text so that it takes at most this much room as JSON, which escapes some of it. */
export function fitting(text: string, room: number): number {
  const size = (end: number) => JSON.stringify(text.slice(0, end)).length;
  let end = text.length;
  while (end > 0 && size(end) > room) end = Math.floor((end * room) / size(end));
  return Math.max(end, 0);
}
