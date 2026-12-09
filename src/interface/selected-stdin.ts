export async function readSelectedUtf8(maximumBytes: number) {
  if (process.stdin.isTTY) throw new Error('Pipe the selected UTF-8 input through standard input.');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximumBytes)
      throw new Error(`Input is limited to ${Math.floor(maximumBytes / 1024)} KiB of UTF-8.`);
    chunks.push(chunk);
  }
  if (!size) throw new Error('Provide input through standard input.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new Error('Provide valid UTF-8 input.');
  }
}
