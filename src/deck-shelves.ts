// Types only: runtime globals avoid making Deck Shelves an installation requirement.
import type { DataCell, DataChange, DeckShelvesIntegration, DeckShelvesPublicAPI as Api5 } from '@deck-shelves/api';
type Track = { app_id?: number; path: string; assigned_at?: number };
type Tracks = Record<string, Track>;
type Off = () => void;
type Api4 = Pick<Api5, 'registerShelfSource' | 'getShelves' | 'getSmartShelves' | 'refreshShelf'> & {
  version: 3 | 4;
  registerFilterType(d: { id: string; label: string; invertible: boolean; evaluate(app: { appid: number }): boolean }): Off;
  registerSortOption(d: { id: string; label: string; sort(ids: readonly number[], apps: readonly unknown[]): number[] }): Off;
};
type ShelfApi = Api4 | Api5;
type Host = { register(integration: DeckShelvesIntegration): Off };

const HAS_MUSIC = 'themedeck.music-assigned';
const ASSIGNED_AT = 'themedeck.assigned-at';
const APP_ID = 'themedeck.app-id';

let assignments = new Map<number, number>();
let activeApi: ShelfApi | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let loaded = false;
let notifyProvider: ((change: DataChange) => void) | undefined;

const refresh = () => {
  if (!activeApi || refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    try {
      // Filters may be nested or saved, so refresh both shelf collections.
      const ids = new Set([...activeApi!.getShelves(), ...activeApi!.getSmartShelves()].map(s => s.id));
      ids.forEach(id => activeApi!.refreshShelf(id));
    } catch (error) { console.warn('[ThemeDeck] Shelf refresh failed', error); }
  }, 250);
};

export const updateShelfAssignments = (tracks: Tracks) => {
  const next = new Map<number, number>();
  for (const [key, track] of Object.entries(tracks)) {
    // Reserved global/store keys must never become game assignments.
    if (!/^\d+$/.test(key) || !track?.path) continue;
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    next.set(id, typeof track.assigned_at === 'number' && Number.isFinite(track.assigned_at) ? track.assigned_at : 0);
  }
  const changed = !loaded || next.size !== assignments.size || [...next].some(([id, date]) => assignments.get(id) !== date);
  assignments = next;
  loaded = true;
  if (!changed) return;
  notifyProvider?.({ fields: [HAS_MUSIC, ASSIGNED_AT] });
  refresh();
};

export const sortRecentlyAssigned = (ids: readonly number[]) => [...ids].sort((a, b) => {
  const aHas = assignments.has(a), bHas = assignments.has(b);
  if (aHas !== bHas) return aHas ? -1 : 1;
  return (assignments.get(b) ?? 0) - (assignments.get(a) ?? 0) || a - b;
});

const cellOf = (entity: string, field: string): DataCell => {
  const id = Number(entity), date = assignments.get(id);
  if (!/^\d+$/.test(entity) || !Number.isSafeInteger(id) || id <= 0) return { known: false };
  if (field === APP_ID) return { known: true, value: id };
  if (field === HAS_MUSIC && loaded) return { known: true, value: date !== undefined };
  return field === ASSIGNED_AT && date ? { known: true, value: date * 1000 } : { known: false };
};

// API v5 replaces filter and sort callbacks with fields; aliases keep the ids saved in shelves.
const registerProvider = (api: Api5, sync: () => Promise<void>) => {
  const field = { scope: 'game', uses: ['filter', 'sort'], dependsOnAccount: false } as const;
  return api.registerDataProvider({
    id: 'themedeck', displayName: 'ThemeDeck',
    fields: [
      { ...field, id: HAS_MUSIC, type: 'boolean', displayName: 'ThemeDeck: Has music assigned' },
      { ...field, id: ASSIGNED_AT, type: 'datetime', displayName: 'ThemeDeck: Music assigned date' },
      { ...field, id: APP_ID, type: 'number', displayName: 'ThemeDeck: App ID', uses: ['sort'] },
    ],
    aliases: [
      { filterType: 'themedeck.has-music', displayName: 'ThemeDeck: Has music assigned', condition: { field: HAS_MUSIC, operator: 'equals', value: true, ifUnknown: false } },
      { filterType: 'themedeck.no-music', displayName: 'ThemeDeck: Has no music assigned', condition: { field: HAS_MUSIC, operator: 'equals', value: false, ifUnknown: false } },
      { sortKey: 'themedeck.recent-music', displayName: 'ThemeDeck: Most recently assigned music', parts: [
        { field: HAS_MUSIC, descending: true, unknownAs: false },
        { field: ASSIGNED_AT, descending: true, unknownAs: 0 },
        { field: APP_ID, unknownAs: 0 },
      ] },
    ],
    subscribe(listener) {
      notifyProvider = listener;
      return () => { if (notifyProvider === listener) notifyProvider = undefined; };
    },
    async resolve({ entities, fields }, signal) {
      const offline = await sync().then(() => false, () => true);
      if (signal.aborted) return { cells: {}, complete: false };
      return {
        cells: Object.fromEntries(entities.map(id => [id, Object.fromEntries(fields.map(f => [f, cellOf(id, f)]))])),
        complete: true, offline,
      };
    },
  });
};

