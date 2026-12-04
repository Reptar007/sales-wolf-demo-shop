import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Field from '../components/Field.jsx';
import { useApi } from '../hooks/useApi.js';
import { api } from '../lib/api.js';
import NotFoundPage from './NotFoundPage.jsx';

/** Only same-site paths, so ?from= can't put another site's address in a ticket. */
function safeFrom(params) {
  const from = params.get('from');
  return from && from.startsWith('/') && !from.startsWith('//') ? from : null;
}

/** A sensible first guess at what the shopper was doing, from where they came from. */
export function areaForPath(path) {
  if (!path) return '';
  if (/^\/(checkout|order\/)/.test(path)) return 'Checkout';
  if (path.startsWith('/cart')) return 'Cart';
  if (path.startsWith('/search')) return 'Search';
  if (/^\/(c|p)\//.test(path)) return 'Catalog';
  if (/^\/(account|signin|signup|forgot-password|reset-password)/.test(path)) return 'Account';
  return '';
}

const AREA_LABELS = {
  Catalog: 'Browsing products',
  Search: 'Searching',
  Cart: 'Using my cart',
  Checkout: 'Checking out or viewing an order',
  Promotions: 'Using a promo code',
  Account: 'Signing in or managing my account',
};

const fieldError = (error, field) => (error?.details?.field === field ? error.message : undefined);

export default function ReportProblemPage() {
  const [params] = useSearchParams();
  const from = safeFrom(params);
  const config = useApi('/support/config');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reference, setReference] = useState(null);

  if (config.loading) return null;
  if (!config.data?.enabled) return <NotFoundPage />;

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const filed = await api('/support/reports', {
        method: 'POST',
        body: {
          summary: form.get('summary'),
          details: form.get('details'),
          area: form.get('area'),
          page: from ?? undefined,
        },
      });
      setReference(filed.reference);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  if (reference) {
    return (
      <section className="page page--narrow empty-state">
        <h1>Thanks, we’re on it</h1>
        <p className="alert alert--success" role="status">
          Your report was sent to our support team. Reference{' '}
          <strong data-testid="report-reference">{reference}</strong>.
        </p>
        <Link className="button" to={from ?? '/'}>
          Back to where you were
        </Link>
      </section>
    );
  }

  const fieldNames = ['summary', 'details', 'area'];
  return (
    <section className="page page--narrow">
      <h1>Report a problem</h1>
      <p className="muted">Something not working? Tell us what happened and we’ll look into it.</p>
      <form className="form panel" onSubmit={submit} noValidate>
        {error && !fieldNames.includes(error.details?.field) && (
          <p className="alert alert--error" role="alert">
            {error.message}
          </p>
        )}
        <Field
          label="What were you doing?"
          name="area"
          as="select"
          defaultValue={areaForPath(from)}
          error={fieldError(error, 'area')}
        >
          <option value="">Choose one…</option>
          {(config.data.areas ?? []).map((area) => (
            <option key={area} value={area}>
              {AREA_LABELS[area] ?? area}
            </option>
          ))}
        </Field>
        <Field
          label="Summary"
          name="summary"
          maxLength={120}
          placeholder="e.g. My promo code was rejected"
          error={fieldError(error, 'summary')}
        />
        <Field
          label="What happened?"
          name="details"
          as="textarea"
          rows={6}
          maxLength={2000}
          hint="What you expected, and what you saw instead."
          error={fieldError(error, 'details')}
        />
        {from && (
          <p className="muted">
            We’ll include the page you came from: <code>{from}</code>
          </p>
        )}
        <button className="button button--block" type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Send report'}
        </button>
      </form>
    </section>
  );
}
