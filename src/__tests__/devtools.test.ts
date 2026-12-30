import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FeatureflipClient } from '../client';
import type { EvaluationEvent, FlagChanges, FlagValue } from '../types';
import { SharedFeatureflipCore } from '../core/shared-core';
import { FLAG_CACHE_STORAGE_KEY } from '../core/flag-cache';

const FLAGS: Record<string, FlagValue> = {
  'bool-flag': { value: true, variation: 'on', reason: 'fallthrough' },
  'str-flag': { value: 'hi', variation: 'v1', reason: 'rule-match:abc' },
  'num-flag': { value: 3, variation: 'n', reason: 'fallthrough' },
  'json-flag': { value: { a: 1 }, variation: 'j', reason: 'fallthrough' },
};

let served: Record<string, FlagValue>;
let fetchMock: ReturnType<typeof routedFetch>;

function routedFetch() {
  return vi.fn(async (url: string, _init?: RequestInit) =>
    url.endsWith('/v1/client/events')
      ? { ok: true, status: 202, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ flags: served }) },
  );
}

const sentKeys = (): string[] =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/client/events'))
    .flatMap(([, init]) => JSON.parse((init as RequestInit).body as string).events)
    .map((e: { flagKey: string }) => e.flagKey);

let n = 0;
async function started(extra: Partial<Parameters<typeof FeatureflipClient.get>[0]> = {}) {
  const client = FeatureflipClient.get({
    clientKey: `devtools-${++n}`,
    baseUrl: 'http://x',
    streaming: false,
    context: { user_id: 'u1' },
    ...extra,
  });
  await client.initialize({ waitForServer: true });
  return client;
}

