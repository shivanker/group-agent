import { z } from 'zod';
const stopWords = new Set(
  'a an the please agent could can you web search for find look up what where why how is was be are will our to of with and that or on about me in'.split(
    ' ',
  ),
);
const term = /^(?:\p{L}[\p{L}-]{1,23}|(?:19|20)\d{2})$/u;
export const termsSchema = z
  .array(z.string().regex(term))
  .min(1)
  .max(6)
  .refine((words) => words.join(' ').length <= 80);
export const resultSchema = z.object({
  url: z.string(),
  title: z.string().nullable().optional(),
  excerpts: z.array(z.string()),
});
export type SearchResult = z.infer<typeof resultSchema>;

// The model only decides whether to search. It cannot supply a query derived
// from the rest of the group history, tool responses or an external page.
export function searchTerms(question: string) {
  const words = new Set<string>();
  for (const token of question.normalize('NFC').split(/\s+/)) {
    const word = token.replace(/^[("'“]+|[?!.,;"'”):]+$/gu, '');
    if (!term.test(word) || stopWords.has(word.toLowerCase())) continue;
    if ([...words, word].join(' ').length > 80) break;
    words.add(word);
    if (words.size === 6) break;
  }
  return [...words];
}
