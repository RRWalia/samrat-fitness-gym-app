import React, { useState, useEffect, useMemo, useRef } from 'react';
import { QrCode, CheckCircle2, AlertCircle, Smartphone, Loader2, ShieldCheck, UserPlus, ScanLine, X } from 'lucide-react';
import confetti from 'canvas-confetti';
import jsQR from 'jsqr';
import { memberCheckIn, fetchRegistrationOptions, memberSelfRegister } from '../api';

const REMEMBERED_KEY = 'sfk_member';

function rememberMember(name, phone) {
  try {
    localStorage.setItem(REMEMBERED_KEY, JSON.stringify({ name, phone }));
  } catch { /* storage unavailable */ }
}

function readRememberedMember() {
  try {
    const raw = localStorage.getItem(REMEMBERED_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    return saved && saved.phone ? saved : null;
  } catch {
    return null;
  }
}

// The member app: installable PWA (see manifest.webmanifest + sw.js). A member
// opens it, scans the front-desk kiosk QR with the in-app camera (or their
// phone camera app — the QR encodes /member-checkin?token=…), then checks in
// with their registered number or self-registers if it is their first visit.
export default function MemberCheckIn() {
  const [token, setToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('token') || '';
  });
  const [scanning, setScanning] = useState(false);
  const remembered = useMemo(() => readRememberedMember(), []);

  useEffect(() => {
    document.title = 'Member Check-In · Samrat Fitness King';
  }, []);

  const [phone, setPhone] = useState(remembered?.phone || '');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null); // { status: 'success'|'error'|'expired', ... }

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!phone.trim() || submitting) return;
    setSubmitting(true);
    setResult(null);
    try {
      const res = await memberCheckIn({ token, phone: phone.trim() });
      if (res.success) {
        rememberMember(res.member?.name || remembered?.name || '', phone.trim());
        setResult({ status: 'success', data: res });
        try {
          confetti({ particleCount: 90, spread: 78, origin: { y: 0.4 } });
        } catch {
          /* confetti is non-essential */
        }
      } else if (res.needsRegistration) {
        // Number is not registered yet — offer self-registration.
        setResult({ status: 'register' });
      } else {
        const message = res.error || 'Check-in could not be completed. Please try again.';
        const isExpiredQr = /invalid or has expired|qr code/i.test(message);
        setResult({ status: isExpiredQr ? 'expired' : 'error', message });
      }
    } catch {
      setResult({ status: 'error', message: 'Network error. Please try again or visit the front desk.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleScannedToken = (scannedToken) => {
    setToken(scannedToken);
    setScanning(false);
    setResult(null);
  };

  const hasToken = Boolean(token);

  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-b from-slate-950 via-slate-950 to-slate-900 text-slate-100">
      {/* Top brand bar */}
      <header className="flex items-center justify-between px-5 py-4">
        <div className="flex items-center gap-2">
          <div className="grid h-9 w-9 place-items-center rounded-xl border border-amber-500/30 bg-amber-500/20 text-amber-400">
            <QrCode className="h-5 w-5" />
          </div>
          <span className="text-sm font-extrabold tracking-wide text-white">
            SAMRAT <span className="text-amber-400">FITNESS KING</span>
          </span>
        </div>
        <a
          href="/"
          className="text-xs font-medium text-slate-400 transition-colors hover:text-amber-300"
        >
          Staff sign-in
        </a>
      </header>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 pb-10">
        {scanning ? (
          <CameraScanner onToken={handleScannedToken} onClose={() => setScanning(false)} />
        ) : result?.status === 'success' ? (
          <SuccessCard data={result.data} onScanAgain={() => { setResult(null); setToken(''); }} />
        ) : result?.status === 'register' ? (
          <RegistrationForm
            token={token}
            initialPhone={phone}
            onBack={() => setResult(null)}
            onRegistered={(data) => {
              if (data.member?.phone) rememberMember(data.member.name || '', data.member.phone);
              setResult({ status: 'success', data });
              try {
                confetti({ particleCount: 90, spread: 78, origin: { y: 0.4 } });
              } catch {
                /* confetti is non-essential */
              }
            }}
          />
        ) : result?.status === 'expired' ? (
          <ExpiredOrInvalidLink
            title="This QR code has expired"
            description="Kiosk QR codes refresh every 2 minutes for security — scan the current one on the kiosk screen."
            detail={result.message}
            onScan={() => setScanning(true)}
          />
        ) : !hasToken ? (
          <HomeScreen
            remembered={remembered}
            onScan={() => { setResult(null); setScanning(true); }}
          />
        ) : (
          <CheckInForm
            phone={phone}
            setPhone={setPhone}
            submitting={submitting}
            onSubmit={handleSubmit}
            remembered={remembered}
            error={result?.status === 'error' ? result.message : null}
          />
        )}
      </main>

      <footer className="px-5 pb-6 text-center text-xs leading-5 text-slate-400">
        Samrat Fitness King · Entrance self check-in · Your number is used only to match your membership.
      </footer>
    </div>
  );
}

