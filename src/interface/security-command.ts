import { checkSelectedText, localProtectionInputLimit } from '../domain/local-protection.js';
import { readSelectedUtf8 } from './selected-stdin.js';

export async function securityCommand(command: string | undefined, unexpectedInput: boolean) {
  if (command !== 'check' || unexpectedInput || process.stdin.isTTY)
    throw new Error(
      'Pipe deliberately selected UTF-8 text into widpad security check. Do not put the text in command arguments.',
    );
  const text = await readSelectedUtf8(localProtectionInputLimit);
  console.log(
    JSON.stringify(
      { format: 'wid/local-protection/v1', findings: checkSelectedText(text) },
      null,
      2,
    ),
  );
}
