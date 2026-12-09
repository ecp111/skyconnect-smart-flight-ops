import { openDatabase, isEmpty } from "./db/index.js";
import { seed } from "./db/seed.js";
import { createSimClock, type Clock } from "./core.js";
import { EventBus } from "./bus/eventBus.js";
import { createCtx } from "./context.js";
import { createSimulators } from "./simulators/index.js";
import { SabreAdapter, WeatherAdapter, AcarsAdapter, AmadeusAdapter } from "./integration/adapters.js";
import { FlightOpsService } from "./services/flightOps.js";
import { DisruptionService } from "./services/disruption.js";
import { CrewSchedulingService } from "./services/crewScheduling.js";
import { RebookingService } from "./services/rebooking.js";
import { NotificationService } from "./services/notification.js";
import { OverrideService } from "./services/override.js";
import { AnalyticsService } from "./services/analytics.js";
import { EdgeNode } from "./edge/edgeNode.js";

/** Builds one complete SkyConnect system (used by the server and by every test). */
export function createSystem(opts: { clock?: Clock; latencyMs?: number; dbPath?: string } = {}) {
  const dbPath = opts.dbPath ?? ":memory:";
  const db = openDatabase(dbPath);
  const fresh = isEmpty(db);
  if (fresh) seed(db);
  const clock = opts.clock ?? createSimClock();
  // When reopening saved data, continue the simulated clock from the last recorded event
  if (!fresh && !opts.clock) {
    const last = (db.prepare(`SELECT MAX(recorded_at) t FROM operations_event`).get() as any)?.t;
    if (last && last > clock.now().toISOString()) clock.advance((new Date(last).getTime() - clock.now().getTime()) / 60000);
  }
  const sims = createSimulators();
  if (opts.latencyMs !== undefined) { sims.sabre.latencyMs = opts.latencyMs; sims.sabre.slowMs = opts.latencyMs * 4; }
  const bus = new EventBus(db, clock);
  const ctx = createCtx(db, clock, bus, sims);

  const flightOps = new FlightOpsService(ctx);
  const sabre = new SabreAdapter(ctx);
  const adapters = {
    sabre,
    weather: new WeatherAdapter(ctx),
    acars: new AcarsAdapter(ctx, (u) => flightOps.applyStatusUpdate(u)),
    amadeus: new AmadeusAdapter(ctx),
  };
  const disruption = new DisruptionService(ctx, flightOps);
  const crew = new CrewSchedulingService(ctx);
  const notification = new NotificationService(ctx);
  const rebooking = new RebookingService(ctx, sabre);
  const override = new OverrideService(ctx, flightOps, crew);
  const analytics = new AnalyticsService(ctx);
  const edge = new EdgeNode(ctx, flightOps, crew);
  edge.refreshSnapshot();

  return { db, dbPath, fresh, clock, sims, bus, ctx, adapters, flightOps, disruption, crew, notification, rebooking, override, analytics, edge };
}

export type System = ReturnType<typeof createSystem>;