// Home screen of the installed app (or a plain visit without a token): the
// member scans the kiosk QR with the in-app camera to prove they are at the gym.
function HomeScreen({ remembered, onScan }) {
  return (
    <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-7 text-center shadow-2xl">
      <div className="mx-auto mb-4 grid h-16 w-16 place-items-center rounded-full bg-amber-500/15 text-amber-400">
        <QrCode className="h-9 w-9" />
      </div>
      <h1 className="text-xl font-bold text-white">Member Check-In</h1>
      {remembered ? (
        <p className="mt-1 text-sm text-slate-300">
          Welcome back, <span className="font-semibold text-amber-300">{remembered.name || remembered.phone}</span> —
          scan the gate QR to check in.
        </p>
      ) : (
        <p className="mt-1 text-sm text-slate-300">
          Scan the QR code on the front-desk kiosk screen to check in — first visit? You can register on the spot.
        </p>
      )}

      <button
        onClick={onScan}
        className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 py-3.5 text-sm font-bold text-slate-950 shadow-md shadow-amber-500/20 transition-all hover:from-amber-300"
      >
        <ScanLine className="h-5 w-5" /> Scan Gate QR
      </button>

      <div className="mt-5 flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-left text-xs leading-4 text-slate-300">
        <ShieldCheck className="h-4 w-4 flex-shrink-0 text-emerald-400" />
        Every check-in needs the current kiosk code, so nobody can check you in from home. Rest days don't count — see you at the gate!
      </div>
    </div>
  );
}

// In-app QR scanner: rear camera + jsQR frame decoding. The kiosk QR encodes
// the /member-checkin?token=… URL; we extract the token and continue in-app.
function CameraScanner({ onToken, onClose }) {
  const videoRef = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let stream = null;
    let raf = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = () => {
      if (stopped) return;
      const video = videoRef.current;
      if (video && video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
        if (canvas.width !== video.videoWidth) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        ctx.drawImage(video, 0, 0);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = frame && jsQR(frame.data, frame.width, frame.height);
        if (code && code.data) {
          let token = code.data;
          try {
            const url = new URL(code.data);
            token = url.searchParams.get('token') || token;
          } catch { /* raw token string */ }
          stopped = true;
          onToken(token);
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    };

    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported');
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false
        });
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        raf = requestAnimationFrame(tick);
      } catch {
        setError('Camera unavailable. Allow camera access, or scan with your phone camera app instead.');
      }
    };
    start();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [onToken]);

  return (
    <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-5 shadow-2xl">
      <div className="mb-3 flex items-center justify-between">
        <h1 className="text-base font-bold text-white">Scan the Gate QR</h1>
        <button
          onClick={onClose}
          className="grid h-8 w-8 place-items-center rounded-lg bg-slate-800 text-slate-400 hover:text-white"
          aria-label="Close scanner"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs leading-5 text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      ) : (
        <div className="relative overflow-hidden rounded-2xl border-2 border-amber-500/40 bg-slate-950">
          <video ref={videoRef} playsInline muted className="h-72 w-full object-cover" />
          <div className="pointer-events-none absolute inset-8 rounded-2xl border-2 border-amber-400/70" />
          <div className="pointer-events-none absolute inset-x-0 bottom-2 text-center text-[11px] text-slate-300">
            Point at the QR on the kiosk screen…
          </div>
        </div>
      )}

      <button
        onClick={onClose}
        className="mt-4 w-full rounded-xl bg-slate-800 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
      >
        Type my number instead
      </button>
    </div>
  );
}

