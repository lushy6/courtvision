import type { AdvanceProgressDto, AdvanceResultDto, AdvanceStreamEvent } from '@nba/server/api';
import type { AdvanceMode } from './actions';

export async function advanceWithProgress(mode: AdvanceMode, onProgress: (progress: AdvanceProgressDto) => void): Promise<AdvanceResultDto | { error: string }> {
  try {
    const response = await fetch('/api/advance/progress', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }),
    });
    if (!response.ok || !response.body) return { error: `The simulation could not advance (API ${response.status}).` };
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const lines = (pending + chunk.value).split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line) as AdvanceStreamEvent;
          if (event.type === 'result') return event.result;
          if (event.type === 'error') return { error: event.message };
          onProgress(event.progress);
        }
      }
    } finally {
      await reader.cancel();
    }
  } catch { /* The connection may have been lost after the save was committed. */ }
  return { error: 'Lost the simulation connection. Check the calendar before continuing.' };
}
