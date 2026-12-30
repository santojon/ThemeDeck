import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const dir = mkdtempSync(join(process.cwd(), '.themedeck-shelves-'));
try {
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', 'src/deck-shelves.ts', '--target', 'ES2020', '--module', 'commonjs', '--strict', '--esModuleInterop', '--skipLibCheck', '--outDir', dir]);
  const { startDeckShelvesIntegration, updateShelfAssignments, sortRecentlyAssigned } = createRequire(import.meta.url)(join(dir, 'deck-shelves.js'));

  globalThis.window = new EventTarget();
  for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent']) globalThis[method] = window[method].bind(window);
  Object.defineProperty(globalThis, 'deckShelves', { configurable: true, get: () => window.deckShelves });
  const sources = new Map(), providers = new Map();
  const add = map => descriptor => {
    assert.ok(!map.has(descriptor.id), 'no duplicate descriptor');
    map.set(descriptor.id, descriptor);
    return () => map.delete(descriptor.id);
  };
  const refreshed = [];
  const api = { version: 5, registerShelfSource: add(sources), registerDataProvider: add(providers),
    getShelves: () => [{ id: 'regular' }], getSmartShelves: () => [{ id: 'smart' }], refreshShelf: id => refreshed.push(id) };
  let integration, calls = 0, unsubs = 0;
  const host = { version: 5, api, contractVersion: '5.0.0', register(value) {
    assert.ok(!integration, 'no duplicate registration');
    calls++;
    integration = value;
    value.onMount(api);
    return () => { unsubs++; value.onUnmount?.(); integration = undefined; };
  } };
  const emit = type => window.dispatchEvent(new Event('deck-shelves:' + type));
  let tracks = { 10: { path: 'a', assigned_at: 100 }, 20: { path: 'b', assigned_at: 200 }, 30: { path: 'c' }, __global__: { path: 'g' } };
  let fail = false;
  const fetch = async () => { if (fail) throw new Error('offline'); return tracks; };
  const library = async () => ({ games: [{appid: 10}, {appid: 40}, {appid: 40}] });

  // No host required; unloading cancels the client's real queued registration.
  const abandoned = startDeckShelvesIntegration(fetch, library);
  abandoned();
  const off = startDeckShelvesIntegration(fetch, library);
  assert.equal(sources.size, 0);
  window.deckShelves = host;
  emit('ready'); emit('ready');
  assert.equal(calls, 1);
  assert.equal(integration.apiRange, '>=3.0.0 <6.0.0');
  assert.deepEqual([...sources.keys()], ['themedeck.with-music','themedeck.without-music','themedeck.recent-music']);
  assert.deepEqual(await sources.get('themedeck.with-music').resolve(10), [10,20,30]);
  assert.deepEqual(await sources.get('themedeck.without-music').resolve(10), [40]);
  assert.deepEqual(await sources.get('themedeck.recent-music').resolve(2), [20,10]);
  const provider = providers.get('themedeck');
  const fields = provider.fields.map(field => field.id);
  const query = { scope: 'game', entities: ['10','20','30','40','bad'], fields, account: null, revision: 1 };
  const signal = new AbortController().signal;
  const envelope = await provider.resolve(query, signal);
  assert.equal(envelope.complete, true);
  assert.deepEqual(envelope.cells['10']['themedeck.assigned-at'], {known:true,value:100000});
  assert.deepEqual(envelope.cells['30']['themedeck.assigned-at'], {known:false});
  assert.deepEqual(envelope.cells['40']['themedeck.music-assigned'], {known:true,value:false});
  assert.deepEqual(envelope.cells.bad['themedeck.music-assigned'], {known:false});
  const filterAliases = provider.aliases.filter(a => a.filterType);
  assert.deepEqual(filterAliases.map(a => a.filterType), ['themedeck.has-music','themedeck.no-music']);
  for (const a of filterAliases) {
    for (const id of ['10','40','bad']) {
      const cell = envelope.cells[id][a.condition.field];
      assert.equal(cell.known ? cell.value === a.condition.value : a.condition.ifUnknown, id === '10' ? a.condition.value : id === '40' ? !a.condition.value : false);
    }
  }
  const alias = provider.aliases.find(a => a.sortKey === 'themedeck.recent-music');
  const sorted = [40,30,10,20].sort((a,b) => {
    for (const part of alias.parts) {
      const val = id => { const c = envelope.cells[String(id)][part.field]; return c.known ? c.value : part.unknownAs; };
      if (val(a) !== val(b)) return (val(a) < val(b) ? -1 : 1) * (part.descending ? -1 : 1);
    }
    return 0;
  });
  assert.deepEqual(sorted, sortRecentlyAssigned([40,30,10,20]));
  const changes = [];
  const unsub = provider.subscribe(change => changes.push(change));
  tracks = {10:{path:'a',assigned_at:300}};
  updateShelfAssignments(tracks);
  assert.equal(changes.length, 1);
  assert.ok(changes[0].fields.includes('themedeck.music-assigned'));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(refreshed, ['regular','smart']);
  unsub();
  fail = true;
  const offline = await provider.resolve(query, signal);
  assert.equal(offline.offline, true);
  const controller = new AbortController(); controller.abort();
  assert.equal((await provider.resolve(query, controller.signal)).complete, false);
  fail = false;
  emit('teardown'); integration.onUnmount();
  assert.equal(sources.size, 0);
  emit('ready'); integration.onMount(api);
  assert.equal(calls, 1);
  assert.equal(sources.size, 3);
  assert.equal(providers.size, 1);
  off();
  assert.equal(unsubs, 1);
  assert.equal(sources.size + providers.size, 0);
  emit('ready');
  assert.equal(calls, 1);

  // Host already installed.
  const direct = startDeckShelvesIntegration(fetch, library);
  assert.equal(calls, 2);
  direct();
  assert.equal(unsubs, 2);
  console.log('Deck Shelves v5 SDK contract, optionality, aliases, offline, cancellation and restart passed');
} finally { rmSync(dir, { recursive: true, force: true }); }
