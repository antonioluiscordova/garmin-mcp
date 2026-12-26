import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { garminGet, type GarminEnv } from "./garmin";

const MAX_CHARS = 25_000;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function text(value: unknown) {
  let out = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  if (out.length > MAX_CHARS) {
    out = out.slice(0, MAX_CHARS) + `\n…[truncated: ${out.length} chars total. Narrow the date range or use the summary view.]`;
  }
  return { content: [{ type: "text" as const, text: out }] };
}

function fail(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
}

function paceMinPerKm(speedMs: unknown): string | undefined {
  if (typeof speedMs !== "number" || speedMs <= 0) return undefined;
  const secPerKm = 1000 / speedMs;
  const m = Math.floor(secPerKm / 60);
  const s = Math.round(secPerKm % 60);
  return `${m}:${String(s).padStart(2, "0")}/km`;
}

type Activity = Record<string, any>;

/** The fields worth reading for a training review, in plain units. */
export function summarize(a: Activity) {
  const pick = {
    activityId: a.activityId,
    name: a.activityName,
    startLocal: a.startTimeLocal,
    type: a.activityType?.typeKey ?? a.activityTypeDTO?.typeKey,
    eventType: a.eventType?.typeKey ?? a.eventTypeDTO?.typeKey,
    distanceKm: typeof a.distance === "number" ? +(a.distance / 1000).toFixed(2) : undefined,
    durationMin: typeof a.duration === "number" ? +(a.duration / 60).toFixed(1) : undefined,
    movingMin: typeof a.movingDuration === "number" ? +(a.movingDuration / 60).toFixed(1) : undefined,
    avgPace: paceMinPerKm(a.averageSpeed),
    avgHR: a.averageHR,
    maxHR: a.maxHR,
    elevationGainM: a.elevationGain,
    cadenceSpm: a.averageRunningCadenceInStepsPerMinute,
    strideCm: a.avgStrideLength,
    avgPowerW: a.avgPower,
    aerobicTE: a.aerobicTrainingEffect,
    anaerobicTE: a.anaerobicTrainingEffect,
    trainingLoad: a.activityTrainingLoad,
    vo2max: a.vO2MaxValue,
    calories: a.calories,
    hrZonesSec: [1, 2, 3, 4, 5].map((z) => a[`hrTimeInZone_${z}`]).some((v) => v != null)
      ? [1, 2, 3, 4, 5].map((z) => Math.round(a[`hrTimeInZone_${z}`] ?? 0))
      : undefined,
  };
  return Object.fromEntries(Object.entries(pick).filter(([, v]) => v !== undefined && v !== null));
}

const DAILY = {
  summary: (d: string) => ({ path: "/usersummary-service/usersummary/daily", query: { calendarDate: d } }),
  sleep: (d: string) => ({ path: "/sleep-service/sleep/dailySleep", query: { date: d } }),
  heart_rate: (d: string) => ({ path: "/wellness-service/wellness/dailyHeartRate", query: { date: d } }),
  hrv: (d: string) => ({ path: `/hrv-service/hrv/${d}`, query: {} }),
  spo2: (d: string) => ({ path: `/wellness-service/wellness/daily/spo2acclimation/${d}`, query: {} }),
  fitness_age: (d: string) => ({ path: `/fitnessage-service/fitnessage/v2/${d}`, query: { fullHistoryScan: true } }),
} as const;

const TREND = {
  daily_summaries: (s: string, e: string) => ({ path: "/usersummary-service/v2/dailysummaries", query: { startDate: s, endDate: e } }),
  sleep: (s: string, e: string) => ({ path: "/sleep-service/sleep/dailySleepSummariesByDate", query: { startDate: s, endDate: e } }),
  hrv: (s: string, e: string) => ({ path: `/hrv-service/hrv/daily/${s}/${e}`, query: {} }),
  body_battery: (s: string, e: string) => ({ path: "/wellness-service/wellness/bodyBattery/reports/daily", query: { startDate: s, endDate: e } }),
  steps: (s: string, e: string) => ({ path: `/usersummary-service/stats/steps/daily/${s}/${e}`, query: {} }),
  stress: (s: string, e: string) => ({ path: `/usersummary-service/stats/stress/daily/${s}/${e}`, query: {} }),
  weight: (s: string, e: string) => ({ path: `/weight-service/weight/range/${s}/${e}`, query: { includeAll: true } }),
} as const;

// ---------------------------------------------------------------------------
// Planned workouts, through intervals.icu (which uploads them to Garmin Connect)
// ---------------------------------------------------------------------------

const INTERVALS_URL = "https://intervals.icu/api/v1/athlete/0"; // 0 = the owner of the API key
type IntervalsEnv = GarminEnv & { INTERVALS_API_KEY?: string };

