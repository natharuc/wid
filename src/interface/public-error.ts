import { ZodError } from 'zod';
import { WorkError } from '../domain/work.js';

// What an agent or the dashboard may read about a failure. Never expose SQL, connection strings,
// local configuration contents or submitted data.
export function publicError(error: unknown) {
  if (error instanceof ZodError)
    return {
      status: 400,
      message: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    };
  if (error instanceof WorkError) return { status: error.status, message: error.message };
  console.error('WID operation failed:', error instanceof Error ? error.name : 'UnknownError');
  return { status: 500, message: 'Local operation failed. Check the configuration and try again.' };
}
