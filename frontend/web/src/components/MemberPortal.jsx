import React, { useEffect, useMemo, useState } from 'react';
import { QrCode, CreditCard, Receipt, Snowflake, Flame, MapPin, Clock, AlertCircle, CheckCircle2, Loader2, ExternalLink } from 'lucide-react';
import { fetchMemberPortal, submitFreezeRequest } from '../api';

// Member-facing portal reached through a magic link shared by staff
// (/member?token=SFKMP_xxx). The token is the credential — no sign-in. It shows
// the member's plan, receipts and gym info, and lets them request a freeze.
// Renewals stay at the front desk for now (no online gateway yet).

function formatCurrency(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  return `₹${value.toLocaleString('en-IN')}`;
}

function formatDate(dateStr) {
  if (!dateStr) return '—';
  try {
    const d = new Date(`${String(dateStr).replace(' ', 'T')}Z`);
    if (isNaN(d)) return String(dateStr).split(' ')[0];
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return String(dateStr).split(' ')[0] || '—';
  }
}

function daysLeft(expiryDate) {
  if (!expiryDate) return null;
  const exp = new Date(`${expiryDate}T23:59:59+05:30`).getTime();
  if (Number.isNaN(exp)) return null;
  return Math.ceil((exp - Date.now()) / 86400000);
}

