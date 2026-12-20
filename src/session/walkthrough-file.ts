import { open } from 'node:fs/promises';

export async function readWalkthroughFile(source: string, maxBytes: number, kind: 'frame' | 'content'): Promise<Buffer> {
  const file = await open(source, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`Expected a regular ${kind} file`);
    if (!stat.size || stat.size > maxBytes) throw new Error(`Invalid walkthrough ${kind} size`);
    // Bound the read even if the source grows after stat.
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error('Walkthrough file truncated during read');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}
