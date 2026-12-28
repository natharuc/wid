import { z } from 'zod';

// Tasks and records have a number. Those from before 0.14 also answer to the GUID that they had,
// because conversations, links and saved addresses still use it.
export type Identifier = number | string;

export const highestNumber = 999_999_999;
const written = /^(?:#?[1-9][0-9]{0,8}|[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$/;

export const identifierSchema = z.coerce
  .string()
  .trim()
  .regex(written, 'Use a number such as 382.')
  .transform((value): Identifier =>
    value.includes('-') ? value.toLowerCase() : Number(value.replace('#', '')),
  )
  .describe('A number, such as 382. A GUID from before 0.14 also works.');

// What a search such as "382", "#382" or an earlier GUID names.
export const searchedIdentifier = (text = '') => identifierSchema.safeParse(text).data;
