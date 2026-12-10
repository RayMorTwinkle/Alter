import { inputClock } from "../../core/src/clock.ts";
import { day, type Accounts, type User } from "./accounts.ts";
import { officialTrialId, stageLength, type Plan } from "./plans.ts";

type QuotaUser = Pick<User, "id" | "role" | "createdAt" | "planId">;
type Allowance = {
  plan: "trial-first-day" | "trial-daily" | "stage" | "daily" | "monthly" | "unlimited";
  planId: string | null;
  planName: string;
  stageLabel: string;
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

function activeStage(plan: Plan, createdAt: number, at: number) {
  let startsAt = createdAt;
  for (const [index, stage] of plan.stages.entries()) {
    const endsAt = stage.hours === null ? null : startsAt + stageLength(stage.hours);
    if (endsAt === null || at < endsAt) return { stage, index, startsAt, endsAt };
    startsAt = endsAt;
  }
  throw new Error("Plan is missing an open-ended stage");
}

export function modelQuotas(accounts: Accounts, timeZone: string) {
  const clock = inputClock(timeZone);
  const localDate = (at: number) => clock(at).date;
  const month = (at: number) => localDate(at).slice(0, 7);
  const resetFormat = new Intl.DateTimeFormat("sv-SE", { timeZone,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

  function period(user: QuotaUser, at: number) {
    if (user.role === "admin") {
      return { plan: "unlimited", planId: null, planName: "不限量", stageLabel: "管理员", limit: null, resetsAt: null } as const;
    }
    const plan = accounts.effectivePlan(user.planId);
    const { stage, index, startsAt, endsAt } = activeStage(plan, user.createdAt, at);
    const { window, limit } = stage;
    const today = localDate(at);
    const trialFirst = plan.id === officialTrialId && index === 0 && window === "stage";
    const trialDaily = plan.id === officialTrialId && index === 1 && window === "day";
    const planType = limit === null ? "unlimited" : trialFirst ? "trial-first-day" : trialDaily ? "trial-daily" :
      window === "day" ? "daily" : window === "month" ? "monthly" : "stage";
    const stageLabel = trialFirst ? "试用首日" : trialDaily ? "试用优惠期" : plan.stages.length > 1 ? `第 ${index + 1} 阶段` :
      limit === null ? "不限量" : window === "day" ? "每日额度" : window === "month" ? "每月额度" : "阶段额度";
    // Keep the original trial keys so upgrading does not grant a fresh allowance.
    const key = window === "day" ? today : window === "stage" ? (index === 0 ? "first-day" : `stage:${startsAt}`) : undefined;
    let resetsAt = endsAt;
    if (limit !== null && window !== "stage") {
      const nextDate = window === "day" ? calendarDate(today, 1) : calendarDate(today.slice(0, 7) + "-01", 31).slice(0, 7) + "-01";
      const boundary = startOfDate(nextDate, localDate);
      resetsAt = endsAt === null ? boundary : Math.min(boundary, endsAt);
    }
    return { plan: planType, planId: plan.id, planName: plan.name, stageLabel, limit, key, resetsAt: limit === null ? null : resetsAt } as const;
  }

  function allowance(user: QuotaUser, month: string, { key, ...current }: ReturnType<typeof period>, monthlyUsed?: number): Allowance {
    const { limit } = current;
    const used = limit !== null && key !== undefined ? accounts.periodTokens(user.id, key) : monthlyUsed ?? accounts.usedTokens(user.id, month);
    return { ...current, used, remaining: limit === null ? null : Math.max(0, limit - used), timeZone };
  }

  function exhausted({ resetsAt, used, limit }: Allowance) {
    if (limit === null || used < limit) return;
    const reset = resetsAt === null ? "此额度没有自动重置时间。" : `额度将于 ${resetFormat.format(resetsAt)}（${timeZone}）重置。`;
    return `模型额度已用完（已用 ${used} / 额度 ${limit} tokens）。${reset}你也可以在「设置 → 模型」中配置自己的模型。`;
  }

  return { month, period, allowance, exhausted };
}
