/**
 * The repository contract, run against both stores. The in-memory store always runs. The
 * MongoDB store needs a real server: set MONGO_TEST_URI (CI starts one as a service) or its
 * tests are skipped. Every MongoDB test uses its own database and drops it afterwards, so the
 * server's other databases are never touched.
 */
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryFilmRepository } from '../src/store/memory.ts';
import { MongoFilmRepository } from '../src/store/mongo.ts';
import { MAX_LOG_ENTRIES, type FilmRepository } from '../src/store/repository.ts';
import type { FilmRecord, LogEntry } from '../src/studio/types.ts';
import { makeBrief } from './helpers.ts';

const MONGO_TEST_URI = process.env.MONGO_TEST_URI?.trim() ?? '';
const UPDATED_AT = '2026-02-03T04:05:06.000Z';

function film(id: string, overrides: Partial<FilmRecord> = {}): FilmRecord {
  return {
    id,
    brief: makeBrief(),
    status: 'ready',
    progress: 100,
    statusText: 'Ready.',
    failure: null,
    story: {
      synopsis: 'A lighthouse keeper reads a letter that predicts the next storm.',
      theme: 'Trust',
      styleMedium: 'live-action photorealistic cinema',
      visualStyle: 'cold coastal light, long lenses',
      locations: ['Lighthouse', 'Harbour'],
      continuityRules: ['The red scarf stays on'],
      relationships: ['Mara and Theo: siblings'],
      timeline: ['Scene 1: the letter', 'Scene 2: the storm'],
    },
    cast: [
      {
        characterId: 'mara',
        name: 'Mara Quinn',
        roleType: 'main',
        storyRole: 'Protagonist',
        appearance: 'sharp-eyed, short dark hair',
        wardrobe: 'charcoal field jacket',
        visualSignature: 'red scarf',
      },
    ],
    scenes: [
      {
        index: 0,
        title: 'Cold Open',
        beat: 'The letter arrives.',
        location: 'Lighthouse',
        timeMarker: 'Night',
        characterIds: ['mara'],
        durationSeconds: 8,
      },
    ],
    clips: [{ sceneIndex: 0, file: 'clip-01.mp4', durationSeconds: 8 }],
    videoFile: 'film.mp4',
    posterFile: 'poster.png',
    logs: [{ at: '2026-01-01T00:00:00.000Z', level: 'info', message: 'Queued.' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface Store {
  kind: FilmRepository['kind'];
  open(now: () => Date): Promise<FilmRepository>;
  /** Removes whatever `open` created outside the repository. */
  cleanUp(): Promise<void>;
}

function repositoryContract(store: Store): void {
  let repo: FilmRepository;

  beforeEach(async () => {
    repo = await store.open(() => new Date(UPDATED_AT));
  });

  afterEach(async () => {
    await repo.close();
    await store.cleanUp();
  });

  it('stores a film and reads it back unchanged', async () => {
    const record = film('film-a');
    await repo.create(record);
    expect(repo.kind).toBe(store.kind);
    expect(await repo.get('film-a')).toEqual(record);
    expect(await repo.get('film-missing')).toBeNull();
  });

  it('refuses a second film with the same id', async () => {
    await repo.create(film('film-a'));
    await expect(repo.create(film('film-a', { statusText: 'Again.' }))).rejects.toThrow();
    expect((await repo.get('film-a'))?.statusText).toBe('Ready.');
  });

  it('lists films newest first, up to the limit', async () => {
    await repo.create(film('film-middle', { createdAt: '2026-01-02T00:00:00.000Z' }));
    await repo.create(film('film-newest', { createdAt: '2026-01-03T00:00:00.000Z' }));
    await repo.create(film('film-oldest', { createdAt: '2026-01-01T00:00:00.000Z' }));
    expect((await repo.list(2)).map((entry) => entry.id)).toEqual(['film-newest', 'film-middle']);
    expect(await repo.list(10)).toHaveLength(3);
  });

  it('finds films by status', async () => {
    await repo.create(film('film-queued', { status: 'queued' }));
    await repo.create(film('film-generating', { status: 'generating' }));
    await repo.create(film('film-ready', { status: 'ready' }));
    const unfinished = await repo.listByStatus(['queued', 'generating']);
    expect(unfinished.map((entry) => entry.id).sort()).toEqual(['film-generating', 'film-queued']);
    expect(await repo.listByStatus(['failed'])).toEqual([]);
  });

  it('applies a patch, appends the log line and stamps updatedAt in one write', async () => {
    const record = film('film-a', { status: 'generating', progress: 40, statusText: 'Rendering scene 2.' });
    await repo.create(record);
    const failure = { kind: 'provider', message: 'Scene 2 failed.', sceneIndex: 1, resumable: true } as const;
    const log: LogEntry = { at: '2026-01-01T00:01:00.000Z', level: 'error', message: 'Scene 2 failed.' };

    // An undefined field is left alone; it never erases what is stored.
    const updated = await repo.update('film-a', { status: 'failed', failure, statusText: undefined }, log);

    const expected: FilmRecord = {
      ...record,
      status: 'failed',
      failure,
      logs: [...record.logs, log],
      updatedAt: UPDATED_AT,
    };
    expect(updated).toEqual(expected);
    expect(await repo.get('film-a')).toEqual(expected);
    expect(await repo.update('film-missing', { progress: 1 })).toBeNull();
  });

  it(`keeps the newest ${String(MAX_LOG_ENTRIES)} log lines`, async () => {
    const logs = Array.from({ length: MAX_LOG_ENTRIES }, (_, index): LogEntry => {
      return { at: '2026-01-01T00:00:00.000Z', level: 'info', message: `Line ${String(index + 1)}` };
    });
    await repo.create(film('film-a', { logs }));
    const newest: LogEntry = { at: '2026-01-01T00:02:00.000Z', level: 'warn', message: 'Newest line' };

    const updated = await repo.update('film-a', {}, newest);

    expect(updated?.logs).toHaveLength(MAX_LOG_ENTRIES);
    expect(updated?.logs[0]?.message).toBe('Line 2');
    expect(updated?.logs.at(-1)).toEqual(newest);
  });

  it('returns copies, so a caller cannot change a stored film', async () => {
    await repo.create(film('film-a'));
    const first = await repo.get('film-a');
    if (!first) throw new Error('film-a was not stored');
    first.brief.title = 'Changed by the caller';
    first.logs.push({ at: UPDATED_AT, level: 'info', message: 'Added by the caller' });
    expect(await repo.get('film-a')).toEqual(film('film-a'));
  });

  it('deletes a film once', async () => {
    await repo.create(film('film-a'));
    expect(await repo.delete('film-a')).toBe(true);
    expect(await repo.delete('film-a')).toBe(false);
    expect(await repo.get('film-a')).toBeNull();
  });
}

describe('MemoryFilmRepository', () => {
  repositoryContract({
    kind: 'memory',
    open: (now) => Promise.resolve(new MemoryFilmRepository(now)),
    cleanUp: () => Promise.resolve(),
  });
});

describe.skipIf(!MONGO_TEST_URI)('MongoFilmRepository (needs MONGO_TEST_URI)', () => {
  let databaseUri = '';

  repositoryContract({
    kind: 'mongo',
    open: (now) => {
      // The same server, but a database that only this test uses.
      const url = new URL(MONGO_TEST_URI);
      url.pathname = `/aiflix-test-${randomUUID()}`;
      databaseUri = url.href;
      return MongoFilmRepository.connect(databaseUri, now);
    },
    cleanUp: async () => {
      const connection = await mongoose.createConnection(databaseUri).asPromise();
      await connection.dropDatabase();
      await connection.close();
    },
  });
});
