export interface Part { text: string; changed: boolean }

// Match unchanged lines, including their original terminators. Limit the LCS table
// and the number of rendered spans for adversarial or unusually long documents.
export function differences(left: string, right: string): [Part[], Part[]] {
  const lines = (source: string) => source.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? [];
  const a = lines(left);
  const b = lines(right);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const sameA = new Set<number>(), sameB = new Set<number>();
  const height = endA - start, width = endB - start;
  if (height && width && height * width <= 250_000) {
    const counts = new Uint16Array((height + 1) * (width + 1));
    const index = (i: number, j: number) => i * (width + 1) + j;
    for (let i = height - 1; i >= 0; i--) for (let j = width - 1; j >= 0; j--)
      counts[index(i, j)] = a[start + i] === b[start + j] ? 1 + counts[index(i + 1, j + 1)]! :
        Math.max(counts[index(i + 1, j)]!, counts[index(i, j + 1)]!);
    let i = 0, j = 0;
    while (i < height && j < width) {
      if (a[start + i] === b[start + j]) {
        sameA.add(start + i++);
        sameB.add(start + j++);
      } else if (counts[index(i + 1, j)]! >= counts[index(i, j + 1)]!) i++;
      else j++;
    }
  }
  const group = (rows: string[], matches: Set<number>, end: number) => {
    const parts: Part[] = [];
    rows.forEach((text, i) => {
      const changed = i >= start && i < end && !matches.has(i);
      const previous = parts.at(-1);
      if (previous?.changed === changed) previous.text += text;
      else parts.push({ text, changed });
    });
    return parts;
  };
  return [group(a, sameA, endA), group(b, sameB, endB)];
}
