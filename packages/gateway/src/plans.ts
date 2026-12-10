import { HttpError } from "../../server/src/static.ts";

export type Stage = { hours: number | null; window: "stage" | "day" | "month"; limit: number | null };
export type Plan = { id: string; name: string; stages: Stage[] };
export type HubSettings = { registration: "open" | "invite"; defaultPlanId: string };

export const officialTrialId = "official-trial";
const unlimitedId = "unlimited";
export const defaultTokenQuota = 10_000_000;
export const stageLength = (hours: number) => Math.round(hours * 3_600_000);

export function monthlyPlan(limit: number | null): Plan {
  if (limit === null) return { id: unlimitedId, name: "不限量", stages: [{ hours: null, window: "stage", limit }] };
  return {
    id: limit === defaultTokenQuota ? "monthly-10m" : `monthly-${limit}`,
    name: `每月 ${limit / 10_000} 万`, stages: [{ hours: null, window: "month", limit }],
  };
}

export const seededPlans: Plan[] = [
  { id: officialTrialId, name: "官方试用", stages: [
    { hours: 24, window: "stage", limit: 3_000_000 },
    { hours: 360, window: "day", limit: 1_000_000 },
    { hours: null, window: "day", limit: 300_000 },
  ] },
  monthlyPlan(defaultTokenQuota),
  monthlyPlan(null),
];

export function planFields(input: Record<string, unknown>, previous?: Plan): Omit<Plan, "id"> {
  const invalid = () => new HttpError(400, "套餐需要名称和至少一个阶段，只有最后一阶段的时长可以为 null，最后一阶段必须为 null");
  if (!Object.keys(input).length || Object.keys(input).some(key => key !== "name" && key !== "stages")) throw invalid();
  const name = "name" in input ? input.name : previous?.name;
  const stages = "stages" in input ? input.stages : previous?.stages;
  if (typeof name !== "string" || !name.trim() || !Array.isArray(stages) || !stages.length) throw invalid();
  let endsAt = Date.now();
  const validated = stages.map((stage: unknown, index): Stage => {
    if (!stage || typeof stage !== "object" || Object.keys(stage).some(key => !["hours", "window", "limit"].includes(key))) throw invalid();
    const { hours, window, limit } = stage as Record<string, unknown>;
    if ((hours === null) !== (index === stages.length - 1)) throw invalid();
    if (hours !== null) {
      if (typeof hours !== "number" || !Number.isFinite(hours) || stageLength(hours) < 1) {
        throw new HttpError(400, "阶段时长必须为正数，最短为 1 毫秒");
      }
      endsAt += stageLength(hours);
      if (!Number.isFinite(new Date(endsAt).getTime())) throw new HttpError(400, "阶段总时长过长");
    }
    if (window !== "stage" && window !== "day" && window !== "month") throw new HttpError(400, "阶段窗口必须为 stage、day 或 month");
    if (limit !== null && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)) {
      throw new HttpError(400, "阶段额度必须为非负安全整数或 null");
    }
    return { hours, window, limit };
  });
  return { name: name.trim(), stages: validated };
}
