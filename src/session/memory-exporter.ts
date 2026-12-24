import { NOTE_FIELDS, type MemoryRecord, type MemoryTraversal, type MemoryTraversalEntry } from '../types/memory.js';

export class MemoryExporter {
  static toMarkdown(traversal: MemoryTraversal): string {
    const output = [
      '# Memory export',
      '',
      `Root: \`${escapeCode(traversal.rootId)}\``,
      `Depth: ${traversal.graphDepth}`,
      '',
    ];

    for (const entry of traversal.entries) {
      output.push(`## ${escapeMarkdown(entry.id)} — ${entry.status}`, '');
      output.push(`Path: ${entry.path.map((id) => `\`${escapeCode(id)}\``).join(' → ')}`, '');
      if (entry.status === 'record' && entry.record) {
        output.push('### TL;DR', '', escapeMarkdown(entry.record.tldr), '');
        output.push('### Content', '', entry.record.content, '');
        const note = noteLines(entry.record);
        if (note.length > 0) output.push('### Note', '', ...note, '');
        if (entry.record.attachments.length > 0) {
          output.push('### Attachments', '');
          for (const attachment of entry.record.attachments) {
            const mime = attachment.contentType ?? 'unknown MIME';
            output.push(`- \`${escapeCode(attachment.filename)}\` — ${mime}, ${attachment.sizeBytes} bytes`);
          }
          output.push('');
        }
      }
    }
    return `${output.join('\n')}\n`;
  }

  static toJSON(traversal: MemoryTraversal): string {
    const dto: MemoryTraversal = {
      rootId: traversal.rootId,
      graphDepth: traversal.graphDepth,
      entries: traversal.entries.map((entry) => toEntryDto(entry)),
    };
    return `${JSON.stringify(dto, null, 2)}\n`;
  }

  toMarkdown(traversal: MemoryTraversal): string {
    return MemoryExporter.toMarkdown(traversal);
  }

  toJSON(traversal: MemoryTraversal): string {
    return MemoryExporter.toJSON(traversal);
  }
}

function toEntryDto(entry: MemoryTraversalEntry): MemoryTraversalEntry {
  return {
    id: entry.id,
    depth: entry.depth,
    path: [...entry.path],
    breadcrumbs: [...entry.breadcrumbs],
    status: entry.status,
    ...(entry.via ? { via: { ...entry.via } } : {}),
    ...(entry.record ? { record: {
      id: entry.record.id,
      ...(entry.record.sessionId ? { sessionId: entry.record.sessionId } : {}),
      tldr: entry.record.tldr,
      content: entry.record.content,
      createdAt: entry.record.createdAt,
      updatedAt: entry.record.updatedAt,
      ...(entry.record.planId ? { planId: entry.record.planId } : {}),
      ...(entry.record.kind ? { kind: entry.record.kind } : {}),
      ...Object.fromEntries(NOTE_FIELDS.flatMap((field) => {
        const value = entry.record![field];
        return value === undefined ? [] : [[field, value]];
      })),
      ...(entry.record.wrong ? { wrong: { ...entry.record.wrong } } : {}),
      attachments: entry.record.attachments.map((attachment) => ({ ...attachment })),
    } } : {}),
  };
}

/** Kind, evidence and the rest, for the records that have them. */
function noteLines(record: MemoryRecord): string[] {
  return [
    ...(record.wrong ? [`- Marked wrong: ${escapeMarkdown(record.wrong.reason)}`] : []),
    ...(record.kind ? [`- Kind: ${record.kind}`] : []),
    ...(record.evidence ? [`- Evidence: ${escapeMarkdown(record.evidence.quote)} (${escapeMarkdown(record.evidence.source)})`] : []),
    ...(record.scope ? [`- Applies to: ${escapeMarkdown(record.scope)}`] : []),
    ...(record.revisitWhen ? [`- Try again when: ${escapeMarkdown(record.revisitWhen)}`] : []),
    ...(record.files ? [`- Files: ${record.files.map((file) => `\`${escapeCode(file)}\``).join(', ')}`] : []),
    ...(record.verifiedAt !== undefined ? [`- Last verified: ${new Date(record.verifiedAt).toISOString()}`] : []),
    ...(record.verifiedByPlanId ? [`- Verified by plan: \`${escapeCode(record.verifiedByPlanId)}\``] : []),
  ];
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_{}\[\]()#+.!|>~-])/g, '\\$1');
}

function escapeCode(value: string): string {
  return value.replaceAll('`', '\\`');
}