async function intervals(env: IntervalsEnv, method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<any> {
  const key = env.INTERVALS_API_KEY?.trim();
  if (!key) throw new Error("The INTERVALS_API_KEY secret is not set on the Worker. Create the key in intervals.icu > Settings > Developer Settings.");
  const res = await fetch(INTERVALS_URL + path, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Basic ${btoa(`API_KEY:${key}`)}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await res.text();
  if (res.status === 401 || res.status === 403) throw new Error("intervals.icu rejected the API key. Check the INTERVALS_API_KEY secret.");
  if (!res.ok) throw new Error(`intervals.icu answered ${res.status} for ${method} ${path}. ${raw.slice(0, 300)}`);
  return raw.trim() ? JSON.parse(raw) : null;
}

const isoDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function planned(e: Record<string, any>) {
  return {
    eventId: e.id,
    date: String(e.start_date_local ?? "").slice(0, 10),
    type: e.type,
    name: e.name,
    durationMin: typeof e.moving_time === "number" ? Math.round(e.moving_time / 60) : undefined,
    load: e.icu_training_load ?? undefined,
    done: e.paired_activity_id != null,
    steps: e.description ?? undefined,
  };
}

/** Step lines ("- 10m ...") that Garmin would get without a usable run target. */
function runStepsWithoutTarget(steps: string): string[] {
  return steps
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("-") && !/\b(HR|LTHR|Pace)\b/i.test(l));
}

export function buildServer(env: IntervalsEnv): McpServer {
  const server = new McpServer({ name: "garmin-personal", version: "1.0.0" });

  server.registerTool(
    "garmin_list_activities",
    {
      title: "List Garmin activities",
      description:
        "List the athlete's Garmin activities (newest first) with compact training fields: distance km, duration, avg pace min/km, HR, cadence, elevation, training effect, load, VO2max, time in HR zones. Use for weekly volume and training reviews.",
      inputSchema: {
        start_date: dateSchema.optional().describe("First day, YYYY-MM-DD (athlete local)"),
        end_date: dateSchema.optional().describe("Last day, YYYY-MM-DD, inclusive"),
        activity_type: z.string().optional().describe("Garmin type key, e.g. 'running', 'trail_running', 'treadmill_running', 'cycling'"),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0).describe("Skip this many results, for paging"),
        view: z.enum(["summary", "full"]).default("summary").describe("'full' returns every field Garmin sends"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const raw = await garminGet<Activity[]>(env, "/activitylist-service/activities/search/activities", {
          start: args.offset,
          limit: args.limit,
          startDate: args.start_date,
          endDate: args.end_date,
          activityType: args.activity_type,
          excludeChildren: true,
          sortOrder: "desc",
        });
        const list = Array.isArray(raw) ? raw : [];
        const items = args.view === "full" ? list : list.map(summarize);
        return text({ count: list.length, more: list.length === args.limit ? { next_offset: args.offset + list.length } : undefined, activities: items });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "garmin_get_activity",
    {
      title: "Get one Garmin activity",
      description: "Details of one activity by activityId (from garmin_list_activities): summary or every field, optionally with the structured workout it followed.",
      inputSchema: {
        activity_id: z.union([z.string(), z.number()]).transform(String),
        view: z.enum(["summary", "full"]).default("full"),
        include_workout: z.boolean().default(false),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const id = encodeURIComponent(args.activity_id);
        const [activity, workout] = await Promise.all([
          garminGet<Activity>(env, `/activity-service/activity/${id}`),
          args.include_workout ? garminGet(env, `/activity-service/activity/${id}/workouts`) : Promise.resolve(undefined),
        ]);
        if (!activity) return text(`No activity ${args.activity_id}.`);
        const flat = { ...activity, ...(activity.summaryDTO ?? {}) };
        return text({ activity: args.view === "summary" ? summarize(flat) : activity, workout });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "garmin_daily_health",
    {
      title: "Garmin daily health",
      description: "One day's health data: 'summary' (steps, calories, stress, resting HR, body battery), 'sleep', 'heart_rate', 'hrv' (overnight), 'spo2', 'fitness_age'.",
      inputSchema: { metric: z.enum(Object.keys(DAILY) as [keyof typeof DAILY, ...(keyof typeof DAILY)[]]), date: dateSchema },
      annotations: readOnly,
    },
    async ({ metric, date }) => {
      try {
        const r = DAILY[metric](date);
        return text((await garminGet(env, r.path, r.query)) ?? `No ${metric} data for ${date}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "garmin_health_trend",
    {
      title: "Garmin health trend",
      description:
        "A metric over a date range: 'daily_summaries', 'sleep', 'hrv', 'body_battery', 'steps' (max 28 days), 'stress' (max 28 days), 'weight'. Use for recovery and readiness trends.",
      inputSchema: {
        metric: z.enum(Object.keys(TREND) as [keyof typeof TREND, ...(keyof typeof TREND)[]]),
        start_date: dateSchema,
        end_date: dateSchema,
      },
      annotations: readOnly,
    },
    async ({ metric, start_date, end_date }) => {
      try {
        if (start_date > end_date) return fail(new Error("start_date must be on or before end_date."));
        const r = TREND[metric](start_date, end_date);
        return text((await garminGet(env, r.path, r.query)) ?? `No ${metric} data in that range.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "garmin_profile_and_zones",
    {
      title: "Garmin profile and HR zones",
      description: "The athlete's Garmin profile settings (units, weight, lactate threshold, VO2max where present) and heart rate zones.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      try {
        const [profile, zones] = await Promise.all([
          garminGet(env, "/userprofile-service/userprofile/settings"),
          garminGet(env, "/biometric-service/heartRateZones/v2"),
        ]);
        return text({ profile, heartRateZones: zones });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "garmin_raw_get",
    {
      title: "Raw Garmin GET",
      description:
        "Read-only GET of any Garmin Personal API path, for data the other tools don't cover, e.g. '/metrics-service/metrics/maxmet/daily/2026-11-01/2026-11-28' for VO2max. Returns Garmin's JSON as is.",
      inputSchema: {
        path: z.string().regex(/^\/[A-Za-z0-9\-_/.]+$/, "A path starting with /, no query string").refine((p) => !p.includes(".."), "No '..'"),
        query: z.record(z.string(), z.string()).optional(),
      },
      annotations: readOnly,
    },
    async ({ path, query }) => {
      try {
        return text((await garminGet(env, path, query ?? {})) ?? "No data (empty response).");
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "workout_create",
    {
      title: "Send a planned workout to Garmin",
      description: [
        "Creates ONE planned workout in the athlete's intervals.icu calendar, which uploads it to Garmin Connect and the watch (intervals.icu sends about the next 7 days).",
        "Show the athlete the full workout and get a clear yes before calling this.",
        "Steps use intervals.icu text: one step per line starting with '- ', a duration (10m, 30s, 1m30) or distance (1km, 400mtr), then a target.",
        "NOTE: 'm' means minutes, 'mtr' means metres.",
        "Run steps need a heart rate or pace target: '- 10m Z2 HR', '- 4m 95-100% LTHR', '- 1km 5:30-5:40/km Pace'. A bare 'Z2' or '%' means power.",
        "Repeats: a line '4x', its steps below it, and an EMPTY line before and after the block.",
        "Example:\nWarmup\n- 12m Z2 HR\n\n4x\n- 4m Z4 HR\n- 2m Z1 HR\n\nCooldown\n- 10m Z1 HR",
      ].join("\n"),
      inputSchema: {
        date: dateSchema.describe("Day of the workout, athlete local"),
        sport: z.enum(["Run", "Ride", "Swim", "WeightTraining"]).default("Run"),
        name: z.string().min(1).max(80),
        steps: z.string().min(1).max(5000).describe("The workout in intervals.icu text format"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ date, sport, name, steps }) => {
      try {
        if (date < isoDay(-1)) throw new Error(`${date} is in the past.`);
        if (sport === "Run") {
          const bad = runStepsWithoutTarget(steps);
          if (bad.length) throw new Error(`Nothing was created. These run steps need an HR or Pace target: ${bad.join(" | ")}`);
        }
        const e = await intervals(env, "POST", "/events", {
          category: "WORKOUT",
          start_date_local: `${date}T00:00:00`,
          type: sport,
          name,
          description: steps,
        });
        const parsed = Array.isArray(e?.workout_doc?.steps) && e.workout_doc.steps.length > 0;
        return text({
          created: planned(e),
          warning: parsed || sport === "WeightTraining" ? undefined : "intervals.icu did not report structured steps. Check the workout in its calendar.",
          next: "Tell the athlete to sync the watch and to check the targets there.",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "workout_list_planned",
    {
      title: "List planned workouts",
      description: "Planned workouts in the intervals.icu calendar, by default from today to 14 days ahead. Check it before you create workouts, to avoid duplicates.",
      inputSchema: { start_date: dateSchema.optional(), end_date: dateSchema.optional() },
      annotations: readOnly,
    },
    async ({ start_date, end_date }) => {
      try {
        const q = new URLSearchParams({ oldest: start_date ?? isoDay(-1), newest: end_date ?? isoDay(14), category: "WORKOUT" });
        const list = await intervals(env, "GET", `/events?${q}`);
        return text((Array.isArray(list) ? list : []).filter((e) => e.category === "WORKOUT").map(planned));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "workout_delete_planned",
    {
      title: "Delete a planned workout",
      description: "Deletes one planned workout, by eventId from workout_list_planned. Only future or today's workouts that are not done. Get a clear yes from the athlete first. To change a workout, delete it and create it again.",
      inputSchema: { event_id: z.number().int().positive() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ event_id }) => {
      try {
        const e = await intervals(env, "GET", `/events/${event_id}`);
        const p = planned(e ?? {});
        if (e?.category !== "WORKOUT" || p.done || p.date < isoDay(-1)) throw new Error("Nothing was deleted: only planned workouts that are not done or past can be deleted.");
        await intervals(env, "DELETE", `/events/${event_id}`);
        return text({ deleted: p });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
