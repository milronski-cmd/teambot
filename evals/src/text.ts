/** Case-, accent- and digit-grouping-insensitive form used for every text match in the evals ("2.400" == "2400"). */
export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .replace(/(\d)[.,  ](?=\d{3}\b)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export const containsFolded = (haystack: string, needle: string): boolean => fold(haystack).includes(fold(needle));

export function textOf(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const short = (text: string, max = 160): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const STOPWORDS = new Set(
  (
    "de het een en of in op aan van voor met is zijn was te dat die dit er om ook als bij naar uit tot je jij ik we wij mijn " +
    "onze ons kun kan wil wat hoe waarom welke heeft hebben niet nog maar dan wel zo over door " +
    "the a an and or in on at of for with is are was to that this it as by from into you i we my our can could " +
    "what how why which has have not still but then so about please"
  ).split(" "),
);

export function tokens(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}