function ExpiredOrInvalidLink({ title, description, detail, onScan }) {
  return (
    <div className="rounded-3xl border border-amber-500/30 bg-slate-900/85 p-7 text-center shadow-2xl">
      <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-full bg-amber-500/15 text-amber-400">
        <QrCode className="h-7 w-7" />
      </div>
      <h1 className="text-xl font-bold text-white">{title}</h1>
      <p className="mt-2 text-sm text-slate-300">{description}</p>
      {detail && (
        <p className="mt-2 text-xs text-slate-400">{detail}</p>
      )}

      <ol className="mt-5 space-y-2 rounded-2xl border border-slate-800 bg-slate-950/70 p-4 text-left text-xs leading-5 text-slate-300">
        <li><span className="font-bold text-amber-400">1.</span> Look at the front-desk kiosk screen for the current QR code.</li>
        <li><span className="font-bold text-amber-400">2.</span> Open your phone camera and scan the new code.</li>
        <li><span className="font-bold text-amber-400">3.</span> Still stuck? Ask the front desk for a quick assisted check-in.</li>
      </ol>

      <p className="mt-5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm font-semibold leading-5 text-amber-300">
        Scan the refreshed QR code on the kiosk screen to start again — reloading this page won't help, because the code
        in your link has already changed.
      </p>

      <div className="mt-4 flex flex-col gap-2.5">
        {onScan && (
          <button
            onClick={onScan}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 py-2.5 text-xs font-bold text-slate-950 transition-all hover:from-amber-300"
          >
            <ScanLine className="h-4 w-4" /> Scan the new code
          </button>
        )}
        <a
          href="/"
          className="text-center text-xs font-medium text-slate-400 transition-colors hover:text-slate-200"
        >
          Go to staff sign-in
        </a>
      </div>
    </div>
  );
}

function CheckInForm({ phone, setPhone, submitting, onSubmit, error, remembered }) {
  return (
    <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-7 shadow-2xl">
      <div className="mb-5 text-center">
        <h1 className="text-xl font-bold text-white">Member Check-In</h1>
        <p className="mt-1 text-xs leading-5 text-slate-400">
          {remembered?.name
            ? `Good to see you, ${remembered.name}! Confirm your number to mark your visit.`
            : 'Scan matched. Enter your registered mobile number to mark your visit.'}
        </p>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs leading-5 text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <label htmlFor="member-phone" className="mb-1.5 block text-xs font-semibold text-slate-200">
            Registered Mobile Number <span className="text-amber-400">*</span>
          </label>
          <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-3 focus-within:border-amber-500">
            <Smartphone className="h-4 w-4 text-slate-400" />
            <input
              id="member-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              autoFocus
              placeholder="+91 98250 11223"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="w-full bg-transparent py-3 text-sm text-white placeholder:text-slate-500 focus:outline-none"
            />
          </div>
          <p className="mt-1.5 text-xs text-slate-400">
            Use the same number on file with your membership.
          </p>
        </div>

        <button
          type="submit"
          disabled={submitting || phone.trim().length < 6}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 py-3 text-sm font-bold text-slate-950 shadow-md shadow-amber-500/20 transition-all hover:from-amber-300 disabled:opacity-50"
        >
          {submitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Checking in…
            </>
          ) : (
            'Check In'
          )}
        </button>
      </form>

      <div className="mt-5 flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs leading-4 text-slate-300">
        <ShieldCheck className="h-4 w-4 flex-shrink-0 text-emerald-400" />
        Self check-in is logged with your membership and the scanned QR code.
      </div>
    </div>
  );
}