export const startDeckShelvesIntegration = (
  fetchTracks: () => Promise<Tracks>,
  fetchLibrary: () => Promise<{ games?: { appid: number }[] }>,
): Off => {
  let disposed = false;
  let offHost: Off | undefined;
  let registrations: Off[] = [];
  let generation = 0;
  let keepsRegistration = false;
  const clear = () => {
    generation++;
    activeApi = undefined;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
    notifyProvider = undefined;
    registrations.splice(0).reverse().forEach(off => off());
  };
  const integration: DeckShelvesIntegration = {
    name: 'ThemeDeck', version: '3.1.1', apiRange: '>=3.0.0 <6.0.0',
    onMount(runtime) {
      const api = runtime as ShelfApi;
      clear();
      if (disposed || api.version < 3) return;
      activeApi = api;
      keepsRegistration = api.version === 5;
      const current = generation;
      const sync = async () => {
        const tracks = await fetchTracks();
        if (!disposed && generation === current) updateShelfAssignments(tracks);
      };
      for (const [mode, label] of [
        ['with-music', 'ThemeDeck: Games with music'],
        ['without-music', 'ThemeDeck: Games without music'],
        ['recent-music', 'ThemeDeck: Recently assigned music'],
      ]) {
        registrations.push(api.registerShelfSource({
          id: `themedeck.${mode}`, label,
          async resolve(limit) {
            await sync();
            if (disposed || generation !== current) return [];
            let ids: number[];
            if (mode === 'without-music') {
              const library = await fetchLibrary();
              if (disposed || generation !== current) return [];
              const libraryIds = new Set((library.games ?? []).map(g => g.appid));
              // Include unplayed games and non-Steam shortcuts in Steam's live library.
              const store = (window as unknown as { appStore?: { m_mapAppOverview?: Map<number, { appid?: number; app_type?: number }> } }).appStore;
              store?.m_mapAppOverview?.forEach((app, id) => {
                if (app.app_type === 1 || app.app_type === 1073741824) libraryIds.add(app.appid ?? id);
              });
              ids = [...libraryIds].filter(id => Number.isSafeInteger(id) && id > 0 && !assignments.has(id));
            } else ids = [...assignments.keys()];
            ids = mode === 'recent-music' ? sortRecentlyAssigned(ids) : ids.sort((a, b) => a - b);
            return ids.slice(0, Math.max(0, limit));
          },
        }));
      }
      if (api.version === 5) {
        registrations.push(registerProvider(api, sync));
      } else {
        for (const hasMusic of [true, false]) registrations.push(api.registerFilterType({
          id: `themedeck.${hasMusic ? 'has-music' : 'no-music'}`,
          label: `ThemeDeck: ${hasMusic ? 'Has music assigned' : 'Has no music assigned'}`,
          invertible: true,
          evaluate: app => loaded && assignments.has(app.appid) === hasMusic,
        }));
        registrations.push(api.registerSortOption({
          id: 'themedeck.recent-music', label: 'ThemeDeck: Most recently assigned music',
          sort: ids => sortRecentlyAssigned(ids),
        }));
      }
      void sync().catch(error => console.warn('[ThemeDeck] Could not load shelf assignments', error));
    },
    onUnmount: clear,
  };
  const attach = () => {
    if (disposed || offHost) return;
    const host = (window as unknown as { deckShelves?: Host }).deckShelves;
    if (!host) return;
    try { offHost = host.register(integration); }
    catch (error) { clear(); console.warn('[ThemeDeck] Deck Shelves registration failed', error); }
  };
  // v5 keeps the registration across its own restarts and mounts it again.
  const teardown = () => { if (!keepsRegistration) offHost = undefined; clear(); };
  window.addEventListener('deck-shelves:ready', attach);
  window.addEventListener('deck-shelves:teardown', teardown);
  attach();
  return () => {
    disposed = true;
    window.removeEventListener('deck-shelves:ready', attach);
    window.removeEventListener('deck-shelves:teardown', teardown);
    offHost?.();
    offHost = undefined;
    clear();
    assignments.clear();
    loaded = false;
  };
};
