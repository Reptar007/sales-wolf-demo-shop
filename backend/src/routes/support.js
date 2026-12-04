/**
 * "Report a problem": a shopper describes what went wrong and it becomes a
 * ticket on the Support team (support/tracker.js).
 *
 *   GET  /config   whether the form should show at all.
 *   POST /reports  files the ticket; answers with its reference (e.g. SUP-12).
 *
 * With no SUPPORT_TRACKER_TOKEN (CI, local without a key) the form stays hidden
 * and POST answers 503, the same way the wallet buttons behave without Stripe.
 *
 * This is a public, unauthenticated form that writes to a third party, so it is
 * limited twice: per visitor IP, and a ceiling on the whole site per day.
 */

import express from 'express';
import { HttpError, badRequest, requireString } from '../http/errors.js';
import { createLimiter } from '../http/rateLimit.js';
import { AREAS, getTracker } from '../support/tracker.js';

const router = express.Router();

const perVisitor = createLimiter({ windowMs: 10 * 60 * 1000, max: 5 });
const DAY_MS = 24 * 60 * 60 * 1000;
const siteWide = createLimiter({ windowMs: DAY_MS, max: 60 });

/** Tests: clear both limits between cases. */
export function resetSupportLimits() {
  perVisitor.reset();
  siteWide.reset();
}

const DISABLED = () =>
  new HttpError(503, 'SUPPORT_DISABLED', 'Problem reports aren’t set up here.');

/**
 * Only same-site paths. The query string is dropped everywhere but search,
 * because elsewhere it can carry a password reset token.
 */
function cleanPath(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().slice(0, 200);
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  const [path] = value.split(/[?#]/);
  return path === '/search' ? value.split('#')[0] : path;
}

/** One line, no markdown control characters, so a title can't restyle the ticket. */
const oneLine = (text) =>
  text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[`*_#[\]<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Quoted, so the shopper's words read as theirs and never as ticket structure. */
const quote = (text) =>
  text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');

/** requireString, with messages written for a shopper rather than an API caller. */
function field(body, name, max, missing) {
  const value = requireString(body, name, { max: Infinity, optional: true });
  if (!value) throw badRequest(missing, { field: name });
  if (value.length > max) throw badRequest(`Keep this under ${max} characters.`, { field: name });
  return value;
}

function ticketFor({ summary, details, area, page, signedIn }) {
  const lines = [
    'Filed from the WolfMart storefront by a shopper. The text below is the shopper’s own words.',
    '',
    '**What happened**',
    '',
    quote(details),
    '',
    `- **Area:** ${area}`,
  ];
  if (page) lines.push(`- **Page:** \`${page.replaceAll('`', '')}\``);
  lines.push(`- **Signed in:** ${signedIn ? 'yes' : 'no'}`);
  return { title: oneLine(summary), description: lines.join('\n'), area };
}

router.get('/config', (req, res) => {
  res.json({ enabled: Boolean(getTracker()), areas: AREAS });
});

router.post('/reports', async (req, res) => {
  const tracker = getTracker();
  if (!tracker) throw DISABLED();

  const summary = field(req.body, 'summary', 120, 'Add a short summary.');
  const details = field(req.body, 'details', 2000, 'Tell us what happened.');
  const area = field(req.body, 'area', 40, 'Choose what you were doing.');
  if (!AREAS.includes(area)) throw badRequest('Choose what you were doing.', { field: 'area' });
  if (!oneLine(summary)) throw badRequest('Add a short summary.', { field: 'summary' });

  // Counted after validation, so a mistyped form doesn't use up a shopper's tries.
  const visitor = perVisitor.hit(req.ip);
  if (!visitor.ok) {
    res.setHeader('Retry-After', Math.ceil(visitor.retryAfterMs / 1000));
    throw new HttpError(
      429,
      'RATE_LIMITED',
      'You’ve sent a few reports already. Give us a little while.',
    );
  }
  if (!siteWide.hit('all').ok) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      'We’ve had a lot of reports today. Please try again tomorrow.',
    );
  }

  let filed;
  try {
    filed = await tracker.fileReport(
      ticketFor({
        summary,
        details,
        area,
        page: cleanPath(req.body?.page),
        signedIn: Boolean(req.user),
      }),
    );
  } catch (error) {
    console.error('[support] could not file report:', error.message);
    throw new HttpError(
      502,
      'SUPPORT_PROVIDER',
      'We couldn’t send your report just now. Please try again.',
    );
  }
  res.status(201).json({ reference: filed.reference });
});

export default router;