function RegistrationForm({ token, initialPhone, onBack, onRegistered }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState(initialPhone || '');
  const [email, setEmail] = useState('');
  const [planId, setPlanId] = useState('');
  const [consent, setConsent] = useState(true);
  const [plans, setPlans] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetchRegistrationOptions(token)
      .then((res) => {
        if (cancelled) return;
        if (res.success) setPlans(res.plans || []);
        else setError(res.error || 'Could not load membership plans. Please scan the current kiosk code again.');
      })
      .catch(() => !cancelled && setError('Network error while loading plans. Please try again.'));
    return () => { cancelled = true; };
  }, [token]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim() || !phone.trim() || !planId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await memberSelfRegister({
        token,
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim() || undefined,
        plan_id: Number(planId),
        consent: consent ? 1 : 0
      });
      if (res.success) {
        onRegistered(res);
      } else if (res.alreadyRegistered) {
        setError(res.error || 'This number is already registered — please check in instead.');
      } else {
        setError(res.error || 'Registration could not be completed. Please try again.');
      }
    } catch {
      setError('Network error. Please try again or visit the front desk.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rounded-3xl border border-slate-800 bg-slate-900/80 p-7 shadow-2xl">
      <div className="mb-5 text-center">
        <h1 className="text-xl font-bold text-white">New Member Registration</h1>
        <p className="mt-1 text-xs leading-5 text-slate-400">
          You're one step away from your first check-in. Pick a plan — pay at the front desk.
        </p>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs leading-5 text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="reg-name" className="mb-1.5 block text-xs font-semibold text-slate-200">
            Full Name <span className="text-amber-400">*</span>
          </label>
          <input
            id="reg-name"
            type="text"
            autoComplete="name"
            maxLength={100}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Arjun Patel"
            className="w-full rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="reg-phone" className="mb-1.5 block text-xs font-semibold text-slate-200">
            Registered Mobile Number <span className="text-amber-400">*</span>
          </label>
          <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-3 focus-within:border-amber-500">
            <Smartphone className="h-4 w-4 text-slate-400" />
            <input
              id="reg-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              required
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+91 98250 11223"
              className="w-full bg-transparent py-3 text-sm text-white placeholder:text-slate-500 focus:outline-none"
            />
          </div>
        </div>

        <div>
          <label htmlFor="reg-email" className="mb-1.5 block text-xs font-semibold text-slate-200">
            Email (optional)
          </label>
          <input
            id="reg-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            className="w-full rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="reg-plan" className="mb-1.5 block text-xs font-semibold text-slate-200">
            Membership Plan <span className="text-amber-400">*</span>
          </label>
          {plans === null ? (
            <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-3 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading plans…
            </div>
          ) : plans.length === 0 ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-3 text-xs text-amber-300">
              No plans are configured yet — please ask at the front desk.
            </div>
          ) : (
            <select
              id="reg-plan"
              required
              value={planId}
              onChange={(e) => setPlanId(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-amber-500 focus:outline-none"
            >
              <option value="" disabled>Choose a plan…</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.durationMonths} {p.durationMonths === 1 ? 'month' : 'months'} · ₹{p.amount}
                </option>
              ))}
            </select>
          )}
          {plans?.find((p) => String(p.id) === String(planId))?.benefits && (
            <p className="mt-1.5 text-[11px] text-slate-400">{plans.find((p) => String(p.id) === String(planId)).benefits}</p>
          )}
        </div>

        <label className="flex items-start gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs leading-5 text-slate-300">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800"
          />
          <span>Send me gym updates and renewal reminders on WhatsApp.</span>
        </label>

        <button
          type="submit"
          disabled={submitting || !name.trim() || !phone.trim() || !planId || plans?.length === 0}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 py-3 text-sm font-bold text-slate-950 shadow-md shadow-amber-500/20 transition-all hover:from-amber-300 disabled:opacity-50"
        >
          {submitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Registering…
            </>
          ) : (
            <>
              <UserPlus className="h-4 w-4" /> Register & Check In
            </>
          )}
        </button>

        <button
          type="button"
          onClick={onBack}
          className="w-full text-center text-xs font-medium text-slate-400 transition-colors hover:text-amber-300"
        >
          Already a member? Back to check-in
        </button>
      </form>

      <div className="mt-5 flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs leading-4 text-slate-300">
        <ShieldCheck className="h-4 w-4 flex-shrink-0 text-emerald-400" />
        Registration logs your visit with the scanned kiosk QR. Payment is collected at the front desk.
      </div>
    </div>
  );
}

function SuccessCard({ data, onScanAgain }) {
  const member = data.member || {};
  const streak = data.streak || {};
  const membership = data.membership || null;
  return (
    <div className="rounded-3xl border border-emerald-500/30 bg-emerald-500/10 p-8 text-center shadow-2xl">
      <div className="mx-auto mb-4 grid h-16 w-16 place-items-center rounded-full bg-emerald-500/15 text-emerald-400">
        <CheckCircle2 className="h-9 w-9" />
      </div>
      <h1 className="text-2xl font-extrabold text-white">You're Checked In!</h1>
      <p className="mt-1 text-sm text-slate-200">
        Welcome to Samrat Fitness King, <span className="font-semibold text-white">{member.name}</span> 🎉
      </p>

      {membership && (
        <div className="mt-4 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
          <span className="font-semibold">{membership.planName}</span> · valid till{' '}
          <span className="font-mono font-semibold">{membership.validTill}</span>
          {membership.amountDue > 0 && (
            <span className="block mt-0.5 text-[11px] text-amber-200/80">
              Please pay ₹{membership.amountDue} at the front desk to activate your pass.
            </span>
          )}
        </div>
      )}

      <div className="mt-6 grid grid-cols-2 gap-3 text-left">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">Check-in time</p>
          <p className="mt-1 text-lg font-bold text-amber-400">{data.checkInTime}</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">Current streak</p>
          <p className="mt-1 text-lg font-bold text-white">
            {streak.current} <span className="text-xs font-normal text-slate-400">/ best {streak.best}</span>
          </p>
        </div>
      </div>

      {data.noShowCaseResolved && (
        <p className="mt-4 rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-2.5 text-xs text-emerald-300">
          Great to have you back — your absence follow-up has been closed.
        </p>
      )}

      <p className="mt-5 text-xs text-slate-300">
        Show this screen to the front desk if asked. Have a great workout!
      </p>

      {onScanAgain && (
        <button
          onClick={onScanAgain}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-slate-800 py-2.5 text-xs font-semibold text-slate-200 transition-colors hover:bg-slate-700"
        >
          <ScanLine className="h-4 w-4" /> Scan again next visit
        </button>
      )}
    </div>
  );
}
