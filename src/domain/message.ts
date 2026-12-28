import { z } from 'zod';
import { highestNumber, identifierSchema } from './identifier.js';
import type { Source } from './work.js';

// What one agent writes to the others on a task. It is no work of the user, so no report counts it.
export interface Message {
  id: number;
  taskId: number;
  source: Pick<Source, 'agent' | 'sessionId'>;
  sentAt: string;
  text: string;
}
export type NewMessage = Omit<Message, 'id'>;

const reading = {
  taskId: identifierSchema,
  after: z.coerce
    .number()
    .int()
    .min(0)
    .max(highestNumber)
    .optional()
    .describe('Number of the last message that you read. Without it, the newest messages come.'),
  // Many agents end a call that takes a minute.
  waitSeconds: z.coerce
    .number()
    .int()
    .min(0)
    .max(50)
    .default(0)
    .describe('How long to wait while there is no message that you have not read.'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const readMessagesSchema = z.object({
  ...reading,
  before: z.coerce
    .number()
    .int()
    .min(1)
    .max(highestNumber)
    .optional()
    .describe('Only messages before this number.'),
});
export const sendMessageSchema = z.object({
  ...reading,
  text: z.string().trim().min(1).max(4000),
  idempotencyKey: z.string().min(1).max(200),
});
