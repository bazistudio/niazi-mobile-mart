import React, { useState, useEffect } from 'react';
import { Clock, CheckCircle2, AlertTriangle, LogOut, X, Loader2 } from 'lucide-react';
import { hrApi, type SelfCheckOutResponse } from '@/features/hr/services/hr.api';
import type { DailyWelcomePayload } from '@/lib/auth/core/auth.store';

function formatKarachiTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-PK', {
      timeZone: 'Asia/Karachi',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatWorkedDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || minutes < 0) return '—';
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hrs === 0) return `${mins}m`;
  return `${hrs}h ${mins}m`;
}

export interface DailyAttendanceCardModalProps {
  mode: 'welcome' | 'checkout';
  isOpen: boolean;
  userName: string;
  onClose: () => void;
  /** Required in 'welcome' mode */
  welcomeData?: DailyWelcomePayload | null;
  /** Required in 'checkout' mode */
  todayAttendance?: {
    attendance_date: string;
    check_in_at: string | null;
    check_out_at: string | null;
    worked_minutes: number | null;
    status: string;
    late_minutes: number;
    late_threshold_minutes: number;
    can_check_out: boolean;
  } | null;
  onCheckOutSuccess?: (result: SelfCheckOutResponse) => void;
}

export const DailyAttendanceCardModal: React.FC<DailyAttendanceCardModalProps> = ({
  mode,
  isOpen,
  userName,
  onClose,
  welcomeData,
  todayAttendance,
  onCheckOutSuccess,
}) => {
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completedCheckout, setCompletedCheckout] = useState<SelfCheckOutResponse | null>(null);
  const [nowIso, setNowIso] = useState(() => new Date().toISOString());

  useEffect(() => {
    if (!isOpen || mode !== 'checkout') return;
    setError(null);
    setNotes('');
    setCompletedCheckout(null);
    setNowIso(new Date().toISOString());
    const timer = window.setInterval(() => setNowIso(new Date().toISOString()), 30_000);
    return () => window.clearInterval(timer);
  }, [isOpen, mode]);

  if (!isOpen) return null;

  const isWelcome = mode === 'welcome';
  const liveWorkedMinutes =
    todayAttendance?.check_in_at && !todayAttendance.check_out_at
      ? Math.max(
          0,
          Math.floor(
            (new Date(nowIso).getTime() - new Date(todayAttendance.check_in_at).getTime()) / 60_000
          )
        )
      : todayAttendance?.worked_minutes ?? 0;

  const handleConfirmCheckOut = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const result = await hrApi.checkOutToday(notes);
      setCompletedCheckout(result);
      onCheckOutSuccess?.(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record daily check-out.';
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/55 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      {/* Centered Floating 3D Card Shell — Matches LoginPage.tsx (max-w-[390px]) */}
      <div className="relative w-full max-w-[390px] z-10 transition-all duration-300">
        {/* Soft 3D Glow Underlay */}
        <div className="absolute -inset-1 rounded-3xl bg-gradient-to-b from-primary/20 via-transparent to-secondary/15 blur-xl opacity-80 pointer-events-none" />

        {/* The 3D Elevated Card Body */}
        <div className="relative rounded-2xl bg-surface/95 dark:bg-slate-900/95 backdrop-blur-xl border border-border/80 dark:border-slate-700/80 p-7 sm:p-8 shadow-card">
          {/* Close button */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="absolute top-4 right-4 p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>

          {/* Brand Emblem Header */}
          <div className="text-center mb-6">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-gradient-to-tr from-primary to-secondary p-[2px] shadow-sm mb-3">
              <img
                src="/logo-circle.png"
                alt="Niazi Mobile Mart"
                className="w-full h-full rounded-full object-cover bg-white"
              />
            </div>

            {isWelcome ? (
              <>
                <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                  {welcomeData?.message || 'Welcome to Niazi Mobile Mart'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Good morning, <span className="font-semibold text-slate-700 dark:text-slate-200">{userName}</span> — your daily attendance is recorded.
                </p>
              </>
            ) : (
              <>
                <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                  Daily Check-Out
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Record end-of-shift time for <span className="font-semibold text-slate-700 dark:text-slate-200">{userName}</span> (separate from Logout)
                </p>
              </>
            )}
          </div>

          {/* Card Details Content */}
          {isWelcome && welcomeData && (
            <div className="space-y-4">
              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Date</span>
                  <span className="font-semibold text-slate-800 dark:text-slate-100">
                    {welcomeData.attendance_date}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Check-In Time</span>
                  <span className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5 text-primary" />
                    {formatKarachiTime(welcomeData.check_in_at)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Attendance Status</span>
                  {welcomeData.status === 'LATE' ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 font-semibold">
                      <AlertTriangle className="w-3 h-3" />
                      Late ({welcomeData.late_minutes} min)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 font-semibold">
                      <CheckCircle2 className="w-3 h-3" />
                      On Time
                    </span>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="w-full py-2.5 px-4 rounded-xl bg-primary hover:bg-primary-active text-white text-sm font-semibold shadow-sm transition-all cursor-pointer"
              >
                Continue to Workspace
              </button>
            </div>
          )}

          {!isWelcome && (
            <div className="space-y-4">
              {completedCheckout ? (
                <>
                  <div className="rounded-xl bg-emerald-50 dark:bg-emerald-900/25 border border-emerald-200 dark:border-emerald-800 p-4 text-center space-y-2">
                    <CheckCircle2 className="w-8 h-8 text-emerald-600 dark:text-emerald-400 mx-auto" />
                    <div className="text-sm font-bold text-emerald-900 dark:text-emerald-200">
                      Checked Out Successfully
                    </div>
                    <div className="text-xs text-emerald-700 dark:text-emerald-300">
                      Check-Out: {formatKarachiTime(completedCheckout.check_out_at)} • Worked:{' '}
                      {formatWorkedDuration(completedCheckout.worked_minutes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={onClose}
                    className="w-full py-2.5 px-4 rounded-xl bg-primary hover:bg-primary-active text-white text-sm font-semibold shadow-sm transition-all cursor-pointer"
                  >
                    Done
                  </button>
                </>
              ) : (
                <>
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 p-4 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Date</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {todayAttendance?.attendance_date || new Date().toISOString().slice(0, 10)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Morning Check-In</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {formatKarachiTime(todayAttendance?.check_in_at)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Check-Out Time (Now)</span>
                      <span className="font-semibold text-primary flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        {formatKarachiTime(todayAttendance?.check_out_at || nowIso)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Total Worked</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {formatWorkedDuration(liveWorkedMinutes)}
                      </span>
                    </div>
                    {(todayAttendance?.late_minutes ?? 0) > 0 && (
                      <div className="flex items-center justify-between pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                        <span className="text-amber-700 dark:text-amber-400">Late Arrival</span>
                        <span className="font-semibold text-amber-700 dark:text-amber-400">
                          {todayAttendance?.late_minutes} min (grace {todayAttendance?.late_threshold_minutes ?? 20} min)
                        </span>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                      Check-Out Note (Optional)
                    </label>
                    <input
                      type="text"
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      maxLength={500}
                      placeholder="e.g. Shift completed, counter closed"
                      disabled={submitting || !todayAttendance?.can_check_out}
                      className="w-full px-3.5 py-2.5 text-xs rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary/40"
                    />
                  </div>

                  {error && (
                    <div className="p-3 rounded-xl bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs">
                      {error}
                    </div>
                  )}

                  <div className="flex items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={onClose}
                      disabled={submitting}
                      className="flex-1 py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmCheckOut}
                      disabled={submitting || !todayAttendance?.can_check_out}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-primary hover:bg-primary-active disabled:opacity-50 text-white text-xs font-semibold shadow-sm flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                    >
                      {submitting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <LogOut className="w-3.5 h-3.5" />
                      )}
                      {todayAttendance?.check_out_at ? 'Already Checked Out' : 'Confirm Check-Out'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* System footer badge — matches LoginPage.tsx */}
        <div className="mt-4 text-center text-xs text-slate-200 flex items-center justify-center gap-1.5">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]" />
          <span className="font-medium">Niazi Mobile Mart Desktop Edition</span>
        </div>
      </div>
    </div>
  );
};