describe('devtools', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    served = { ...FLAGS };
    fetchMock = routedFetch();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    FeatureflipClient.resetForTesting();
    localStorage.clear();
  });

  it('serves overrides from every accessor and flagDetail, and the server value once cleared', async () => {
    const client = await started();
    client.devtools().setOverrides({
      'bool-flag': false, 'str-flag': '', 'num-flag': 0, 'json-flag': null,
    });
    expect(client.boolVariation('bool-flag', true)).toBe(false);
    expect(client.stringVariation('str-flag', 'd')).toBe('');
    expect(client.numberVariation('num-flag', 9)).toBe(0);
    expect(client.jsonVariation('json-flag', { d: 1 })).toBeNull();
    expect(client.flagDetail('bool-flag')).toEqual({ value: false, variation: '', reason: 'override' });

    client.devtools().setOverrides({});
    expect(client.boolVariation('bool-flag', false)).toBe(true);
    expect(client.flagDetail('str-flag')).toEqual(FLAGS['str-flag']);
  });

  it('an override of the wrong type serves the caller default', async () => {
    const client = await started();
    client.devtools().setOverrides({ 'str-flag': true });
    expect(client.stringVariation('str-flag', 'fallback')).toBe('fallback');
  });

  it('can override a flag that was never delivered', async () => {
    const client = await started();
    client.devtools().setOverrides({ missing: true });
    expect(client.boolVariation('missing', false)).toBe(true);
  });

  it('sends no Evaluation event for an overridden read, by accessor or flagDetail', async () => {
    const client = await started();
    client.devtools().setOverrides({ 'bool-flag': false, 'num-flag': 1 });
    client.boolVariation('bool-flag', true);
    client.flagDetail('num-flag');
    client.stringVariation('str-flag', '');
    client.close();
    await vi.waitFor(() => expect(sentKeys()).toEqual(['str-flag']));
  });

  it('reports the read again once the override is cleared', async () => {
    const client = await started();
    client.devtools().setOverrides({ 'bool-flag': false });
    client.boolVariation('bool-flag', true);
    client.devtools().setOverrides({});
    client.boolVariation('bool-flag', true);
    client.close();
    await vi.waitFor(() => expect(sentKeys()).toEqual(['bool-flag']));
  });

  it('tells inspectors the reason is override, with no variation', async () => {
    const events: EvaluationEvent[] = [];
    const client = await started({ inspectors: [(e) => events.push(e)] });
    client.devtools().setOverrides({ 'str-flag': 'x' });
    client.stringVariation('str-flag', '');
    client.flagDetail('str-flag');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ flagKey: 'str-flag', value: 'x', reason: 'override' });
    expect(events[0].variationKey).toBeUndefined();
    expect(events[0].ruleId).toBeUndefined();
  });

  it('emits change only for keys whose effective value changed', async () => {
    const client = await started();
    const changes: FlagChanges[] = [];
    client.on('change', (c) => changes.push(c as FlagChanges));
    const devtools = client.devtools();

    devtools.setOverrides({ 'bool-flag': false, 'json-flag': { a: 1 } });
    devtools.setOverrides({ 'bool-flag': false, 'json-flag': { a: 1 } });
    devtools.setOverrides({});
    expect(changes).toEqual([
      { 'bool-flag': { oldValue: true, newValue: false } },
      { 'bool-flag': { oldValue: false, newValue: true } },
    ]);
  });

  it('holds back server updates to an overridden flag until it is cleared, and keeps overrides across identify', async () => {
    const client = await started();
    client.devtools().setOverrides({ 'num-flag': 100 });
    const changes: FlagChanges[] = [];
    client.on('change', (c) => changes.push(c as FlagChanges));

    served = { ...FLAGS, 'num-flag': { ...FLAGS['num-flag'], value: 4 }, 'str-flag': { ...FLAGS['str-flag'], value: 'new' } };
    await client.identify({ user_id: 'u2' });
    expect(changes).toEqual([{ 'str-flag': { oldValue: 'hi', newValue: 'new' } }]);
    expect(client.numberVariation('num-flag', 0)).toBe(100);

    client.devtools().setOverrides({});
    expect(changes[1]).toEqual({ 'num-flag': { oldValue: 100, newValue: 4 } });
  });

  it('emits no change event at all when only overridden flags moved', async () => {
    const client = await started();
    client.devtools().setOverrides({ 'num-flag': 100 });
    const onChange = vi.fn();
    client.on('change', onChange);
    served = { ...FLAGS, 'num-flag': { ...FLAGS['num-flag'], value: 4 } };
    await client.identify({ user_id: 'u2' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('never persists an override to the localStorage flag cache', async () => {
    const client = await started({ bootstrap: 'localStorage' });
    client.devtools().setOverrides({ 'str-flag': 'SECRET-OVERRIDE' });
    await client.identify({ user_id: 'u2' });
    const raw = localStorage.getItem(FLAG_CACHE_STORAGE_KEY);
    expect(raw).toContain('str-flag');
    expect(raw).not.toContain('SECRET-OVERRIDE');
  });

  it('lists delivered flags, earlier reads, and flags read but not delivered', async () => {
    const client = await started();
    client.boolVariation('bool-flag', false); // before devtools exists
    client.boolVariation('missing', false);
    const devtools = client.devtools();
    client.stringVariation('str-flag', '');
    devtools.setOverrides({ 'num-flag': 7 });

    const byKey = Object.fromEntries(devtools.flags().map((f) => [f.key, f]));
    expect(Object.keys(byKey).sort()).toEqual(['bool-flag', 'json-flag', 'missing', 'num-flag', 'str-flag']);
    expect(byKey['bool-flag']).toEqual({ key: 'bool-flag', server: FLAGS['bool-flag'], read: true });
    expect(byKey['missing']).toEqual({ key: 'missing', server: undefined, read: true });
    expect(byKey['str-flag']).toMatchObject({ read: true, readAs: 'string' });
    expect(byKey['num-flag']).toEqual({ key: 'num-flag', server: FLAGS['num-flag'], override: { value: 7 }, read: false });
  });

  it('notifies subscribers asynchronously and once per burst', async () => {
    const client = await started();
    const devtools = client.devtools();
    const listener = vi.fn();
    const unsubscribe = devtools.subscribe(listener);
    client.boolVariation('bool-flag', false);
    client.stringVariation('str-flag', '');
    devtools.setOverrides({ 'num-flag': 7 });
    expect(listener).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);

    client.boolVariation('bool-flag', false); // a repeat read is not news
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    devtools.setOverrides({});
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('is shared by the handles of one key and isolated between keys', async () => {
    const a = await started({ clientKey: 'shared-key' });
    const b = FeatureflipClient.get({ clientKey: 'shared-key', baseUrl: 'http://x', streaming: false, context: { user_id: 'u1' } });
    const other = await started();
    expect(a.devtools()).toBe(b.devtools());
    expect(a.devtools().id).not.toBe(other.devtools().id);
    expect(a.devtools().id).not.toContain('shared-key');
    a.devtools().setOverrides({ 'bool-flag': false });
    expect(b.boolVariation('bool-flag', true)).toBe(false);
    expect(other.boolVariation('bool-flag', false)).toBe(true);
  });

  it('a closed handle gets an inert object while the core lives on', async () => {
    const a = await started({ clientKey: 'closing-key' });
    const b = FeatureflipClient.get({ clientKey: 'closing-key', baseUrl: 'http://x', streaming: false, context: { user_id: 'u1' } });
    b.close();
    const inert = b.devtools();
    expect(inert.closed).toBe(true);
    expect(inert.flags()).toEqual([]);
    inert.setOverrides({ 'bool-flag': false });
    expect(a.boolVariation('bool-flag', false)).toBe(true);
    expect(a.devtools().closed).toBe(false);
  });

  it('goes inert and tells subscribers when the core shuts down', async () => {
    const client = await started();
    const devtools = client.devtools();
    const listener = vi.fn();
    devtools.subscribe(listener);
    client.close();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(devtools.closed).toBe(true);
    expect(devtools.flags()).toEqual([]);
    expect(() => devtools.setOverrides({ 'bool-flag': false })).not.toThrow();
  });

  it('a throwing listener does not stop the others', async () => {
    const devtools = (await started()).devtools();
    const second = vi.fn();
    devtools.subscribe(() => { throw new Error('boom'); });
    devtools.subscribe(second);
    devtools.setOverrides({ 'bool-flag': false });
    await Promise.resolve();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('holds back a streamed delta for an overridden flag', async () => {
    const core = SharedFeatureflipCore.createForTesting({ a: 1, b: 1 });
    core.devtools().setOverrides({ a: 50 });
    const onChange = vi.fn();
    core.on('change', onChange);
    const push = (core as unknown as { handleFlagUpdate(f: Record<string, FlagValue>, s: boolean): void });
    push.handleFlagUpdate({ a: { value: 2, variation: 'x', reason: 'fallthrough' } }, false);
    expect(onChange).not.toHaveBeenCalled();
    push.handleFlagUpdate({ b: { value: 2, variation: 'x', reason: 'fallthrough' } }, false);
    expect(onChange).toHaveBeenCalledWith({ b: { oldValue: 1, newValue: 2 } });
    expect(core.numberVariation('a', 0)).toBe(50);
  });
});