export default function MemberPortal() {
  const token = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('token') || '';
  }, []);

  useEffect(() => {
    document.title = 'Member Portal · Samrat Fitness King';
  }, []);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [invalid, setInvalid] = useState(null);
  const [freezeState, setFreezeState] = useState({ submitting: false, done: false, error: '' });

  const load = () => {
    setLoading(true);
    setInvalid(null);
    fetchMemberPortal(token)
      .then((res) => {
        if (res.success) setData(res);
        else setInvalid(res.error || 'This member link is invalid or has expired.');
      })
      .catch(() => setInvalid('Network error. Please check your connection and try again.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (token) load();
    else setLoading(false);
  }, []);

  const membership = data?.membership || null;
  const msDaysLeft = membership ? daysLeft(membership.expiry_date) : null;
  const isFrozen = membership?.status === 'Frozen';

  const handleFreeze = async (e) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const payload = {
      startDate: String(form.get('startDate') || ''),
      days: Number(form.get('days')),
      reason: String(form.get('reason') || '')
    };
    setFreezeState({ submitting: true, done: false, error: '' });
    try {
      const res = await submitFreezeRequest(token, payload);
      if (res.success) {
        setFreezeState({ submitting: false, done: true, error: '' });
        load();
      } else {
        setFreezeState({ submitting: false, done: false, error: res.error || 'Could not submit the request.' });
      }
    } catch {
      setFreezeState({ submitting: false, done: false, error: 'Network error. Please try again.' });
    }
  };

  const todayYmd = useMemo(() => {
    // Default the freeze start to "today in India" (the gym's timezone).
    const ist = new Date(Date.now() + 5.5 * 3600000);
    return ist.toISOString().slice(0, 10);
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-b from-slate-950 via-slate-950 to-slate-900 text-slate-100">
      <header className="flex items-center justify-between px-5 py-4">
        <div className="flex items-center gap-2">
          <div className="grid h-9 w-9 place-items-center rounded-xl border border-amber-500/30 bg-amber-500/20 text-amber-400">
            <QrCode className="h-5 w-5" />
          </div>
          <span className="text-sm font-extrabold tracking-wide text-white">
            SAMRAT <span className="text-amber-400">FITNESS KING</span>
          </span>
        </div>
        <a href="/" className="text-xs font-medium text-slate-400 transition-colors hover:text-amber-300">
          Staff sign-in
        </a>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 px-5 pb-10">
        {loading ? (
          <div className="flex h-48 items-center justify-center">
            <Loader2 className="h-7 w-7 animate-spin text-amber-400" />
          </div>
        ) : !token || invalid ? (
          <InvalidLink message={invalid} />
        ) : (
          <div className="space-y-4">
            <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 shadow-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Welcome back,</p>
              <h1 className="mt-0.5 text-2xl font-extrabold text-white">{data.member.name}</h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className={`inline-flex px-2.5 py-0.5 text-[11px] font-bold rounded-full border ${
                  data.member.status === 'Active' ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : 'bg-slate-700 text-slate-300 border-slate-600'
                }`}>
                  {data.member.status}
                </span>
                {data.streak && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] font-bold rounded-full border bg-amber-500/10 border-amber-500/30 text-amber-300">
                    <Flame className="h-3 w-3" /> Streak {data.streak.current_value || 0} · best {data.streak.best_value || 0}
                  </span>
                )}
              </div>
            </div>

            {membership ? (
              <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 shadow-2xl">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <CreditCard className="h-4 w-4 text-amber-400" />
                    <h2 className="text-sm font-bold text-white">{membership.plan_name}</h2>
                  </div>
                  <span className={`px-2.5 py-0.5 text-[11px] font-bold rounded-full border ${
                    isFrozen ? 'bg-sky-500/15 text-sky-300 border-sky-500/30' :
                    (msDaysLeft ?? 0) < 0 ? 'bg-red-500/15 text-red-300 border-red-500/30' :
                    'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  }`}>
                    {isFrozen ? 'Frozen' : membership.status}
                  </span>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Started</p>
                    <p className="mt-1 font-mono text-slate-200">{formatDate(membership.start_date)}</p>
                  </div>
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Expires</p>
                    <p className="mt-1 font-mono text-amber-300">{formatDate(membership.expiry_date)}</p>
                  </div>
                </div>
                {msDaysLeft !== null && !isFrozen && (
                  <p className={`mt-3 text-xs leading-5 ${msDaysLeft < 0 ? 'text-red-300' : msDaysLeft <= 14 ? 'text-amber-300' : 'text-slate-400'}`}>
                    {msDaysLeft < 0
                      ? 'This plan has expired — renew at the front desk on your next visit.'
                      : `${msDaysLeft} day${msDaysLeft === 1 ? '' : 's'} left. To renew, just ask at the front desk.`}
                  </p>
                )}
                {isFrozen && (
                  <p className="mt-3 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs leading-5 text-sky-300">
                    <Snowflake className="mr-1 inline h-3.5 w-3.5" />
                    Your membership is frozen — your expiry date extends by the frozen days when you resume.
                    Ask the front desk to resume.
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 text-sm text-slate-300">
                No membership on file yet — please visit the front desk.
              </div>
            )}

            {/* Freeze request */}
            {membership && (
              <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 shadow-2xl">
                <div className="flex items-center gap-2">
                  <Snowflake className="h-4 w-4 text-sky-400" />
                  <h2 className="text-sm font-bold text-white">Freeze / pause membership</h2>
                </div>
                {freezeState.done || data.pendingFreezeRequest ? (
                  <p className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs leading-5 text-emerald-300">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0" />
                    {data.pendingFreezeRequest
                      ? `Your freeze request (${formatDate(data.pendingFreezeRequest.start_date)}, ${data.pendingFreezeRequest.days} day${data.pendingFreezeRequest.days === 1 ? '' : 's'}) is pending front-desk review.`
                      : 'Freeze request submitted — the front desk will review it shortly.'}
                  </p>
                ) : isFrozen ? (
                  <p className="mt-3 text-xs leading-5 text-slate-400">Your membership is already frozen. Ask the front desk to resume it.</p>
                ) : membership.status !== 'Active' ? (
                  <p className="mt-3 text-xs leading-5 text-slate-400">Freeze is available while the membership is active. Please visit the front desk.</p>
                ) : (
                  <form onSubmit={handleFreeze} className="mt-3 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">From</span>
                        <input
                          type="date"
                          name="startDate"
                          min={todayYmd}
                          defaultValue={todayYmd}
                          className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Days</span>
                        <select
                          name="days"
                          defaultValue="15"
                          className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none"
                        >
                          {[7, 15, 30, 45, 60, 90].map((d) => (
                            <option key={d} value={d}>{d} days</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <label className="block">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Reason (optional)</span>
                      <input
                        type="text"
                        name="reason"
                        maxLength={300}
                        placeholder="Travelling, injured, exams…"
                        className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                      />
                    </label>
                    {freezeState.error && (
                      <p className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs leading-5 text-red-300">
                        <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {freezeState.error}
                      </p>
                    )}
                    <button
                      type="submit"
                      disabled={freezeState.submitting}
                      className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-sky-500/20 transition-all hover:from-sky-400 disabled:opacity-50"
                    >
                      {freezeState.submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Snowflake className="h-4 w-4" />}
                      Request freeze
                    </button>
                    <p className="text-[11px] leading-4 text-slate-500">
                      The front desk reviews requests — freezing pauses your membership and your expiry extends by the frozen days.
                    </p>
                  </form>
                )}
              </div>
            )}

            {/* Receipts */}
            <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 shadow-2xl">
              <div className="flex items-center gap-2">
                <Receipt className="h-4 w-4 text-emerald-400" />
                <h2 className="text-sm font-bold text-white">Payment receipts</h2>
              </div>
              {data.payments?.length ? (
                <div className="mt-3 space-y-2">
                  {data.payments.map((p, i) => (
                    <div key={i} className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2.5">
                      <div>
                        <p className="text-xs font-bold text-white">{formatCurrency(p.amount)}</p>
                        <p className="text-[11px] text-slate-400">{formatDate(p.verified_time || p.created_at)}</p>
                      </div>
                      <span className={`px-2 py-0.5 text-[10px] font-bold rounded-full border ${
                        p.status === 'Paid' ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300' : 'bg-slate-700 border-slate-600 text-slate-300'
                      }`}>
                        {p.status}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-xs text-slate-400">No receipts yet.</p>
              )}
            </div>

            {/* Gym info */}
            {data.settings && (
              <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-6 text-xs leading-5 text-slate-300 shadow-2xl">
                <h2 className="flex items-center gap-2 text-sm font-bold text-white">
                  <MapPin className="h-4 w-4 text-amber-400" /> {data.settings.gym_name}
                </h2>
                <p className="mt-2">{data.settings.gym_address}</p>
                <p className="mt-1 flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-slate-500" /> {data.settings.gym_hours}
                </p>
                <p className="mt-3 flex items-start gap-1.5 text-[11px] text-slate-400">
                  <ExternalLink className="mt-0.5 h-3 w-3 flex-shrink-0" />
                  Renewals and add-ons are handled at the front desk.
                </p>
              </div>
            )}
          </div>
        )}
      </main>

      <footer className="px-5 pb-6 text-center text-xs leading-5 text-slate-400">
        Samrat Fitness King · Member portal · Your data is shown only through your personal link.
      </footer>
    </div>
  );
}

function InvalidLink({ message }) {
  return (
    <div className="rounded-3xl border border-amber-500/30 bg-slate-900/85 p-7 text-center shadow-2xl">
      <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-full bg-amber-500/15 text-amber-400">
        <QrCode className="h-7 w-7" />
      </div>
      <h1 className="text-xl font-bold text-white">Link not valid</h1>
      <p className="mt-2 text-sm leading-5 text-slate-300">{message || 'This member link is invalid or has expired.'}</p>
      <p className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm font-semibold leading-5 text-amber-300">
        Ask the front desk to resend your personal member link.
      </p>
      <div className="mt-4">
        <a href="/" className="text-xs font-medium text-slate-400 transition-colors hover:text-slate-200">
          Go to staff sign-in
        </a>
      </div>
    </div>
  );
}
