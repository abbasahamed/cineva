import { describe, it, expect } from 'vitest';
import { decodeChatMessage } from '../hooks/useSyncWatch.js';

describe('decodeChatMessage', () => {
  const base = { id: '1', roomId: 'r', participantId: 'p', displayName: 'A', isSystem: false, createdAt: '' } as any;

  it('decodes server-escaped entities exactly once', () => {
    expect(decodeChatMessage({ ...base, message: 'don&#039;t &lt;b&gt; &quot;x&quot; &amp;' }).message)
      .toBe(`don't <b> "x" &`);
    expect(decodeChatMessage({ ...base, message: '&amp;lt;' }).message).toBe('&lt;');
  });
});
