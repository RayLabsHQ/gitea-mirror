/**
 * The search on the Repositories and Organizations pages, and for the names in
 * the Activity Log. It forgives word order, separators, accents, typing errors
 * and abbreviations, but only as far as needed: Select all and Mirror new act
 * on what it lists, so a name that only resembles the search shows up only
 * when none contains it.
 */

export interface FuzzySearchResult<T> {
  rows: T[];
  /** Nothing contains the search, so these are the ones closest to it. */
  similar: boolean;
}

interface Haystack {
  /** The whole name, owner included, in lower case. */
  text: string;
  /** The same without separators: "api-gateway" is found by "apigateway". */
  joined: string;
  /** The name's words, for abbreviations. */
  nameWords: string[];
}

const SEPARATORS = /[^\p{L}\p{N}]+/gu;

function plain(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

function haystackOf(fullName: string): Haystack {
  // Split before lower case, so homeAssistant is two words.
  const name = fullName.slice(fullName.lastIndexOf("/") + 1).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  const text = plain(fullName);
  return {
    text,
    joined: text.replace(SEPARATORS, ""),
    nameWords: plain(name).split(SEPARATORS).filter(Boolean),
  };
}

function contains(word: string, { text, joined }: Haystack): boolean {
  if (text.includes(word)) return true;
  const letters = word.replace(SEPARATORS, "");
  return letters !== "" && joined.includes(letters);
}

/** How many typing errors a word may have: none in short ones, where one makes another word. */
function allowedErrors(word: string): number {
  return word.length < 4 ? 0 : word.length < 8 ? 1 : 2;
}

/**
 * Whether some part of `text` is `word` with at most `limit` letters wrong,
 * missing, extra or swapped with the next one.
 */
function containsWithErrors(word: string, text: string, limit: number): boolean {
  if (limit === 0 || word.length > text.length + limit) return false;
  // Edit distance, a row per letter of the word. The first row is zero
  // everywhere, so the match may start anywhere in the text.
  let before: number[] = [];
  let previous = new Array<number>(text.length + 1).fill(0);
  for (let i = 1; i <= word.length; i++) {
    const current = [i];
    for (let j = 1; j <= text.length; j++) {
      let cost = Math.min(
        previous[j - 1] + (word[i - 1] === text[j - 1] ? 0 : 1),
        previous[j] + 1,
        current[j - 1] + 1
      );
      if (i > 1 && j > 1 && word[i - 1] === text[j - 2] && word[i - 2] === text[j - 1]) {
        cost = Math.min(cost, before[j - 2] + 1);
      }
      current.push(cost);
    }
    before = previous;
    previous = current;
  }
  return previous.some((errors) => errors <= limit);
}

/** Whether `letters` are beginnings of the words in order, like "hinfra" for homelab-infra. */
function abbreviates(letters: string, words: string[]): boolean {
  // How many of the letters the words so far can account for. Remembering that
  // instead of trying every split keeps names like a-a-a-a-a cheap.
  const reached = new Array<boolean>(letters.length + 1).fill(false);
  reached[0] = true;
  for (const word of words) {
    // From the end, so a word is not used twice.
    for (let start = letters.length - 1; start >= 0; start--) {
      if (!reached[start]) continue;
      for (let length = 1; length <= word.length && letters[start + length - 1] === word[length - 1]; length++) {
        reached[start + length] = true;
      }
    }
  }
  return reached[letters.length];
}

function resembles(word: string, haystack: Haystack): boolean {
  if (contains(word, haystack)) return true;
  const letters = word.replace(SEPARATORS, "");
  return (
    containsWithErrors(letters, haystack.joined, allowedErrors(letters)) ||
    (letters.length > 1 && letters.length <= haystack.joined.length && abbreviates(letters, haystack.nameWords))
  );
}

/** An item's name, or all of them when it goes by more than one. */
type NameOf<T> = (item: T) => string | string[];

/** Finds the items whose name has every one of these words or, with `similar`, comes close to it. */
export function nameFinder<T>(items: T[], nameOf: NameOf<T>): (words: string[], similar: boolean) => T[] {
  const haystacks = items.map((item) => [nameOf(item)].flat().map(haystackOf));
  return (words, similar) => {
    const matches = similar ? resembles : contains;
    const wanted = words.map(plain);
    return items.filter((_, index) => wanted.every((word) => haystacks[index].some((name) => matches(word, name))));
  };
}

/** The items whose name has every word of the search, or else those that come close. */
export function fuzzySearch<T>(items: T[], search: string | undefined, nameOf: NameOf<T>): FuzzySearchResult<T> {
  const words = (search ?? "").split(/\s+/).filter((word) => word.replace(SEPARATORS, "") !== "");
  if (words.length === 0) return { rows: items, similar: false };
  const find = nameFinder(items, nameOf);

  const rows = find(words, false);
  if (rows.length > 0) return { rows, similar: false };
  const close = find(words, true);
  return { rows: close, similar: close.length > 0 };
}
