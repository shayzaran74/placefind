const TR_CLASSES = ['iıİI', 'sşSŞ', 'gğGĞ', 'cçCÇ', 'oöOÖ', 'uüUÜ', 'aâAÂ'];

/**
 * Turkish-tolerant pattern source. A plain /i regex does not equate "i" with
 * "İ" or "ı", so searching "istanbul" or "kadikoy" would miss every row.
 */
export function turkishPattern(text: string): string {
  return Array.from(text.normalize('NFC').trim())
    .map((char) => {
      const group = TR_CLASSES.find((chars) => chars.includes(char));
      if (group) return `[${group}]`;
      return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
}
