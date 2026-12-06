/**
 * Mercury Composable — polyglot functions for Node.js.
 *
 * A lightweight Event-over-HTTP function host and client: write decoupled
 * functions in JavaScript/TypeScript and let Java/Rust Mercury engines
 * orchestrate them from Event Script flows and MiniGraph knowledge graphs
 * through the declarative yaml.event.over.http routing map. Orchestration
 * stays in the engines; this package deliberately provides functions only,
 * plus the minimalist utilities (configuration, logging, telemetry) shared
 * with the engine style.
 */
export { AsyncHttpRequest } from './async-http-request.js';
export type { UploadedFile } from './async-http-request.js';
export { PostOffice } from './client.js';
export type { CallOptions } from './client.js';
export { AppConfig, appConfig, loadConfig, parseYaml, parseYamlAsText } from './config.js';
export { EventEnvelope, isoUtc } from './envelope.js';
export {
  DATA,
  ENVELOPE,
  EOF,
  EventStreamWriter,
  EXCEPTION,
  SseParser,
  streamEventName,
  streamSignal,
  X_EVENT_NAME,
  X_EVENT_STREAM
} from './event-stream.js';
export { AppException, CompactFormatError } from './exceptions.js';
export { getLogger, getLogWriter, Logger, maskUrl, setLogWriter } from './log.js';
export type { Level, LogLine, LogWriter } from './log.js';
export { defaultRegistry, FunctionRegistry, preload, splitRoutes, validateRoute } from './registry.js';
export type { Handler, ServiceDef } from './registry.js';
export { RestAutomation } from './rest-automation.js';
export { RouteInfo, RoutingTable } from './rest-routing.js';
export type { AssignedRoute } from './rest-routing.js';
export { EventApiServer, Platform, platform } from './server.js';
export type { RouteMounter } from './server.js';
export * as otel from './otel/index.js';
export { annotateTrace, DISTRIBUTED_TRACE_FORWARDER, getTrace, runWithTrace, updateContext } from './trace.js';
export type { TraceInfo } from './trace.js';
export { VERSION } from './version.js';
