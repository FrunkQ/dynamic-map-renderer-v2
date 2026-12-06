import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/storage/db.ts', () => ({
  getAllConfigs:   async () => [{ audio: { slots: [{ assetId: 'board-a' }] }, markers: [] }],
  getAllMaps:      async () => [],
  getAllMapAssets: async () => [],
  loadSession:     async () => ({
    key: 'current',
    soundtracks: { slots: [
      { id: 's0', label: 'Silence', kind: 'silent' },
      { id: 's1', label: 'Calm',   kind: 'normal', track: { kind: 'vamper',  assetId: 'song-a' } },
      { id: 's2', label: 'Tavern', kind: 'normal', track: { kind: 'youtube', videoId: 'abc' } },
    ] },
  }),
}));

import { getUsedAudioAssetIds } from '../../src/storage/assetUsage.ts';

describe('getUsedAudioAssetIds', () => {
  it('counts songs used only by Soundtracks slots, so "Delete unused" keeps them', async () => {
    const used = await getUsedAudioAssetIds();
    expect(used.has('board-a')).toBe(true);
    expect(used.has('song-a')).toBe(true);
    expect(used.size).toBe(2);
  });
});
