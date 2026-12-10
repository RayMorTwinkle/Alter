import { defaultTimeZone, inputClock } from "../../core/src/clock.ts";
import { day, type Accounts, type User } from "./accounts.ts";

const trialTimeZone = defaultTimeZone;
const trialDays = 15;
type TrialPeriod = { plan: "trial-first-day" | "trial-daily" | "daily"; key: string; limit: number; resetsAt: number };
type QuotaUser = Pick<User, "id" | "role" | "createdAt" | "tokenQuota" | "tokenQuotaOverride">;
type Allowance = {
  plan: TrialPeriod["plan"] | "monthly" | "unlimited";
  limit: number | null;
  used: number;
  remaining: number | null;
  resetsAt: number | null;
  timeZone: string;
};

function calendarDate(date: string, days: number) {
  return new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
}

// Find the first instant of a local date, including zones where the offset changes at midnight.
function startOfDate(date: string, localDate: (at: number) => string) {
  const utc = Date.parse(date);
  let before = utc - day, after = utc + day;
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (localDate(mid) < date) before = mid;
    else after = mid;
  }
  return after;
}

export function modelQuotas(accounts: Accounts, monthlyTimeZone: string, trialEnabled: boolean) {
  const monthlyClock = inputClock(monthlyTimeZone);
  const trialClock = inputClock(trialTimeZone);
  const monthlyDate = (at: number) => monthlyClock(at).date;
  const trialDate = (at: number) => trialClock(at).date;
  const resetFormat = (timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const monthlyReset = resetFormat(monthlyTimeZone), trialReset = resetFormat(trialTimeZone);

  function trialPeriod(user: QuotaUser, at: number): TrialPeriod | undefined {
    if (!trialEnabled || user.role === "admin") return;
    const firstDayEnd = user.createdAt + day;
    if (at < firstDayEnd) return { plan: "trial-first-day", key: "first-day", limit: 3_000_000, resetsAt: firstDayEnd };
    const today = trialDate(at);
    const discounted = today < calendarDate(trialDate(firstDayEnd), trialDays);
    return { plan: discounted ? "trial-daily" : "daily", key: today, limit: discounted ? 1_000_000 : 300_000,
      resetsAt: startOfDate(calendarDate(today, 1), trialDate) };
  }

  function allowance(user: QuotaUser, month: string, trial: TrialPeriod | undefined, monthlyUsed?: number): Allowance {
    if (trial && !user.tokenQuotaOverride) {
      const { plan, limit, resetsAt } = trial;
      const used = accounts.trialTokens(user.id, trial.key);
      return { plan, limit, used, remaining: Math.max(0, limit - used), resetsAt, timeZone: trialTimeZone };
    }
    const used = monthlyUsed ?? accounts.usedTokens(user.id, month);
    const limit = user.role === "admin" ? null : user.tokenQuota;
    if (limit === null) return { plan: "unlimited", limit, used, remaining: null, resetsAt: null, timeZone: monthlyTimeZone };
    const nextMonth = calendarDate(`${month}-01`, 31).slice(0, 7);
    const resetsAt = startOfDate(`${nextMonth}-01`, monthlyDate);
    return { plan: "monthly", limit, used, remaining: Math.max(0, limit - used), resetsAt, timeZone: monthlyTimeZone };
  }

  function exhausted({ timeZone, resetsAt, used, limit }: Allowance) {
    if (limit === null || used < limit || resetsAt === null) return;
    const reset = (timeZone === trialTimeZone ? trialReset : monthlyReset).format(resetsAt);
    return `模型额度已用完（已用 ${used} / 额度 ${limit} tokens）。额度将于 ${reset}（${timeZone}）重置。你也可以在「设置 → 模型」中配置自己的模型。`;
  }

  return { month: (at: number) => monthlyDate(at).slice(0, 7), trialPeriod, allowance, exhausted };
}
