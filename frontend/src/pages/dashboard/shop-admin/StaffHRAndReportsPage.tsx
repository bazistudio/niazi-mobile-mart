import React, { useState, useEffect, useCallback } from 'react';
import {
  Clock,
  DollarSign,
  Calendar,
  TrendingUp,
  RotateCcw,
  FileText,
  CreditCard,
  RefreshCw,
  AlertCircle,
  UserCheck,
  LogOut,
  CheckCircle2,
} from 'lucide-react';
import {
  hrApi,
  SelfHrSummaryResponse,
  SelfActivityReportResponse,
} from '@/features/hr/services/hr.api';
import { DailyAttendanceCardModal } from '@/features/hr/components/DailyAttendanceCardModal';

type ActiveTab = 'hr' | 'reports';

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function monthStartIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

export const StaffHRAndReportsPage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('hr');

  // HR tab state
  const [hrStart, setHrStart] = useState<string>(monthStartIso());
  const [hrEnd, setHrEnd] = useState<string>(todayIso());
  const [hrData, setHrData] = useState<SelfHrSummaryResponse | null>(null);
  const [hrLoading, setHrLoading] = useState<boolean>(false);
  const [hrError, setHrError] = useState<string | null>(null);
  const [checkOutOpen, setCheckOutOpen] = useState<boolean>(false);

  // Reports tab state
  const [repStart, setRepStart] = useState<string>(todayIso());
  const [repEnd, setRepEnd] = useState<string>(todayIso());
  const [repData, setRepData] = useState<SelfActivityReportResponse | null>(null);
  const [repLoading, setRepLoading] = useState<boolean>(false);
  const [repError, setRepError] = useState<string | null>(null);

  const loadHr = useCallback(async () => {
    setHrLoading(true);
    setHrError(null);
    try {
      const res = await hrApi.getSelfHrSummary({ start_date: hrStart, end_date: hrEnd, limit: 50, offset: 0 });
      setHrData(res);
    } catch (err: unknown) {
      setHrError(err instanceof Error ? err.message : 'Failed to load your HR summary');
    } finally {
      setHrLoading(false);
    }
  }, [hrStart, hrEnd]);

  const loadReports = useCallback(async () => {
    setRepLoading(true);
    setRepError(null);
    try {
      const res = await hrApi.getSelfActivityReport({ start_date: repStart, end_date: repEnd, limit: 50, offset: 0 });
      setRepData(res);
    } catch (err: unknown) {
      setRepError(err instanceof Error ? err.message : 'Failed to load your daily activity report');
    } finally {
      setRepLoading(false);
    }
  }, [repStart, repEnd]);

  useEffect(() => {
    if (activeTab === 'hr') void loadHr();
    else void loadReports();
  }, [activeTab, loadHr, loadReports]);

  return (
    <div className="flex flex-col gap-6 w-full max-w-7xl mx-auto pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <UserCheck className="h-6 w-6 text-[#006970]" />
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white">HR &amp; Reports</h1>
          </div>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Your personal attendance, daily salary accruals, and daily work performance.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {hrData?.today_attendance?.check_out_at ? (
            <span className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300 dark:border-emerald-800">
              <CheckCircle2 className="h-4 w-4" />
              Checked Out Today
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setCheckOutOpen(true)}
              disabled={!hrData?.today_attendance?.can_check_out}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] disabled:opacity-50 text-white shadow-sm transition-colors cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              Daily Check-Out
            </button>
          )}
          {hrData?.profile && (
            <div className="text-sm bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-2">
              <div className="font-semibold text-gray-900 dark:text-white">{hrData.profile.full_name}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {hrData.profile.role} {hrData.profile.branch_name ? `• ${hrData.profile.branch_name}` : ''}
              </div>
            </div>
          )}
        </div>
      </div>

      <DailyAttendanceCardModal
        mode="checkout"
        isOpen={checkOutOpen}
        userName={hrData?.profile?.full_name || 'Staff Member'}
        todayAttendance={hrData?.today_attendance ?? null}
        onClose={() => setCheckOutOpen(false)}
        onCheckOutSuccess={() => {
          void loadHr();
        }}
      />

      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-gray-200 dark:border-gray-700">
        <button
          onClick={() => setActiveTab('hr')}
          className={`pb-3 px-4 text-sm font-semibold border-b-2 transition-colors cursor-pointer ${
            activeTab === 'hr'
              ? 'border-[#006970] text-[#006970]'
              : 'border-transparent text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          My HR &amp; Salary
        </button>
        <button
          onClick={() => setActiveTab('reports')}
          className={`pb-3 px-4 text-sm font-semibold border-b-2 transition-colors cursor-pointer ${
            activeTab === 'reports'
              ? 'border-[#006970] text-[#006970]'
              : 'border-transparent text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          My Daily Reports
        </button>
      </div>

      {/* TAB 1: MY HR & SALARY */}
      {activeTab === 'hr' && (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center gap-3 bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
            <Calendar className="w-4 h-4 text-gray-400" />
            <input
              type="date"
              value={hrStart}
              onChange={(e) => setHrStart(e.target.value)}
              className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700"
            />
            <span className="text-xs text-gray-400">to</span>
            <input
              type="date"
              value={hrEnd}
              onChange={(e) => setHrEnd(e.target.value)}
              className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700"
            />
            <button
              onClick={() => void loadHr()}
              disabled={hrLoading}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-[#006970] text-white hover:bg-[#00555b] disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${hrLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          {hrError && (
            <div className="flex items-center gap-2 p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-sm">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{hrError}</span>
            </div>
          )}

          {hrLoading && !hrData ? (
            <div className="p-8 text-center text-sm text-gray-500">Loading your HR &amp; salary summary...</div>
          ) : hrData ? (
            <>
              {/* KPI Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase flex items-center gap-1.5">
                    <DollarSign className="w-3.5 h-3.5 text-[#006970]" /> Running Net Accrued
                  </div>
                  <div className="mt-2 text-2xl font-bold text-gray-900 dark:text-white">
                    Rs {hrData.running_net_accrued.toLocaleString()}
                  </div>
                  <div className="mt-1 text-xs text-gray-500">
                    {hrData.salary_config ? `Type: ${hrData.salary_config.salary_type}` : 'No salary config'}
                  </div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase">Present / Late</div>
                  <div className="mt-2 text-2xl font-bold text-green-600">
                    {hrData.attendance_summary.present_days}
                    <span className="text-sm font-normal text-amber-600 ml-2">
                      ({hrData.attendance_summary.late_days} late)
                    </span>
                  </div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase">Absents</div>
                  <div className="mt-2 text-2xl font-bold text-red-600">{hrData.attendance_summary.absent_days}</div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase">Leaves / Offs</div>
                  <div className="mt-2 text-2xl font-bold text-purple-600">
                    {hrData.attendance_summary.leave_days}
                    <span className="text-sm font-normal text-gray-500 ml-2">
                      / {hrData.attendance_summary.weekly_off_days} off
                    </span>
                  </div>
                </div>
              </div>

              {/* Daily Salary Accruals Table */}
              <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 font-semibold text-sm text-gray-900 dark:text-white">
                  Daily Salary Accruals ({hrData.daily_accruals.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
                      <tr>
                        <th className="px-4 py-3">Date</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3 text-right">Deductible Late</th>
                        <th className="px-4 py-3 text-right">Gross Daily</th>
                        <th className="px-4 py-3 text-right">Late Deduction</th>
                        <th className="px-4 py-3 text-right">Net Daily</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                      {hrData.daily_accruals.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-8 text-center text-gray-500">
                            No daily salary accruals found for this period.
                          </td>
                        </tr>
                      ) : (
                        hrData.daily_accruals.map((row) => (
                          <tr key={row.id} className={row.status === 'REVERSED' ? 'opacity-60 line-through' : ''}>
                            <td className="px-4 py-3 font-medium">{row.accrual_date}</td>
                            <td className="px-4 py-3">
                              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-700">
                                {row.attendance_status_snapshot}
                                {row.status === 'REVERSED' ? ' (REVERSED)' : ''}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-right">{row.deductible_late_minutes} min</td>
                            <td className="px-4 py-3 text-right">Rs {parseFloat(row.gross_daily_amount).toLocaleString()}</td>
                            <td className="px-4 py-3 text-right text-red-600">
                              - Rs {parseFloat(row.late_deduction_amount).toLocaleString()}
                            </td>
                            <td className="px-4 py-3 text-right font-semibold text-green-600">
                              Rs {parseFloat(row.net_daily_amount).toLocaleString()}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Attendance History Table */}
              <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 font-semibold text-sm text-gray-900 dark:text-white flex items-center gap-2">
                  <Clock className="w-4 h-4 text-[#006970]" /> Attendance History ({hrData.attendance_records.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
                      <tr>
                        <th className="px-4 py-3">Date</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3">Check-In</th>
                        <th className="px-4 py-3">Check-Out</th>
                        <th className="px-4 py-3 text-right">Late (min)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                      {hrData.attendance_records.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-gray-500">
                            No attendance records found for this period.
                          </td>
                        </tr>
                      ) : (
                        hrData.attendance_records.map((rec) => (
                          <tr key={rec.id}>
                            <td className="px-4 py-3 font-medium">{rec.attendance_date}</td>
                            <td className="px-4 py-3">{rec.status}</td>
                            <td className="px-4 py-3 text-gray-500">
                              {rec.first_login_at ? new Date(rec.first_login_at).toLocaleTimeString() : '—'}
                            </td>
                            <td className="px-4 py-3 text-gray-500">
                              {rec.checked_out_at ? new Date(rec.checked_out_at).toLocaleTimeString() : '—'}
                            </td>
                            <td className="px-4 py-3 text-right">{rec.late_minutes}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* TAB 2: MY DAILY REPORTS */}
      {activeTab === 'reports' && (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center gap-3 bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
            <Calendar className="w-4 h-4 text-gray-400" />
            <input
              type="date"
              value={repStart}
              onChange={(e) => setRepStart(e.target.value)}
              className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700"
            />
            <span className="text-xs text-gray-400">to</span>
            <input
              type="date"
              value={repEnd}
              onChange={(e) => setRepEnd(e.target.value)}
              className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700"
            />
            <button
              onClick={() => void loadReports()}
              disabled={repLoading}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-[#006970] text-white hover:bg-[#00555b] disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${repLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          {repError && (
            <div className="flex items-center gap-2 p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-sm">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{repError}</span>
            </div>
          )}

          {repLoading && !repData ? (
            <div className="p-8 text-center text-sm text-gray-500">Loading your daily activity report...</div>
          ) : repData ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase flex items-center gap-1.5">
                    <TrendingUp className="w-3.5 h-3.5 text-green-600" /> My Sales ({repData.summary.sales_count})
                  </div>
                  <div className="mt-2 text-2xl font-bold text-gray-900 dark:text-white">
                    Rs {repData.summary.sales_total.toLocaleString()}
                  </div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase flex items-center gap-1.5">
                    <RotateCcw className="w-3.5 h-3.5 text-red-600" /> My Returns ({repData.summary.returns_count})
                  </div>
                  <div className="mt-2 text-2xl font-bold text-red-600">
                    Rs {repData.summary.returns_total.toLocaleString()}
                  </div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase flex items-center gap-1.5">
                    <FileText className="w-3.5 h-3.5 text-blue-600" /> My Vouchers ({repData.summary.vouchers_count})
                  </div>
                  <div className="mt-2 text-2xl font-bold text-blue-600">
                    Rs {repData.summary.vouchers_total.toLocaleString()}
                  </div>
                </div>
                <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
                  <div className="text-xs font-semibold text-gray-500 uppercase flex items-center gap-1.5">
                    <CreditCard className="w-3.5 h-3.5 text-[#006970]" /> Payments ({repData.summary.payments_collected_count})
                  </div>
                  <div className="mt-2 text-2xl font-bold text-[#006970]">
                    Rs {repData.summary.payments_collected_total.toLocaleString()}
                  </div>
                </div>
              </div>

              <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 font-semibold text-sm text-gray-900 dark:text-white">
                  My Activity Log ({repData.activities.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
                      <tr>
                        <th className="px-4 py-3">Time</th>
                        <th className="px-4 py-3">Type</th>
                        <th className="px-4 py-3">Reference</th>
                        <th className="px-4 py-3 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                      {repData.activities.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-gray-500">
                            No activity recorded for this period.
                          </td>
                        </tr>
                      ) : (
                        repData.activities.map((act) => (
                          <tr key={`${act.type}-${act.id}`}>
                            <td className="px-4 py-3 text-gray-500">
                              {new Date(act.created_at).toLocaleString()}
                            </td>
                            <td className="px-4 py-3 font-medium">{act.type}</td>
                            <td className="px-4 py-3 font-mono text-xs">{act.reference}</td>
                            <td className="px-4 py-3 text-right font-semibold">
                              Rs {act.amount.toLocaleString()}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
};
