'use strict';
/**
 * OpenTelemetry tracing: the path of each request through the app, as a "trace" made of
 * "spans": the request itself, each database statement, and each call out (Google, Apple, Okta).
 * Seen in any OpenTelemetry tool: Grafana Cloud, Honeycomb, Jaeger, New Relic, Datadog…
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (then traces are sent there over OTLP/HTTP).
 * Usual settings, all optional apart from the endpoint:
 *   OTEL_EXPORTER_OTLP_ENDPOINT   e.g. https://otlp-gateway-prod-eu-west-2.grafana.net/otlp
 *   OTEL_EXPORTER_OTLP_HEADERS    e.g. Authorization=Basic%20abc… (the service's key: keep it in Railway)
 *   OTEL_SERVICE_NAME             default "supply-list"
 *   OTEL_TRACES_SAMPLER_ARG       share of requests traced, 0–1 (default 1 = all)
 *
 * Every log line made while answering a request has its trace_id, so a log line leads to its trace.
 * Must be loaded before anything else (it hooks into http and pg as they load).
 */
const crypto = require('crypto');
const ENABLED = !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
let api = null;

if (ENABLED) {
  api = require('@opentelemetry/api');
  const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
  const { BatchSpanProcessor, TraceIdRatioBasedSampler, ParentBasedSampler } = require('@opentelemetry/sdk-trace-base');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const { registerInstrumentations } = require('@opentelemetry/instrumentation');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
  const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');
  const ratio = Math.min(1, Math.max(0, Number(process.env.OTEL_TRACES_SAMPLER_ARG ?? 1)));
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': process.env.OTEL_SERVICE_NAME || 'supply-list',
      'service.version': process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) || 'dev',
      'deployment.environment': process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || 'development',
    }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
  });
  provider.register();
  registerInstrumentations({ instrumentations: [
    new HttpInstrumentation({
      // Health checks and static files would only be noise.
      ignoreIncomingRequestHook: (req) => req.url === '/healthz' || !String(req.url).startsWith('/api/'),
      // Never record cookies or sign-in headers.
      headersToSpanAttributes: { server: { requestHeaders: ['user-agent'], responseHeaders: ['x-request-id'] } },
    }),
    // Statement text only (values are parameters, never in the text), no values recorded.
    new PgInstrumentation({ enhancedDatabaseReporting: false }),
    // Calls out with fetch(): Google and Apple notifications, Okta, Web Push.
    new UndiciInstrumentation(),
  ] });
  const stop = () => provider.shutdown().catch(() => {});
  process.once('SIGTERM', stop); process.once('beforeExit', stop);
}

/**
 * The trace and span ids for a request's log lines: from the live trace when tracing is on,
 * otherwise from the caller's "traceparent" header (so logs still join up with a proxy's traces).
 */
function ids(req) {
  if (api) {
    const sc = api.trace.getSpan(api.context.active())?.spanContext();
    if (sc && api.isSpanContextValid(sc)) return { trace_id: sc.traceId, span_id: sc.spanId };
  }
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(String(req?.headers?.traceparent || ''));
  return m ? { trace_id: m[1] } : {};
}

/**
 * Time a piece of work as its own span (e.g. "save to database", "send notifications").
 * Without tracing it just runs fn.
 */
async function span(name, fn, attributes = {}) {
  if (!api) return fn();
  const tracer = api.trace.getTracer('supply-list');
  return tracer.startActiveSpan(name, { attributes }, async (s) => {
    try { return await fn(s); }
    catch (e) { s.recordException(e); s.setStatus({ code: api.SpanStatusCode.ERROR, message: e.message }); throw e; }
    finally { s.end(); }
  });
}

module.exports = { ENABLED, ids, span, newId: () => crypto.randomBytes(16).toString('hex') };
