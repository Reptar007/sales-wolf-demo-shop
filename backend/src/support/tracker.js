/**
 * The support tracker client: files a shopper's problem report as a ticket in
 * WolfMart's OWN Linear workspace, on the Support team.
 *
 * Why this is not a breach of the isolation rule (README, "The one rule"): the
 * rule is about the internal SE toolkit and its credentials. This talks to a
 * separate, demo-only Linear workspace that holds nothing but demo tickets, with
 * its own key under its own variable name (SUPPORT_TRACKER_TOKEN). The internal
 * toolkit's tracker key must never be set on this app, and the isolation guard
 * still fails the build if that variable name appears here.
 *
 * Behind a factory so tests inject a fake and never touch the network (same
 * pattern as commerce/stripe.js). Uses global fetch, which the egress allowlist
 * (security/egress.js) restricts to api.linear.app for this purpose.
 */

const ENDPOINT = 'https://api.linear.app/graphql';
const TIMEOUT_MS = 15_000;

/** The label every shopper-filed ticket carries; the coverage loop filters on it. */
export const SOURCE_LABEL = 'customer-reported';
/** The label group holding one label per storefront area. */
export const AREA_GROUP = 'Area';
export const AREAS = Object.freeze([
  'Catalog',
  'Search',
  'Cart',
  'Checkout',
  'Promotions',
  'Account',
]);

export class TrackerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TrackerError';
  }
}

/**
 * Every connection is bounded on purpose. Linear scores a query by multiplying
 * nested page sizes and rejects anything over 10,000 points; left at their
 * defaults (50 teams, each with 50 statuses and 250 labels) this one scored
 * about 32,000 and every report failed.
 */
const TEAM_QUERY = `
  query SupportTeam($key: String!) {
    teams(first: 1, filter: { key: { eq: $key } }) {
      nodes {
        id
        key
        states(first: 50) { nodes { id name type } }
        labels(first: 100) { nodes { id name parent { name } } }
      }
    }
  }
`;

const CREATE_MUTATION = `
  mutation FileReport($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success
      issue { id identifier }
    }
  }
`;

async function graphql(token, query, variables) {
  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: token },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new TrackerError(`request failed: ${error?.cause?.message ?? error.message}`);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok || body?.errors?.length) {
    const reason = body?.errors?.map((e) => e.message).join('; ') || `HTTP ${response.status}`;
    throw new TrackerError(reason);
  }
  return body.data;
}

/** The real client. `teamKey` is the Linear team identifier, e.g. SUP. */
export function createLinearTracker({ token, teamKey }) {
  let team; // resolved once: the team, its Triage status, and its label ids

  async function resolveTeam() {
    if (team) return team;
    const data = await graphql(token, TEAM_QUERY, { key: teamKey });
    const node = data?.teams?.nodes?.[0];
    if (!node) throw new TrackerError(`team ${teamKey} not found`);

    const labels = node.labels?.nodes ?? [];
    const areaIds = {};
    for (const area of AREAS) {
      const inGroup = labels.find((l) => l.name === area && l.parent?.name === AREA_GROUP);
      const match = inGroup ?? labels.find((l) => l.name === area);
      if (match) areaIds[area] = match.id;
    }
    team = {
      id: node.id,
      // Tickets made with a member's key skip Triage by default, so the status
      // is set explicitly. Absent (Triage turned off), Linear picks the default.
      triageStateId: node.states?.nodes?.find((s) => s.type === 'triage')?.id ?? null,
      sourceLabelId: labels.find((l) => l.name === SOURCE_LABEL)?.id ?? null,
      areaIds,
    };
    return team;
  }

  return {
    /** Files one ticket; returns { reference } such as "SUP-12". */
    async fileReport({ title, description, area }) {
      const t = await resolveTeam();
      const labelIds = [t.sourceLabelId, t.areaIds[area]].filter(Boolean);
      const input = { teamId: t.id, title, description, labelIds };
      if (t.triageStateId) input.stateId = t.triageStateId;
      const data = await graphql(token, CREATE_MUTATION, { input });
      const issue = data?.issueCreate?.issue;
      if (!data?.issueCreate?.success || !issue) throw new TrackerError('ticket was not created');
      return { reference: issue.identifier };
    },
  };
}

function defaultFactory() {
  const token = process.env.SUPPORT_TRACKER_TOKEN?.trim();
  if (!token) return null;
  const teamKey = process.env.SUPPORT_TRACKER_TEAM?.trim() || 'SUP';
  return createLinearTracker({ token, teamKey });
}

let factory = defaultFactory;
let cached;

/** Returns the tracker, or null when no token is configured. */
export function getTracker() {
  if (cached === undefined) cached = factory() ?? null;
  return cached;
}

/** Tests: swap in a fake tracker factory. Pass nothing to restore the real one. */
export function setTrackerFactory(next) {
  factory = next ?? defaultFactory;
  cached = undefined;
}
