import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  apiUrl,
  applyFetch,
  backoff,
  DEFAULT_SERVICES,
  displayLevel,
  INITIAL_SERVICE,
  isDue,
  MAX_BACKOFF,
  POLL_INTERVAL,
  POLL_JITTER,
  serviceAlert,
  rowView,
  serviceSubtitle,
  sightService,
  sortByUrgency,
  type FetchOutcome,
  type RowView,
  type ServiceConfig,
  type ServiceState,
} from './services.ts';

/** No randomness: the exact base delay, so scheduling tests stay deterministic. */
const noJitter = () => 0;

/** Real: GitHub's summary.json as served on 2026-09-25, all operational. */
const GITHUB_OPERATIONAL = readFileSync(
  new URL('../../fixtures/statuspage/github-2026-09-25-operational.json', import.meta.url),
  'utf8',
);

/** Real: Cursor's summary.json mid-incident (Grok Bot degraded). */
const CURSOR_INCIDENT = readFileSync(
  new URL('../../fixtures/statuspage/cursor-2026-09-25-incident.json', import.meta.url),
  'utf8',
);

/** Real: Phaxio degraded, with no open incident and showcase false on every component. */
const PHAXIO_DEGRADED = readFileSync(
  new URL('../../fixtures/statuspage/phaxio-2026-12-17-degraded.json', import.meta.url),
  'utf8',
);

const CURSOR: ServiceConfig = {
  id: 'cursor',
  name: 'Cursor',
  kind: 'statuspage',
  pageUrl: 'https://status.cursor.com',
};

const PHAXIO: ServiceConfig = {
  id: 'status.phaxio.com',
  name: 'Phaxio',
  kind: 'statuspage',
  pageUrl: 'https://status.phaxio.com',
};

/** SYNTHETIC: the real capture with Actions set to a documented outage value. */
function githubWith(status: string, incidents: unknown[] = []): string {
  const summary = JSON.parse(GITHUB_OPERATIONAL) as {
    components: { name: string; status: string }[];
    incidents: unknown[];
  };
  const actions = summary.components.find((component) => component.name === 'Actions');
  if (actions === undefined) throw new Error('No Actions component in the fixture');
  actions.status = status;
  summary.incidents = incidents;
  return JSON.stringify(summary);
}

const GITHUB: ServiceConfig = {
  id: 'github',
  name: 'GitHub',
  kind: 'statuspage',
  pageUrl: 'https://www.githubstatus.com',
};

const ok = (
  body: string,
  etag: string | null = null,
): Extract<FetchOutcome, { kind: 'response' }> => ({
  kind: 'response',
  status: 200,
  etag,
  url: apiUrl(GITHUB),
  body,
});
const failed: FetchOutcome = { kind: 'error', message: 'connection reset' };

function run(
  outcomes: readonly FetchOutcome[],
  from: ServiceState = INITIAL_SERVICE,
): ServiceState {
  return outcomes.reduce((state, outcome) => applyFetch(GITHUB, state, outcome, 0, noJitter), from);
}

