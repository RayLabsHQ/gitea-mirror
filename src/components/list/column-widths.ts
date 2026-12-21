/** Rough width of a button label in rem at text-sm. */
function labelWidthRem(label: string): number {
  let width = 0;
  for (const char of label) {
    const code = char.codePointAt(0) ?? 0;
    // CJK is about a full em wide; capitals and Cyrillic a bit wider than
    // Latin lower case.
    if (code >= 0x2e80) width += 0.9;
    else if (char !== char.toLowerCase()) width += 0.6;
    else width += code >= 0x400 && code < 0x530 ? 0.53 : 0.5;
  }
  return width;
}

/** One width for the header and every row: the longest action in the current language, with its icon and arrow button. */
export function actionsColumnWidth(labels: string[]): string {
  return `${(Math.max(...labels.map(labelWidthRem)) + 7.35).toFixed(2)}rem`;
}

/** Status badges may wrap between words, so the column only needs room for the longest word, in smaller text than a button's. */
export function statusColumnWidth(labels: string[]): string {
  const longestWord = Math.max(...labels.flatMap((label) => label.split(/\s+/)).map((word) => labelWidthRem(word) * 0.86));
  return `${(longestWord + 2.75).toFixed(2)}rem`;
}
