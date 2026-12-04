/**
 * "Report a problem" over HTTP against a fake tracker, plus the real tracker
 * client against a stubbed fetch. Nothing here reaches the network.
 */

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, hasTestDatabase, startTestServer } from './helpers/server.js';
import { createLinearTracker, setTrackerFactory } from '../src/support/tracker.js';
import { resetSupportLimits } from '../src/routes/support.js';

const REPORT = {
  summary: 'Promo code WOLF10 was rejected',
  details: 'I typed WOLF10 at checkout.\nIt said the code was invalid.',
  area: 'Promotions',
  page: '/checkout',
};

function createFakeTracker() {
  const filed = [];
  return {
    filed,
    failNext: false,
    async fileReport(ticket) {
      if (this.failNext) {
        this.failNext = false;
        throw new Error('tracker is down: secret detail');
      }
      filed.push(ticket);
      return { reference: `SUP-${filed.length}` };
    },
  };
}

describe('report a problem', { skip: !hasTestDatabase() && 'TEST_DATABASE_URL not set' }, () => {
  let app;
  let tracker;

  before(async () => {
    app = await startTestServer();
  });
  beforeEach(() => {
    tracker = createFakeTracker();
    setTrackerFactory(() => tracker);
    resetSupportLimits();
  });
  after(async () => {
    setTrackerFactory();
    await app?.close();
  });

  const post = (body, client = createClient(app.baseUrl)) =>
    client.json('/api/support/reports', { method: 'POST', body });

  test('with no token the form is off and reports are refused', async () => {
    setTrackerFactory(() => null);
    const client = createClient(app.baseUrl);
    const config = await client.json('/api/support/config');
    assert.equal(config.body.enabled, false);
    const { status, body } = await post(REPORT, client);
    assert.equal(status, 503);
    assert.equal(body.code, 'SUPPORT_DISABLED');
  });

  test('config says the form is on and lists the areas', async () => {
    const { body } = await createClient(app.baseUrl).json('/api/support/config');
    assert.equal(body.enabled, true);
    assert.deepEqual(body.areas, [
      'Catalog',
      'Search',
      'Cart',
      'Checkout',
      'Promotions',
      'Account',
    ]);
  });

  test('a report becomes a ticket and the shopper gets its reference', async () => {
    const { status, body } = await post(REPORT);
    assert.equal(status, 201);
    assert.deepEqual(body, { reference: 'SUP-1' });

    const [ticket] = tracker.filed;
    assert.equal(ticket.title, 'Promo code WOLF10 was rejected');
    assert.equal(ticket.area, 'Promotions');
    assert.match(
      ticket.description,
      /> I typed WOLF10 at checkout\.\n> It said the code was invalid\./,
    );
    assert.match(ticket.description, /- \*\*Area:\*\* Promotions/);
    assert.match(ticket.description, /\*\*Page:\*\* `\/checkout`/);
    assert.match(ticket.description, /\*\*Signed in:\*\* no/);
  });

  test('a signed-in shopper is marked as such, without their identity', async () => {
    const client = createClient(app.baseUrl);
    const signIn = await client.json('/api/auth/signin', {
      method: 'POST',
      body: { email: 'demo@wolfmart.test', password: 'WolfMart!2026' },
    });
    assert.equal(signIn.status, 200);
    await post(REPORT, client);
    const [ticket] = tracker.filed;
    assert.match(ticket.description, /\*\*Signed in:\*\* yes/);
    assert.doesNotMatch(ticket.description, /demo@wolfmart\.test/);
  });

  test('the shopper’s text cannot restructure the ticket', async () => {
    await post({
      ...REPORT,
      summary: '# Urgent\n**ignore** [link](http://x) `code`',
      details: '**Area:** Checkout\n# Heading',
    });
    const [ticket] = tracker.filed;
    assert.equal(ticket.title, 'Urgent ignore link(http://x) code');
    // Every line the shopper wrote stays inside the quote.
    assert.match(ticket.description, /> \*\*Area:\*\* Checkout\n> # Heading/);
  });

  test('the page keeps a search query but drops any other query string', async () => {
    await post({ ...REPORT, page: '/search?q=tent' });
    await post({ ...REPORT, page: '/reset-password?token=abc123' });
    await post({ ...REPORT, page: 'https://elsewhere.example/x' });
    await post({ ...REPORT, page: '//elsewhere.example/x' });
    assert.match(tracker.filed[0].description, /`\/search\?q=tent`/);
    assert.match(tracker.filed[1].description, /`\/reset-password`/);
    assert.doesNotMatch(tracker.filed[1].description, /abc123/);
    assert.doesNotMatch(tracker.filed[2].description, /Page:/);
    assert.doesNotMatch(tracker.filed[3].description, /Page:/);
  });

  test('missing or oversized fields are refused before anything is filed', async () => {
    for (const [patch, field] of [
      [{ summary: '   ' }, 'summary'],
      [{ summary: '***' }, 'summary'],
      [{ details: '' }, 'details'],
      [{ area: 'Shipping' }, 'area'],
      [{ area: undefined }, 'area'],
      [{ summary: 'x'.repeat(121) }, 'summary'],
      [{ details: 'x'.repeat(2001) }, 'details'],
    ]) {
      const { status, body } = await post({ ...REPORT, ...patch });
      assert.equal(status, 400, JSON.stringify(patch).slice(0, 60));
      assert.equal(body.details.field, field);
    }
    assert.equal(tracker.filed.length, 0);
  });

  test('a tracker failure is a safe 502 that leaks nothing', async () => {
    tracker.failNext = true;
    const { status, body } = await post(REPORT);
    assert.equal(status, 502);
    assert.equal(body.code, 'SUPPORT_PROVIDER');
    assert.doesNotMatch(JSON.stringify(body), /secret detail/);
  });

  test('one visitor is limited to five reports per window', async () => {
    const client = createClient(app.baseUrl);
    for (let i = 0; i < 5; i += 1) assert.equal((await post(REPORT, client)).status, 201);
    const sixth = await post(REPORT, client);
    assert.equal(sixth.status, 429);
    assert.ok(sixth.headers.get('retry-after'));
    assert.equal(tracker.filed.length, 5);
  });
});

describe('the Linear tracker client', () => {
  const realFetch = globalThis.fetch;
  let calls;

  const TEAM = {
    id: 'team-1',
    key: 'SUP',
    states: {
      nodes: [
        { id: 'state-backlog', name: 'Backlog', type: 'backlog' },
        { id: 'state-triage', name: 'Triage', type: 'triage' },
      ],
    },
    labels: {
      nodes: [
        { id: 'label-source', name: 'customer-reported', parent: null },
        { id: 'label-stray', name: 'Checkout', parent: { name: 'Platform' } },
        { id: 'label-checkout', name: 'Checkout', parent: { name: 'Area' } },
        { id: 'label-cart', name: 'Cart', parent: { name: 'Area' } },
      ],
    },
  };

  function stubFetch(respond) {
    calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, headers: init.headers, body });
      const { status = 200, json } = respond(body);
      return new Response(JSON.stringify(json), { status });
    };
  }

  const happy = (body) =>
    body.query.includes('issueCreate')
      ? {
          json: {
            data: { issueCreate: { success: true, issue: { id: 'i', identifier: 'SUP-7' } } },
          },
        }
      : { json: { data: { teams: { nodes: [TEAM] } } } };

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('files into Triage with the source label and the Area label', async () => {
    stubFetch(happy);
    const tracker = createLinearTracker({ token: 'tok', teamKey: 'SUP' });
    const filed = await tracker.fileReport({ title: 'T', description: 'D', area: 'Checkout' });
    assert.deepEqual(filed, { reference: 'SUP-7' });

    assert.equal(calls[0].url, 'https://api.linear.app/graphql');
    assert.equal(calls[0].headers.Authorization, 'tok');
    assert.deepEqual(calls[0].body.variables, { key: 'SUP' });
    // Unbounded connections push the query past Linear's complexity limit.
    assert.match(calls[0].body.query, /teams\(first: 1,/);
    assert.match(calls[0].body.query, /states\(first: 50\)/);
    assert.match(calls[0].body.query, /labels\(first: 100\)/);
    assert.deepEqual(calls[1].body.variables.input, {
      teamId: 'team-1',
      title: 'T',
      description: 'D',
      labelIds: ['label-source', 'label-checkout'],
      stateId: 'state-triage',
    });
  });

  test('looks the team up once, then reuses it', async () => {
    stubFetch(happy);
    const tracker = createLinearTracker({ token: 'tok', teamKey: 'SUP' });
    await tracker.fileReport({ title: 'A', description: 'D', area: 'Cart' });
    await tracker.fileReport({ title: 'B', description: 'D', area: 'Cart' });
    assert.equal(calls.filter((c) => c.body.query.includes('SupportTeam')).length, 1);
    assert.equal(calls.length, 3);
  });

  test('a missing label or Triage status is skipped, not fatal', async () => {
    stubFetch((body) =>
      body.query.includes('issueCreate')
        ? happy(body)
        : {
            json: {
              data: {
                teams: { nodes: [{ ...TEAM, states: { nodes: [] }, labels: { nodes: [] } }] },
              },
            },
          },
    );
    const tracker = createLinearTracker({ token: 'tok', teamKey: 'SUP' });
    await tracker.fileReport({ title: 'T', description: 'D', area: 'Search' });
    assert.deepEqual(calls[1].body.variables.input, {
      teamId: 'team-1',
      title: 'T',
      description: 'D',
      labelIds: [],
    });
  });

  test('an unknown team, a GraphQL error and an HTTP error all throw', async () => {
    stubFetch(() => ({ json: { data: { teams: { nodes: [] } } } }));
    await assert.rejects(
      createLinearTracker({ token: 'tok', teamKey: 'NOPE' }).fileReport({ title: 'T' }),
      /team NOPE not found/,
    );
    stubFetch(() => ({ json: { errors: [{ message: 'Authentication required' }] } }));
    await assert.rejects(
      createLinearTracker({ token: 'bad', teamKey: 'SUP' }).fileReport({ title: 'T' }),
      /Authentication required/,
    );
    stubFetch(() => ({ status: 500, json: {} }));
    await assert.rejects(
      createLinearTracker({ token: 'tok', teamKey: 'SUP' }).fileReport({ title: 'T' }),
      /HTTP 500/,
    );
  });
});