describe('DEFAULT_SERVICES', () => {
  it('only lists services whose status page is https', () => {
    for (const service of DEFAULT_SERVICES) expect(service.pageUrl).toMatch(/^https:\/\//);
  });
});

describe('apiUrl', () => {
  it('points at the summary behind the page, whatever the trailing slash', () => {
    expect(apiUrl(GITHUB)).toBe('https://www.githubstatus.com/api/v2/summary.json');
    expect(apiUrl({ ...GITHUB, pageUrl: 'https://www.githubstatus.com/' })).toBe(
      'https://www.githubstatus.com/api/v2/summary.json',
    );
  });
});

describe('applyFetch', () => {
  it('reads the real capture as operational and schedules the next poll', () => {
    const state = applyFetch(
      GITHUB,
      INITIAL_SERVICE,
      ok(GITHUB_OPERATIONAL, '"v1"'),
      1000,
      noJitter,
    );
    expect(displayLevel(state)).toBe('operational');
    expect(state.etag).toBe('"v1"');
    expect(state.nextAt).toBe(1000 + POLL_INTERVAL);
  });

  it('adds a little jitter on top of the poll interval, never less than it', () => {
    const state = applyFetch(
      GITHUB,
      INITIAL_SERVICE,
      ok(GITHUB_OPERATIONAL, '"v1"'),
      1000,
      () => 0.999999,
    );
    expect(state.nextAt).toBe(1000 + POLL_INTERVAL + POLL_JITTER - 1);
  });

  it('dates the reading, and keeps the date through a failure', () => {
    const read = applyFetch(GITHUB, INITIAL_SERVICE, ok(GITHUB_OPERATIONAL), 5_000, noJitter);
    expect(read.checkedAt).toBe(5_000);
    expect(applyFetch(GITHUB, read, failed, 9_000, noJitter).checkedAt).toBe(5_000);
    expect(INITIAL_SERVICE.checkedAt).toBe(0);
  });

  it('keeps the reading on a 304, which is what sending the ETag earns', () => {
    const first = run([ok(GITHUB_OPERATIONAL, '"v1"')]);
    const state = run([{ kind: 'response', status: 304, etag: null, url: '', body: '' }], first);
    expect(state.snapshot).toBe(first.snapshot);
    expect(state.failures).toBe(0);
  });

  it('keeps the last reading through one failure, then goes unknown', () => {
    expect(displayLevel(run([ok(GITHUB_OPERATIONAL), failed]))).toBe('operational');
    expect(displayLevel(run([ok(GITHUB_OPERATIONAL), failed, failed]))).toBe('unknown');
  });

  it('treats an error page, a non-200 or a login page as a failure, not as data', () => {
    const htmlPage = ok('<!doctype html><title>Sign in</title>');
    expect(run([htmlPage]).failures).toBe(1);
    expect(run([{ ...ok(GITHUB_OPERATIONAL), status: 503 }]).failures).toBe(1);
  });

  it('is unknown, not green, when the very first fetch fails', () => {
    expect(displayLevel(run([failed]))).toBe('unknown');
  });

  it('is null (checking) before anything has come back', () => {
    expect(displayLevel(INITIAL_SERVICE)).toBeNull();
  });
});

describe('isDue and backoff', () => {
  it('is due immediately at first', () => {
    expect(isDue(INITIAL_SERVICE, 0)).toBe(true);
  });

  it('backs off by doubling, capped', () => {
    expect(backoff(1)).toBe(POLL_INTERVAL);
    expect(backoff(2)).toBe(2 * POLL_INTERVAL);
    expect(backoff(3)).toBe(4 * POLL_INTERVAL);
    expect(backoff(50)).toBe(MAX_BACKOFF);
  });

  it('schedules a failing service by the backoff', () => {
    const state = applyFetch(GITHUB, run([failed]), failed, 10_000, noJitter);
    expect(state.nextAt).toBe(10_000 + backoff(2));
  });
});

describe('serviceAlert, against the real Cursor incident', () => {
  const state = applyFetch(
    CURSOR,
    INITIAL_SERVICE,
    { kind: 'response', status: 200, etag: null, url: apiUrl(CURSOR), body: CURSOR_INCIDENT },
    0,
  );

  it('pops up with the incident, keyed on it, linking the status page', () => {
    expect(serviceAlert(CURSOR, state)).toEqual({
      key: 'service:cursor:degraded:bfcck6qks18q',
      group: 'service:cursor',
      level: 'degraded',
      incidents: ['bfcck6qks18q'],
      title: 'Cursor: degraded',
      detail: 'Investigating service degradation — Grok Bot',
      link: { label: 'View status page', url: 'https://status.cursor.com' },
    });
  });

  it('says nothing for someone who only watches the IDE', () => {
    const narrowed = { ...CURSOR, components: ['IDE'] };
    const ideOnly = applyFetch(
      narrowed,
      INITIAL_SERVICE,
      { kind: 'response', status: 200, etag: null, url: apiUrl(CURSOR), body: CURSOR_INCIDENT },
      0,
    );
    expect(serviceAlert(narrowed, ideOnly)).toBeNull();
  });
});

describe('serviceAlert (synthetic outage variants of the real capture)', () => {
  it('says nothing while the service is fine', () => {
    expect(serviceAlert(GITHUB, run([ok(GITHUB_OPERATIONAL)]))).toBeNull();
  });

  it('names the level, says what is affected, and links the status page', () => {
    const alert = serviceAlert(GITHUB, run([ok(githubWith('major_outage'))]));
    expect(alert).toEqual({
      key: 'service:github:major',
      group: 'service:github',
      level: 'major',
      incidents: [],
      title: 'GitHub: major outage',
      detail: 'Actions',
      link: { label: 'View status page', url: 'https://www.githubstatus.com' },
    });
  });

  it('prefers the incident name, and keys on the incident so a new one pops again', () => {
    const body = githubWith('partial_outage', [
      { id: 'inc1', name: 'Delayed Actions jobs', impact: 'minor' },
    ]);
    const alert = serviceAlert(GITHUB, run([ok(body)]));
    expect(alert?.detail).toBe('Delayed Actions jobs');
    expect(alert?.key).toBe('service:github:partial:inc1');
  });

  it('does not pop for maintenance, or for a page it cannot read', () => {
    expect(serviceAlert(GITHUB, run([ok(githubWith('under_maintenance'))]))).toBeNull();
    expect(serviceAlert(GITHUB, run([ok(GITHUB_OPERATIONAL), failed, failed]))).toBeNull();
  });
});

describe('sightService', () => {
  const group = 'service:github';

  it('sees a service in trouble, with its alert, its name and when it was read', () => {
    const state = applyFetch(
      GITHUB,
      INITIAL_SERVICE,
      ok(githubWith('major_outage')),
      7_000,
      noJitter,
    );
    expect(sightService(GITHUB, state)).toEqual({
      kind: 'bad',
      alert: serviceAlert(GITHUB, state),
      subject: 'GitHub',
      readAt: 7_000,
    });
  });

  it('sees the real all-green capture as fine', () => {
    expect(sightService(GITHUB, run([ok(GITHUB_OPERATIONAL)]))).toEqual({ kind: 'fine', group });
  });

  it('does not take maintenance for an all-clear', () => {
    expect(sightService(GITHUB, run([ok(githubWith('under_maintenance'))]))).toEqual({
      kind: 'maintenance',
      group,
    });
  });

  it('is blind before the first answer, and never fine', () => {
    expect(sightService(GITHUB, INITIAL_SERVICE)).toEqual({ kind: 'blind', group });
  });

  it('keeps the last reading through one failed fetch, then goes blind', () => {
    const outage = ok(githubWith('major_outage'));
    expect(sightService(GITHUB, run([outage, failed])).kind).toBe('bad');
    expect(sightService(GITHUB, run([outage, failed, failed]))).toEqual({ kind: 'blind', group });
  });

  it('is blind, not fine, for a page that parses but says nothing it knows', () => {
    const body = githubWith('some_future_status');
    expect(sightService(GITHUB, run([ok(body)]))).toEqual({ kind: 'blind', group });
  });

  it('dates a reading by the fetch that made it, not by the check that repeated it', () => {
    const read = applyFetch(
      GITHUB,
      INITIAL_SERVICE,
      ok(githubWith('major_outage')),
      1_000,
      noJitter,
    );
    const failedOnce = applyFetch(GITHUB, read, failed, 99_000, noJitter);
    const seen = sightService(GITHUB, failedOnce);
    expect(seen.kind === 'bad' && seen.readAt).toBe(1_000);
  });
});

describe('serviceSubtitle', () => {
  it('says nothing for a healthy service', () => {
    expect(serviceSubtitle(run([ok(GITHUB_OPERATIONAL)]), true)).toBeNull();
  });

  it('explains why a service is unknown', () => {
    expect(serviceSubtitle(run([failed, failed]), true)).toBe('connection reset');
  });

  it('stays quiet while offline, where the Internet row already explains it', () => {
    expect(serviceSubtitle(run([failed, failed]), false)).toBeNull();
  });
});

describe('rowView', () => {
  const green = run([ok(GITHUB_OPERATIONAL)]);

  it('shows the level while online', () => {
    expect(rowView(green, 'online')).toEqual({
      state: 'operational',
      label: 'operational',
      subtitle: null,
    });
  });

  it('is on hold while offline or behind a portal', () => {
    expect(rowView(green, 'offline')).toMatchObject({ state: 'hold', label: 'on hold' });
    expect(rowView(green, 'portal')).toMatchObject({ state: 'hold', label: 'on hold' });
  });

  it('is checking, not on hold, while the connection is still being checked', () => {
    expect(rowView(INITIAL_SERVICE, 'checking')).toMatchObject({
      state: 'checking',
      label: 'checking…',
    });
  });

  it('says what is affected under a service in trouble', () => {
    expect(rowView(run([ok(githubWith('major_outage'))]), 'online')).toEqual({
      state: 'major',
      label: 'major outage',
      subtitle: 'Actions',
    });
  });

  it('names the degraded component when the page has no open incident', () => {
    const state = applyFetch(
      PHAXIO,
      INITIAL_SERVICE,
      { kind: 'response', status: 200, etag: null, url: apiUrl(PHAXIO), body: PHAXIO_DEGRADED },
      0,
    );

    expect(rowView(state, 'online')).toEqual({
      state: 'degraded',
      label: 'degraded',
      subtitle: 'Outbound Faxing',
    });
    expect(serviceAlert(PHAXIO, state)?.detail).toBe('Outbound Faxing');
  });
});

describe('sortByUrgency', () => {
  const row = (id: string, state: RowView['state']) => ({
    id,
    view: { state, label: '', subtitle: null },
  });

  it('brings a real outage above the services that are fine', () => {
    const rows = [row('a', 'operational'), row('b', 'major'), row('c', 'operational')];
    expect(sortByUrgency(rows).map((r) => r.id)).toEqual(['b', 'a', 'c']);
  });

  it('orders several problems worst first', () => {
    const rows = [row('a', 'degraded'), row('b', 'major'), row('c', 'partial')];
    expect(sortByUrgency(rows).map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });

  it('keeps configured order among ties, including every healthy row', () => {
    const rows = [row('a', 'operational'), row('b', 'operational'), row('c', 'operational')];
    expect(sortByUrgency(rows).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('does not let "checking" or "hold" jump the queue ahead of a real outage', () => {
    const rows = [row('a', 'checking'), row('b', 'major'), row('c', 'hold')];
    expect(sortByUrgency(rows).map((r) => r.id)).toEqual(['b', 'a', 'c']);
  });

  it('ranks unknown above operational but below a known outage', () => {
    const rows = [row('a', 'major'), row('b', 'unknown'), row('c', 'operational')];
    expect(sortByUrgency(rows).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });
});
